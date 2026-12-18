/**
 * lib/ytgrabber.ts
 *
 * Shared YouTube helpers for video.ts / song.ts / play.ts.
 *
 *  - YouTube link parsing (watch, youtu.be, shorts, live, embed, m. and music.)
 *  - Search that skips mixes / 1-hour loops / live streams (yt-search + timeout)
 *  - Client for https://yt-grabber-bb2v.onrender.com with source fallback,
 *    cold-start handling (Render free tier sleeps) and a response parser that
 *    tolerates a few different JSON shapes
 *  - Safe file download to a temp file (size cap, idle + total timeout)
 *  - MP3 conversion through ffmpeg when the API hands back webm/opus
 *
 * Env overrides (all optional):
 *   YT_GRABBER_BASE     default https://yt-grabber-bb2v.onrender.com
 *   YT_VIDEO_QUALITY    default 480
 */

import axios from 'axios';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { randomUUID } from 'crypto';
import { pipeline } from 'stream/promises';
import { spawn } from 'child_process';
import yts from 'yt-search';
import { printLog } from './print.js';

// ── Config ────────────────────────────────────────────────────────────────────

const BASE = (process.env.YT_GRABBER_BASE || 'https://yt-grabber-bb2v.onrender.com').replace(/\/+$/, '');
export const DEFAULT_VIDEO_QUALITY = process.env.YT_VIDEO_QUALITY || '480';

const MB = 1024 * 1024;
const MAX_VIDEO_INLINE = 64 * MB;   // above this, send as a document instead of a playable video
const MAX_VIDEO_TOTAL  = 150 * MB;  // above this, give up (and retry at a lower quality)
const MAX_AUDIO        = 120 * MB; // the API may hand back a full video; we keep only the audio track
const WARM_WINDOW_MS   = 10 * 60_000; // Render free instances sleep after ~15 min idle
const UA = 'Mozilla/5.0 (Linux; Android 13) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Mobile Safari/537.36';

const sleep = (ms: number): Promise<void> => new Promise(r => setTimeout(r, ms));

function errMsg(e: any): string {
    const d = e?.response?.data;
    const fromBody = typeof d === 'string' ? d.slice(0, 120) : (d?.message || d?.error);
    return String(fromBody || e?.message || e);
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
    let t: NodeJS.Timeout | undefined;
    const timeout = new Promise<never>((_, rej) => {
        t = setTimeout(() => rej(new Error(`${label} timed out`)), ms);
    });
    return Promise.race([p, timeout]).finally(() => { if (t) clearTimeout(t); });
}

export function safeName(name: string): string {
    return (name || 'file').replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '').replace(/\s+/g, ' ').trim().slice(0, 100) || 'file';
}

// ── YouTube link parsing ──────────────────────────────────────────────────────

/** Returns the 11-char video id for any common YouTube link form, else null. */
export function extractYouTubeId(input: string): string | null {
    const text = (input || '').trim();
    if (!text || /\s/.test(text)) return null;
    let u: URL;
    try { u = new URL(/^https?:\/\//i.test(text) ? text : `https://${text}`); } catch { return null; }

    const host = u.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
    let id: string | null = null;

    if (host === 'youtu.be') {
        id = u.pathname.split('/')[1] || null;
    } else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
        if (u.pathname === '/watch') id = u.searchParams.get('v');
        else id = u.pathname.match(/^\/(?:shorts|embed|live|v)\/([^/?#]+)/)?.[1] ?? null;
    }
    return id && /^[\w-]{11}$/.test(id) ? id : null;
}

export const isShortsUrl = (input: string): boolean => /\/shorts\//i.test(input);

/** Clean URL in the exact forms the API examples use (drops playlist/si/tracking params). */
export function canonicalYouTubeUrl(input: string): string | null {
    const id = extractYouTubeId(input);
    if (!id) return null;
    return isShortsUrl(input) ? `https://www.youtube.com/shorts/${id}` : `https://youtu.be/${id}`;
}

// ── Search ────────────────────────────────────────────────────────────────────

export interface Track {
    id: string; url: string; title: string; author: string;
    seconds: number; timestamp: string; thumbnail: string;
}

const UNWANTED = [
    'live', 'cover', 'remix', 'slowed', 'reverb', 'sped up', 'speed up', 'nightcore', 'karaoke',
    'instrumental', '8d', 'mashup', 'reaction', 'tutorial', 'lesson', 'compilation',
    'full album', '1 hour', '10 hours', 'loop',
].map(w => ({ w, re: new RegExp(`\\b${w}\\b`, 'i') }));

interface PickOpts { maxSeconds: number; audioMode: boolean }

/** Pure ranking function (exported so it can be tested without network). */
export function pickBestVideo(videos: any[], query: string, opts: PickOpts): Track | null {
    const q = query.toLowerCase();
    const tokens = q.split(/[^\p{L}\p{N}]+/u).filter(t => t.length > 2);
    let best: { v: any; score: number } | null = null;

    for (const [i, v] of videos.slice(0, 10).entries()) {
        const seconds = Number(v?.seconds) || 0;
        // live streams report 0s; also skip clips and anything too long to be one track
        if (!v?.videoId || seconds < 20 || seconds > opts.maxSeconds) continue;

        const title = String(v.title || '').toLowerCase();
        const author = String(v.author?.name || '').toLowerCase();
        let score = -i * 0.5; // YouTube's own ranking breaks ties
        score += tokens.filter(t => title.includes(t) || author.includes(t)).length * 2;

        if (opts.audioMode) {
            // "Official Audio" / lyric uploads are small and clean; "Official Video" files are much bigger.
            if (!/\b(video|mv|clip)\b/.test(q)) {
                if (/\baudio\b/.test(title)) score += 4;
                if (/\blyrics?\b|\bvisuali[sz]er\b/.test(title)) score += 2;
                if (/\b(official\s+(music\s+)?video|music\s+video|mv)\b/.test(title)) score -= 4;
            }
            for (const { w, re } of UNWANTED) if (re.test(title) && !q.includes(w)) score -= 6;
            if (author.endsWith('- topic')) score += 3;           // clean auto-generated audio
            if (title.includes('official')) score += 1;
            if (seconds >= 90 && seconds <= 480) score += 1;      // typical song length
        }
        if (!best || score > best.score) best = { v, score };
    }
    if (!best) return null;
    const v = best.v;
    return {
        id: v.videoId,
        url: `https://youtu.be/${v.videoId}`,
        title: String(v.title || 'Unknown'),
        author: String(v.author?.name || 'Unknown'),
        seconds: Number(v.seconds) || 0,
        timestamp: String(v.timestamp || ''),
        thumbnail: String(v.thumbnail || v.image || `https://i.ytimg.com/vi/${v.videoId}/hqdefault.jpg`),
    };
}

export async function searchYouTube(
    query: string,
    opts: { audioMode: boolean; maxSeconds?: number }
): Promise<Track | null> {
    let lastErr: unknown;
    for (let i = 0; i < 2; i++) {
        try {
            // Ask YouTube for the audio upload too (what you did by hand: "... audio"), unless they want the video.
            const searchQ = opts.audioMode && !/\b(audio|video|mv|clip)\b/i.test(query) ? `${query} audio` : query;
            const res: any = await withTimeout(yts(searchQ), 15_000, 'YouTube search');
            return pickBestVideo(res?.videos ?? [], query, {
                audioMode: opts.audioMode,
                maxSeconds: opts.maxSeconds ?? (opts.audioMode ? 15 * 60 : 30 * 60),
            });
        } catch (e) {
            lastErr = e;
            await sleep(1500);
        }
    }
    throw new Error(`YouTube search failed: ${errMsg(lastErr)}`);
}

// ── Grabber API client ────────────────────────────────────────────────────────

export type Kind = 'video' | 'audio';

export interface MediaInfo {
    url: string; title?: string; thumbnail?: string;
    ext?: string; quality?: string; source: string;
}

let lastOk = 0;
/** True if the API answered successfully in the last 10 minutes (i.e. it is not asleep). */
export const isGrabberWarm = (): boolean => Date.now() - lastOk < WARM_WINDOW_MS;

interface Fmt { url: string; label: string; ext: string; noAudio: boolean; noVideo: boolean }

function normFormat(f: any): Fmt | null {
    const raw = String(f?.url ?? f?.link ?? f?.download_url ?? f?.downloadUrl ?? '').trim();
    if (!raw) return null;
    let url: string;
    try { url = new URL(raw, BASE).toString(); } catch { return null; } // relative URLs resolve against the API host
    if (!/^https?:/i.test(url)) return null;

    const mime = String(f.mime ?? f.mimeType ?? f.mime_type ?? f.type ?? '').toLowerCase();
    const ext = String(f.ext ?? f.extension ?? f.container ?? '').toLowerCase().replace(/^\./, '')
        || EXT_FROM_MIME[mime.split(';')[0].trim()] || '';
    return {
        url,
        label: String(f.quality ?? f.qualityLabel ?? f.label ?? f.height ?? ''),
        ext,
        noAudio: f.hasAudio === false || f.has_audio === false || f.acodec === 'none' || f.audio === false,
        noVideo: f.hasVideo === false || f.has_video === false || f.vcodec === 'none' || f.video === false,
    };
}

const heightOf = (f: Fmt): number => Number(f.label.match(/(\d{3,4})/)?.[1]) || 0;

/** Turns whatever the API returned into one chosen download URL (or null). */
export function parseGrabber(data: any, kind: Kind, quality?: string): MediaInfo | null {
    if (!data || typeof data !== 'object') return null;
    const root = data.data && typeof data.data === 'object' && !Array.isArray(data.data) ? data.data : data;

    let raw: any[] = Array.isArray(root.formats) ? root.formats : Array.isArray(data.formats) ? data.formats : [];
    if (!raw.length) {
        const direct = root.url ?? root.download_url ?? root.downloadUrl ?? root.link;
        if (direct) raw = [{ url: direct, ext: root.ext, quality: root.quality }];
    }
    let list = raw.map(normFormat).filter((f): f is Fmt => f !== null);
    if (!list.length) return null;

    let chosen: Fmt;
    if (kind === 'video') {
        const withSound = list.filter(f => !f.noAudio);
        if (withSound.length) list = withSound;           // never pick a silent video-only stream
        const want = Number(quality) || 0;
        const exact = want ? list.find(f => heightOf(f) === want) : undefined;
        const below = want
            ? list.filter(f => heightOf(f) > 0 && heightOf(f) <= want).sort((a, b) => heightOf(b) - heightOf(a))[0]
            : undefined;
        chosen = exact ?? below ?? list[0];
    } else {
        const audioOnly = list.filter(f => !f.noAudio);
        if (audioOnly.length) list = audioOnly;
        const extRank = (f: Fmt): number =>
            f.ext === 'mp3' ? 0 : ['m4a', 'aac'].includes(f.ext) ? 1 : f.ext === 'mp4' ? 3 : 2; // .mp4 may carry video
        const rank = (f: Fmt): number => extRank(f) * 2 + (f.noVideo ? 0 : 1);
        chosen = [...list].sort((a, b) => rank(a) - rank(b))[0]; // stable: keeps API order within a rank
    }

    return {
        url: chosen.url,
        title: String(root.title ?? data.title ?? root.name ?? '') || undefined,
        thumbnail: String(root.thumbnail ?? root.thumb ?? root.image ?? '') || undefined,
        ext: chosen.ext || undefined,
        quality: chosen.label || undefined,
        source: '',
    };
}

async function fetchMediaInfo(kind: Kind, ytUrl: string, quality?: string): Promise<MediaInfo> {
    const warm = isGrabberWarm();
    const deadline = Date.now() + (warm ? 75_000 : 150_000); // cold start gets more room
    const perTry = warm ? 40_000 : 100_000;
    const sources = isShortsUrl(ytUrl) ? [1, 3] : [3, 1];
    const q = kind === 'video' ? { quality } : {};

    const attempts: Array<{ label: string; run: (timeout: number) => Promise<any> }> = [
        ...sources.map(s => ({
            label: `source ${s}`,
            run: (timeout: number) => axios.get(`${BASE}/v1/source/${s}/${kind}`, {
                params: { url: ytUrl, ...q }, timeout, headers: { 'User-Agent': UA },
            }),
        })),
        {
            label: 'auto-select',
            run: (timeout: number) => axios.post(`${BASE}/download`,
                { url: ytUrl, audio: kind === 'audio', ...q }, { timeout }),
        },
    ];

    const errors: string[] = [];
    for (const a of attempts) {
        for (let tryNo = 0; tryNo < 2; tryNo++) {
            const left = deadline - Date.now();
            if (left < 4000) break;
            try {
                const res = await a.run(Math.min(perTry, left));
                const info = parseGrabber(res.data, kind, quality);
                if (info) {
                    lastOk = Date.now();
                    printLog('info', `[YTGRAB] ${kind} ok via ${a.label}${info.quality ? ` (${info.quality})` : ''}`);
                    return { ...info, source: a.label };
                }
                const keys = res.data && typeof res.data === 'object'
                    ? Object.keys(res.data.data && typeof res.data.data === 'object' ? res.data.data : res.data).join(',')
                    : typeof res.data;
                errors.push(`${a.label}: no download URL in response (keys: ${keys || 'none'})`);
                break; // a response-shape problem will not fix itself on retry
            } catch (e: any) {
                const status = e?.response?.status;
                errors.push(`${a.label}: ${status ? `HTTP ${status} ` : ''}${errMsg(e)}`);
                const waking = [429, 502, 503, 504].includes(status);
                if (!waking || tryNo === 1) break; // only retry the same source while the server is waking
                await sleep(4000);
            }
        }
    }
    printLog('error', `[YTGRAB] ${kind} failed: ${errors.join(' | ')}`);
    const last = errors[errors.length - 1] ?? 'no response';
    throw new Error(`Could not get a download link (${last})`);
}

// ── File download ─────────────────────────────────────────────────────────────

class TooBigError extends Error {
    constructor(public bytes: number) { super(`File too large (${Math.round(bytes / MB)} MB)`); }
}

const EXT_FROM_MIME: Record<string, string> = {
    'audio/mpeg': 'mp3', 'audio/mp3': 'mp3', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a', 'audio/aac': 'aac',
    'audio/webm': 'webm', 'video/webm': 'webm', 'audio/ogg': 'ogg', 'video/mp4': 'mp4',
};
const KNOWN_EXT = /^(mp3|m4a|mp4|aac|webm|ogg|opus|mkv)$/;

function guessExt(url: string, contentType: string, hint: string | undefined, fallback: string): string {
    if (EXT_FROM_MIME[contentType]) return EXT_FROM_MIME[contentType];
    try {
        const u = new URL(url);
        const m = u.searchParams.get('mime')?.toLowerCase();   // googlevideo-style links carry the mime in the query
        if (m && EXT_FROM_MIME[m]) return EXT_FROM_MIME[m];
        const e = path.extname(u.pathname).slice(1).toLowerCase();
        if (KNOWN_EXT.test(e)) return e;
    } catch { /* fall through */ }
    if (hint && KNOWN_EXT.test(hint)) return hint;
    return fallback;
}

async function downloadToTemp(
    url: string,
    opts: { maxBytes: number; totalMs: number; hintExt?: string; defaultExt: string }
): Promise<{ filePath: string; bytes: number; ext: string }> {
    const ctrl = new AbortController();
    const total = setTimeout(() => ctrl.abort(), opts.totalMs);
    let filePath = '';
    try {
        // `timeout` is also the socket-idle limit, so a stalled stream dies after 30s of silence.
        const res = await axios.get(url, {
            responseType: 'stream', timeout: 30_000, signal: ctrl.signal, maxRedirects: 5,
            headers: { 'User-Agent': UA },
        });

        const len = Number(res.headers['content-length'] || 0);
        if (len > opts.maxBytes) { res.data.destroy(); throw new TooBigError(len); }

        const ctype = String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
        if (ctype.includes('json') || ctype.startsWith('text/')) {
            res.data.destroy();
            throw new Error('Download link returned a web page instead of media (link expired?)');
        }

        const ext = guessExt(url, ctype, opts.hintExt, opts.defaultExt);
        filePath = path.join(os.tmpdir(), `ytg-${randomUUID()}.${ext}`);

        let bytes = 0;
        res.data.on('data', (chunk: Buffer) => {
            bytes += chunk.length;
            if (bytes > opts.maxBytes) res.data.destroy(new TooBigError(bytes));
        });
        await pipeline(res.data, fs.createWriteStream(filePath));
        if (bytes < 1024) throw new Error('Downloaded file is empty');
        return { filePath, bytes, ext };
    } catch (e: any) {
        if (filePath) await fs.promises.unlink(filePath).catch(() => {});
        if (ctrl.signal.aborted) throw new Error('File download timed out');
        throw e;
    } finally {
        clearTimeout(total);
    }
}

export async function cleanupFiles(files: string[]): Promise<void> {
    await Promise.all(files.map(f => fs.promises.unlink(f).catch(() => {})));
}

// Sweep leftovers from crashed runs (older than 1 hour)
void (async () => {
    try {
        const dir = os.tmpdir();
        for (const f of await fs.promises.readdir(dir)) {
            if (!f.startsWith('ytg-')) continue;
            const p = path.join(dir, f);
            const st = await fs.promises.stat(p).catch(() => null);
            if (st && Date.now() - st.mtimeMs > 3_600_000) await fs.promises.unlink(p).catch(() => {});
        }
    } catch { /* cosmetic */ }
})();

// ── Public: video ─────────────────────────────────────────────────────────────

export interface FetchedVideo {
    info: MediaInfo; filePath: string; bytes: number; ext: string;
    mimetype: string; asDocument: boolean; quality: string;
}

export async function fetchVideo(ytUrl: string, quality: string = DEFAULT_VIDEO_QUALITY): Promise<FetchedVideo> {
    // If a file is too big, quietly retry one step down the ladder instead of failing.
    const want = Number(quality) || 480;
    const ladder = [...new Set([want, 360, 240].filter(h => h <= want))].map(String);

    let lastBig: TooBigError | null = null;
    for (const q of ladder) {
        const info = await fetchMediaInfo('video', ytUrl, q);
        try {
            const file = await downloadToTemp(info.url, {
                maxBytes: MAX_VIDEO_TOTAL, totalMs: 5 * 60_000, hintExt: info.ext, defaultExt: 'mp4',
            });
            return {
                info, ...file, quality: q,
                mimetype: file.ext === 'mp4' ? 'video/mp4' : `video/${file.ext}`,
                asDocument: file.bytes > MAX_VIDEO_INLINE || file.ext !== 'mp4', // webm etc. will not play inline
            };
        } catch (e) {
            if (e instanceof TooBigError) { lastBig = e; continue; }
            throw e;
        }
    }
    throw new Error(`Video is too large to send (${Math.round((lastBig?.bytes ?? 0) / MB)} MB even at ${ladder[ladder.length - 1]}p)`);
}

// ── Public: audio ─────────────────────────────────────────────────────────────

// Only these play inline in WhatsApp. Everything else (mp4 with a video track, webm/opus, wav, unknown)
// goes through ffmpeg first.
const AUDIO_MIME: Record<string, string> = { mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac' };

export interface FetchedAudio {
    info: MediaInfo; filePath: string; ext: string; mimetype: string;
    asDocument: boolean; temps: string[]; bytes: number;
}

function runFfmpeg(args: string[], timeoutMs: number): Promise<boolean> {
    return new Promise(resolve => {
        let done = false;
        let timer: NodeJS.Timeout | undefined;
        const finish = (ok: boolean) => { if (!done) { done = true; if (timer) clearTimeout(timer); resolve(ok); } };
        let proc: ReturnType<typeof spawn>;
        try { proc = spawn('ffmpeg', args, { stdio: 'ignore' }); } catch { return resolve(false); }
        timer = setTimeout(() => { proc.kill('SIGKILL'); finish(false); }, timeoutMs);
        proc.on('error', () => finish(false)); // ffmpeg not installed
        proc.on('close', (code: number | null) => finish(code === 0));
    });
}

/** Writes an audio-only copy of `input` (video dropped). Returns the new path, or null if ffmpeg is missing/failed. */
async function ffmpegAudio(input: string, ext: 'mp3' | 'm4a', codec: string[]): Promise<string | null> {
    const out = path.join(os.tmpdir(), `ytg-${randomUUID()}.${ext}`);
    const ok = await runFfmpeg(['-y', '-i', input, '-vn', ...codec, out], 120_000);
    if (ok) {
        const st = await fs.promises.stat(out).catch(() => null);
        if (st && st.size > 1024) return out;
    }
    await fs.promises.unlink(out).catch(() => {});
    return null;
}

/**
 * Downloads the audio for a YouTube link and normalises it to something WhatsApp plays inline.
 * `seconds` (track length, when known) lets us spot bloated files: >192 kbps is re-encoded to 128 kbps mp3.
 */
export async function fetchAudio(ytUrl: string, seconds?: number): Promise<FetchedAudio> {
    const info = await fetchMediaInfo('audio', ytUrl);
    let file;
    try {
        file = await downloadToTemp(info.url, {
            maxBytes: MAX_AUDIO, totalMs: 4 * 60_000, hintExt: info.ext, defaultExt: 'bin',
        });
    } catch (e) {
        if (e instanceof TooBigError) throw new Error(`Audio is too large to send (${Math.round(e.bytes / MB)} MB)`);
        throw e;
    }
    printLog('info', `[YTGRAB] audio downloaded: .${file.ext}, ${(file.bytes / MB).toFixed(1)} MB${seconds ? ` for ${seconds}s` : ''}`);

    const temps = [file.filePath];
    let { filePath, ext, bytes } = file;
    const bloated = (b: number) => (seconds ? b > seconds * 24_000 : b > 12 * MB);

    // An .mp4 from the "audio" endpoint is usually the full video. Keep just the audio track (stream copy = instant).
    if (ext === 'mp4') {
        const m4a = await ffmpegAudio(filePath, 'm4a', ['-c:a', 'copy']);
        if (m4a) { temps.push(m4a); filePath = m4a; ext = 'm4a'; bytes = (await fs.promises.stat(m4a)).size; }
    }
    // Non-playable container/codec, or a bloated file: re-encode to a lean mp3.
    if (!AUDIO_MIME[ext] || bloated(bytes)) {
        const mp3 = await ffmpegAudio(filePath, 'mp3', ['-c:a', 'libmp3lame', '-b:a', '128k']);
        if (mp3) { temps.push(mp3); filePath = mp3; ext = 'mp3'; bytes = (await fs.promises.stat(mp3)).size; }
        else if (!AUDIO_MIME[ext]) printLog('error', `[YTGRAB] got .${ext} audio and ffmpeg is unavailable/failed; sending as document`);
    }
    printLog('info', `[YTGRAB] audio final: .${ext}, ${(bytes / MB).toFixed(1)} MB`);

    const mimetype = AUDIO_MIME[ext];
    return { info, filePath, ext, bytes, temps, mimetype: mimetype ?? 'application/octet-stream', asDocument: !mimetype };
}

// ── Chat helper: one status message that gets edited instead of 3 separate ones ─

export function makeStatus(sock: any, chatId: string, quoted: any): (text: string) => Promise<void> {
    let key: any;
    return async (text: string) => {
        try {
            if (!key) {
                const sent = await sock.sendMessage(chatId, { text }, { quoted });
                key = sent?.key;
            } else {
                await sock.sendMessage(chatId, { text, edit: key });
            }
        } catch { /* status text is cosmetic */ }
    };
}
