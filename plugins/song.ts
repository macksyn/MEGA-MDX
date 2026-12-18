import type { BotContext } from '../types.js';
import axios from 'axios';
import { printLog } from '../lib/print.js';
import {
    extractYouTubeId, canonicalYouTubeUrl, searchYouTube, fetchAudio,
    cleanupFiles, isGrabberWarm, makeStatus, safeName,
} from '../lib/ytgrabber.js';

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

        const status = makeStatus(sock, chatId, message);
        let temps: string[] = [];
        try {
            let url: string;
            let title: string | undefined;
            let author: string | undefined;
            let timestamp = '';
            let thumbnail: string | undefined;

            if (extractYouTubeId(query)) {
                url = canonicalYouTubeUrl(query)!;
                await status('⏳ *Fetching audio...*');
            } else {
                await status('🔍 *Searching...*');
                const track = await searchYouTube(query, { audioMode: true });
                if (!track) return status('❌ No suitable results found (mixes, live streams and 15+ min videos are skipped).');
                ({ url, title, author, timestamp, thumbnail } = track);
                await status(
                    `🎶 *${title}*\n👤 ${author}\n⏱ ${timestamp}\n\n⏳ Downloading...` +
                    (isGrabberWarm() ? '' : '\n_(server is waking up, this can take up to a minute)_')
                );
            }

            const audio = await fetchAudio(url);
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

        } catch (err: any) {
            printLog('error', `[SONG] ${err.message}`);
            await status(`❌ Failed: ${err.message}`);
        } finally {
            await cleanupFiles(temps);
        }
    }
};
