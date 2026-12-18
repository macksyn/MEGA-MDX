/**
 * lib/songIntent.ts
 *
 * Decides whether a chat message is a request to play/send a song, and extracts the search query.
 * Pure function, no side effects, no network.
 *
 * Design rule: a false positive (hijacking normal chat) is worse than a miss, so the message must
 * START with a music verb ("play me …", "send me the song …", "i wanna hear …"). Mentions of
 * playing games/sports/instruments are rejected, and vague asks ("play some music") are reported as
 * `vague` so the bot can ask which song instead of searching for the word "music".
 */

export type SongIntent =
    | { kind: 'query'; query: string }
    | { kind: 'reference' }   // "play it" / "play that song": WHICH song depends on the conversation
    | { kind: 'vague' };      // "play some music": no song at all

const FILLER = /^[\s,.!?-]*(?:hey|hi|yo|abeg|pls|plz|please|bro|boss|oga|man|groq|so|ok|okay|alright|now|then)\b/i;
const POLITE = /^[\s,.!?-]*(?:(?:can|could|will|would)\s+(?:you|u|ya)|(?:i\s+(?:want|wanna|need)\s+you\s+to)|go\s+ahead\s+and|kindly|just|please|pls|plz|abeg)\b/i;

const PLAY    = /^(?:play|put\s+on|spin)\s+(.+)$/i;
const HEAR    = /^(?:i\s+(?:wanna|want\s+to|would\s+like\s+to|'d\s+like\s+to|need\s+to)\s+(?:hear|listen\s+to)|(?:let\s+me|lemme)\s+(?:hear|listen\s+to)|put\s+me\s+on\s+to)\s+(.+)$/i;
const NOUN    = '(?:song|track|music|audio|mp3|tune|banger|jam)s?';
// "send me the song X" — a music noun is REQUIRED, so "send me the report" never matches
const SEND    = new RegExp(`^(?:send|drop|give|get|fetch|find|bring)\\s+(?:me\\s+|us\\s+)?(?:(?:the|that|this|a|an|some|one|any)\\s+)*${NOUN}\\b\\s*(.*)$`, 'i');

// Things people "play" that are not music
const NOT_MUSIC = /^(?:(?:a|the|some|any)\s+)?(?:games?|video\s*games?|football|soccer|chess|ludo|draughts|cards?|ball|basketball|tennis|golf|fifa|pes|cod|pubg|ps\d|xbox|dice|truth|dare|tricks?|jokes?|pranks?|along|dead|fair|around|safe|hide|role|roles|hard\s+to\s+get|dumb|stupid|guitar|piano|drums?|bass|violin|instrument|scrabble|monopoly|wordle|trivia|quiz|with|it\s+(?:cool|safe|down|by\s+ear)|the\s+(?:fool|victim|part|role))\b/i;

const VAGUE = /^(?:(?:(?:the|that|this|a|an|some|any|one)\s+)?(?:song|track|tune|banger|jam|music)s?|a|an|some|any|one|it|that|this|something|anything|something\s+(?:good|nice|chill|fresh|lit))$/i;

// "it", "that", "that song": points back at something said earlier in the chat
const REFERENCE = /^(?:it|that|this|(?:that|this|the)\s+(?:song|track|tune|banger|jam))$/i;

const TRAILING = /\s+(?:for\s+me|for\s+us|please|pls|plz|abeg|now|right\s+now|asap|again|na|ok|okay|thanks|thank\s+you|bro|boss|oga|man)\s*[.!?]*$/i;
const ME_US    = /^(?:me|us|for\s+me|for\s+us)\s+/i;
// "the song X" / "a track called X" / "songs by X": strip determiners ONLY when a music noun follows,
// otherwise "play One Dance" would lose its "One".
const NOUN_LEAD = new RegExp(`^(?:(?:the|that|this|a|an|some|one|any)\\s+)*${NOUN}\\s+(?:(?:called|titled|named|by|:|-)\\s+)?`, 'i');
const NAMED     = /^(?:called|titled|named)\s+/i;

function clean(raw: string): string {
    let q = raw.replace(/[“”]/g, '"').replace(/[‘’]/g, "'").trim();
    const url = q.match(/https?:\/\/\S+/i)?.[0];
    if (url) return url;

    q = q.replace(ME_US, '');
    q = NOUN_LEAD.test(q) ? q.replace(NOUN_LEAD, '') : q.replace(NAMED, '');
    for (let i = 0; i < 4; i++) {
        const next = q.replace(TRAILING, '').trim();
        if (next === q) break;
        q = next;
    }
    return q.replace(/^["'`]+|["'`]+$/g, '').replace(/[.!?,;:]+$/g, '').replace(/\s+/g, ' ').trim();
}

export function detectSongRequest(text: string): SongIntent | null {
    let s = (text || '').replace(/\s+/g, ' ').trim();
    if (!s || s.length > 200) return null;

    // peel off leading "hey bro, abeg, can you please …"
    for (let i = 0; i < 8; i++) {
        const next = s.replace(FILLER, '').replace(POLITE, '').trim();
        if (next === s) break;
        s = next;
    }
    s = s.replace(/^[\s,.!?-]+/, '');

    let rest: string | undefined;
    const send = s.match(SEND);
    if (send) rest = send[1] ?? '';
    else {
        const hear = s.match(HEAR);
        if (hear) rest = hear[1];
        else {
            const play = s.match(PLAY);
            if (play) {
                const afterMe = play[1].replace(/^(?:me|us|for\s+me|for\s+us)\s+/i, '');
                if (NOT_MUSIC.test(afterMe) || NOT_MUSIC.test(play[1])) return null;
                rest = play[1];
            }
        }
    }
    if (rest === undefined) return null;

    // "play the VIDEO of …" is a video request, not a song one
    if (/\bvideo\b/i.test(rest) && !/https?:\/\//i.test(rest)) return null;

    const query = clean(rest);
    if (!query || VAGUE.test(query)) return REFERENCE.test(query) ? { kind: 'reference' } : { kind: 'vague' };
    if (query.split(' ').length > 14 || query.length > 120) return null; // an essay, not a song title
    return { kind: 'query', query };
}
