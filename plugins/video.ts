import type { BotContext } from '../types.js';
import { printLog } from '../lib/print.js';
import {
    DEFAULT_VIDEO_QUALITY, extractYouTubeId, canonicalYouTubeUrl,
    searchYouTube, fetchVideo, cleanupFiles, isGrabberWarm, safeName,
} from '../lib/ytgrabber.js';

const QUALITY_RE = /^(144|240|360|480|720|1080)p?$/i;
const LOOKS_LIKE_URL = /^(https?:\/\/|www\.|m\.|youtu\.be\/|(?:music\.)?youtube\.com\/)/i;

export default {
    command: 'video',
    aliases: ['ytmp4', 'ytvideo', 'ytdl'],
    category: 'download',
    description: 'Download YouTube videos by link or search',
    usage: '.video <youtube link | search query> [360|480|720|1080]',

    /**
     * Returns true on success, false on failure.
     * When called through the .download gateway (context.silent) failures are
     * THROWN instead of messaged, so the gateway can show them on its own status
     * message and the group auto-downloader can react ❌ instead of ✅.
     */
    async handler(sock: any, message: any, args: string[], context: BotContext): Promise<boolean> {
        const chatId = context.chatId || message.key.remoteJid;
        const silent = Boolean(context.silent);
        const reply = (text: string) => sock.sendMessage(chatId, { text }, { quoted: message });

        // optional trailing quality, e.g. ".video faded alan walker 720"
        const words = [...args];
        let quality = DEFAULT_VIDEO_QUALITY;
        if (words.length > 1 && QUALITY_RE.test(words[words.length - 1])) {
            quality = words.pop()!.replace(/p$/i, '');
        }
        const query = words.join(' ').trim();

        if (!query) {
            await reply('🎥 *What video do you want to download?*\nExamples:\n.video Alan Walker Faded\n.video https://youtu.be/dQw4w9WgXcQ 720');
            return false;
        }

        let temps: string[] = [];
        try {
            let ytUrl: string;
            let title: string | undefined;
            let thumb: string | undefined;

            const id = extractYouTubeId(query);
            if (id) {
                ytUrl = canonicalYouTubeUrl(query)!;
                thumb = `https://i.ytimg.com/vi/${id}/hqdefault.jpg`;
            } else if (LOOKS_LIKE_URL.test(query)) {
                throw new Error('Not a valid YouTube link');
            } else {
                const found = await searchYouTube(query, { audioMode: false });
                if (!found) throw new Error('No videos found (results were live streams or longer than 30 min)');
                ytUrl = found.url;
                title = found.title;
                thumb = found.thumbnail;
            }

            if (!silent) {
                try {
                    await sock.sendMessage(chatId, {
                        image: { url: thumb! },
                        caption: `🎬 *${title || query}*\n⬇️ Downloading ${quality}p...` +
                            (isGrabberWarm() ? '' : '\n_(server is waking up, this can take up to a minute)_'),
                    }, { quoted: message });
                } catch { /* thumbnail is cosmetic */ }
            }

            const video = await fetchVideo(ytUrl, quality);
            temps = [video.filePath];

            const name = title || video.info.title || 'Video';
            const content = {
                mimetype: video.mimetype,
                fileName: `${safeName(name)}.${video.ext}`,
                caption: `🎬 *${name}*\n\n> _Groq™_`,
            };
            await sock.sendMessage(
                chatId,
                video.asDocument
                    ? { document: { url: video.filePath }, ...content }
                    : { video: { url: video.filePath }, ...content },
                { quoted: message }
            );
            return true;

        } catch (err: any) {
            printLog('error', `[VIDEO] ${err.message}`);
            if (silent) throw err;
            await reply(`❌ Download failed!\nReason: ${err.message}`);
            return false;
        } finally {
            await cleanupFiles(temps);
        }
    }
};
