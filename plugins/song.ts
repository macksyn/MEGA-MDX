import type { BotContext } from '../types.js';
import { printLog } from '../lib/print.js';
import {
    extractYouTubeId, canonicalYouTubeUrl, searchYouTube, fetchAudio,
    cleanupFiles, isGrabberWarm, makeStatus, safeName,
} from '../lib/ytgrabber.js';
import { detectSongRequest } from '../lib/songIntent.js';

export interface SongResult { ok: boolean; title?: string; error?: string }

/**
 * Finds (by link or by "artist + song") and sends one song. Never throws.
 * Shared by the .song command and the chatbot's natural-language "play me X".
 */
export async function sendSong(sock: any, message: any, chatId: string, query: string): Promise<SongResult> {
    const status = makeStatus(sock, chatId, message);
    let temps: string[] = [];
    try {
        let url: string;
        let title: string | undefined;
        let author: string | undefined;
        let timestamp = '';
        let thumbnail: string | undefined;
        let seconds: number | undefined;

        if (extractYouTubeId(query)) {
            url = canonicalYouTubeUrl(query)!;
            await status('⏳ *Fetching audio...*');
        } else {
            await status('🔍 *Searching...*');
            const track = await searchYouTube(query, { audioMode: true });
            if (!track) {
                const error = 'No suitable results found (mixes, live streams and 15+ min videos are skipped).';
                await status(`❌ ${error}`);
                return { ok: false, error };
            }
            ({ url, title, author, timestamp, thumbnail, seconds } = track);
            await status(
                `🎶 *${title}*\n👤 ${author}\n⏱ ${timestamp}\n\n⏳ Downloading...` +
                (isGrabberWarm() ? '' : '\n_(server is waking up, this can take up to a minute)_')
            );
        }

        const audio = await fetchAudio(url, seconds);
        temps = audio.temps;
        const name = title || audio.info.title || 'song';
        const fileName = `${safeName(name)}.${audio.ext === 'bin' ? 'mp3' : audio.ext}`;

        if (thumbnail && !audio.asDocument) {
            try {
                await sock.sendMessage(chatId, {
                    image: { url: thumbnail },
                    caption: `🎶 *${name}*${author ? `\n👤 ${author}` : ''}${timestamp ? `\n⏱ ${timestamp}` : ''}`,
                }, { quoted: message });
            } catch { /* cosmetic */ }
        }

        await sock.sendMessage(
            chatId,
            audio.asDocument
                ? { document: { url: audio.filePath }, mimetype: audio.mimetype, fileName }
                : { audio: { url: audio.filePath }, mimetype: audio.mimetype, fileName, ptt: false },
            { quoted: message }
        );
        return { ok: true, title: name };

    } catch (err: any) {
        printLog('error', `[SONG] ${err.message}`);
        await status(`❌ Failed: ${err.message}`);
        return { ok: false, error: err.message };
    } finally {
        await cleanupFiles(temps);
    }
}

// ── Natural-language entry point (used by the chatbot) ────────────────────────

const pick = <T,>(a: T[]): T => a[Math.floor(Math.random() * a.length)];
const ASK_WHICH = [
    'Which song though? Drop the artist and the title 🎧',
    'Play what? Give me an artist and a song name 😅',
    "Say the song name, I'm not a mind reader 🎧",
];
const STILL_BUSY = [
    "Still sorting your last song 🎧 give me a sec",
    'Hold on, your last song is still coming 🎶',
];
const inFlight = new Set<string>();

/**
 * If `text` is a "play me <song>" style request, handles it and returns a short description of what
 * the bot did (for the chat history). Returns null if it is NOT a song request, so the caller carries
 * on with normal chat. Never throws.
 *
 * The download runs in the background on purpose: it can take up to a couple of minutes, and the
 * chatbot holds a per-user lock while handling a turn. Detaching keeps that person's chat responsive.
 */
export async function handleSongChat(
    sock: any, message: any, chatId: string, senderId: string, text: string
): Promise<string | null> {
    try {
        const intent = detectSongRequest(text);
        if (!intent) return null;

        if (intent.kind === 'vague') {
            await sock.sendMessage(chatId, { text: pick(ASK_WHICH) }, { quoted: message });
            return 'Asked which song they want.';
        }

        const key = `${senderId}__${chatId}`;
        if (inFlight.has(key)) {
            await sock.sendMessage(chatId, { text: pick(STILL_BUSY) }, { quoted: message });
            return "Said I'm still busy with their previous song.";
        }

        inFlight.add(key);
        void sendSong(sock, message, chatId, intent.query)
            .catch(e => printLog('error', `[SONG] chat request crashed: ${e?.message}`))
            .finally(() => inFlight.delete(key));

        return `Sent them the song "${intent.query}" (as audio).`;
    } catch (e: any) {
        printLog('error', `[SONG] handleSongChat: ${e?.message}`);
        return null; // anything unexpected: fall back to normal chat rather than going silent
    }
}

// ── .song command ─────────────────────────────────────────────────────────────

export default {
    command: 'song',
    aliases: ['music', 'audio', 'mp3'],
    category: 'music',
    description: 'Download song from YouTube (MP3)',
    usage: '.song <artist + song name | youtube link>',

    async handler(sock: any, message: any, args: string[], context: BotContext) {
        const chatId = context.chatId || message.key.remoteJid;
        const query = args.join(' ').trim();

        if (!query) return sock.sendMessage(
            chatId,
            { text: '🎵 *Song Downloader*\n\nUsage:\n.song <artist + song name | YouTube link>\n\nExample: .song Burna Boy Last Last' },
            { quoted: message }
        );

        await sendSong(sock, message, chatId, query);
    }
};
