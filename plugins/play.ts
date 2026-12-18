import type { BotContext } from '../types.js';
import axios from 'axios';
import { printLog } from '../lib/print.js';
import {
    searchYouTube, fetchAudio, cleanupFiles, isGrabberWarm, makeStatus, safeName,
} from '../lib/ytgrabber.js';

export default {
    command: 'play',
    aliases: ['plays'],
    category: 'music',
    description: 'Search and download a song as MP3 from YouTube',
    usage: '.play <artist + song name>',

    async handler(sock: any, message: any, args: string[], context: BotContext) {
        const chatId = context.chatId || message.key.remoteJid;
        const query = args.join(' ').trim();

        if (!query) return sock.sendMessage(
            chatId,
            { text: '*Which song do you want to play?*\nUsage: .play <artist + song name>\nExample: .play Wizkid Essence' },
            { quoted: message }
        );

        const status = makeStatus(sock, chatId, message);
        let temps: string[] = [];
        try {
            await status('🔍 *Searching...*');
            const track = await searchYouTube(query, { audioMode: true });
            if (!track) return status('❌ *No suitable results found!*\nMixes, live streams and 15+ min videos are skipped. Try adding the artist name.');

            await status(
                `✅ *Found:* ${track.title}\n⏱️ ${track.timestamp}\n👤 ${track.author}\n\n⏳ *Downloading...*` +
                (isGrabberWarm() ? '' : '\n_(server is waking up, this can take up to a minute)_')
            );

            const audio = await fetchAudio(track.url);
            temps = audio.temps;
            const fileName = `${safeName(track.title)}.${audio.ext === 'bin' ? 'mp3' : audio.ext}`;

            if (audio.asDocument) {
                await sock.sendMessage(chatId, {
                    document: { url: audio.filePath }, mimetype: audio.mimetype, fileName,
                }, { quoted: message });
                return;
            }

            let thumbnailBuffer: Buffer | undefined;
            try {
                const img = await axios.get(track.thumbnail, { responseType: 'arraybuffer', timeout: 8000 });
                thumbnailBuffer = Buffer.from(img.data);
            } catch { /* no thumbnail */ }

            await sock.sendMessage(chatId, {
                audio: { url: audio.filePath },
                mimetype: audio.mimetype,
                fileName,
                ptt: false,
                ...(thumbnailBuffer && {
                    contextInfo: {
                        externalAdReply: {
                            title: track.title,
                            body: `${track.author} • ${track.timestamp}`,
                            thumbnail: thumbnailBuffer,
                            mediaType: 2,
                            sourceUrl: track.url
                        }
                    }
                })
            }, { quoted: message });

        } catch (err: any) {
            printLog('error', `[PLAY] ${err.message}`);
            await status(`❌ *Failed:* ${err.message}`);
        } finally {
            await cleanupFiles(temps);
        }
    }
};
