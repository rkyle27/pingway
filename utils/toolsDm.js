// (12/27) owner: the DMs of the Pingway Tools plugin (duty pop, tells, test) are built and sent here, by the bot, as embeds.
// The plugin talks to the website; the website checks the link and hands the message over through the encrypted line
// (utils/dbLink.js, operation "tools_dm"). The texts of tells go straight to Discord: they are never put in the database, in an
// error or in a log.
//   in:  { userId, key, kind: 'duty' | 'tell' | 'test', duty?, tells?: [{ name, world, text }], lang }
//   out: { ok: true, sent } or { ok: false, code, retryAfter?, sent }    sent = how many tells are complete in Discord
//   code: 'dm_closed' (Discord refuses DMs to this person) | 'busy' (again after retryAfter seconds) | 'invalid' (Discord does not take it)
'use strict';

const crypto = require('crypto');
const { t, isLang, DEFAULT_LANG } = require('./i18n');

const API = 'https://discord.com/api/v10';
const COLOR = { duty: 0x2ecc71, tell: 0xffb8de, test: 0x8b5cf6 };
const TEXT_MAX = 4096;   // Discord's limits: the text of one embed,
const TOTAL_MAX = 6000;  // all titles and texts of one message together,
const EMBEDS_MAX = 10;   // embeds in one message
const WORK_MS = 8000;    // the website waits 10 seconds for the line: answer before that, the plugin comes back for the rest

// One line of plain text: control characters and text direction tricks out, line breaks become spaces
function clean(v) {
    return String(v == null ? '' : v).toWellFormed()
        .replace(/[\r\n\t\u2028\u2029]+/g, ' ')
        .replace(/[\u0000-\u001f\u007f-\u009f\u200b\u200e\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g, '')
        .trim();
}

// Discord formatting and mentions show as the typed characters. Links stay as they are (a "\" would break them).
const LINK_RE = /https?:\/\/[^\s<>"'`|*\\]+/gi;
const escapeMd = s => s.replace(/[\\*_~`|<>[\]#]/g, '\\$&');

/** Text -> pieces that must stay whole when a long text is split (one character with its "\"; a link) */
function pieces(text) {
    const out = [];
    const plain = s => { for (const ch of s) out.push(escapeMd(ch)); };
    let at = 0;
    for (const m of text.matchAll(LINK_RE)) {
        plain(text.slice(at, m.index));
        if (m[0].length <= TEXT_MAX / 2) out.push(m[0]); else for (const ch of m[0]) out.push(ch);
        at = m.index + m[0].length;
    }
    plain(text.slice(at));
    return out;
}
const safe = text => pieces(clean(text)).join('');

// a line must not start as a list
const line = s => (/^([-+]|\d+[.)])/.test(s) ? '\u200b' + s : s);

/** The text of one tell -> its parts of at most TEXT_MAX characters (nearly always one) */
function tellParts(text) {
    const parts = [];
    let cur = '';
    for (const p of pieces(clean(text))) {
        if (cur.length + p.length >= TEXT_MAX) { // one character stays free for line()
            // split at the last space when there is one in the second half, so words stay whole
            const sp = cur.lastIndexOf(' ');
            const cut = p !== ' ' && sp > TEXT_MAX / 2 ? sp + 1 : cur.length;
            parts.push(line(cur.slice(0, cut)));
            cur = cur.slice(cut);
        }
        cur += p;
    }
    parts.push(line(cur));
    return parts;
}

/** Tells -> messages { embeds, done } in order: one embed per sender (tells in a row from the same person line by line).
 *  done = how many tells are complete once this message is sent. */
function tellMessages(tells) {
    const out = [];
    let size = 0, sender = null;
    tells.forEach((tell, i) => {
        const world = safe(tell.world), title = '💬 ' + safe(tell.name) + (world ? ' @ ' + world : '');
        const parts = tellParts(tell.text);
        parts.forEach((text, k) => {
            let msg = out[out.length - 1];
            const last = msg && msg.embeds[msg.embeds.length - 1];
            if (last && k === 0 && parts.length === 1 && sender === title && last.description.length + 1 + text.length <= TEXT_MAX && size + 1 + text.length <= TOTAL_MAX) {
                last.description += '\n' + text;
                size += 1 + text.length;
            } else {
                const embed = { color: COLOR.tell, ...(k === 0 ? { title } : {}), description: text };
                const add = (k === 0 ? title.length : 0) + text.length;
                if (!msg || msg.embeds.length >= EMBEDS_MAX || size + add > TOTAL_MAX) { msg = { embeds: [], done: i }; out.push(msg); size = 0; }
                msg.embeds.push(embed);
                size += add;
            }
            sender = title;
            if (k === parts.length - 1) msg.done = i + 1;
        });
    });
    return out;
}

const dutyMessage = (duty, lang) => ({ embeds: [{ color: COLOR.duty, title: t(lang, 'tools.duty'), description: line(safe(duty)) || t(lang, 'tools.roulette') }], done: 0 });
const testMessage = lang => ({ embeds: [{ color: COLOR.test, title: t(lang, 'tools.testTitle'), description: t(lang, 'tools.testText') }], done: 0 });

/** Why a DM did not go out (code: see above) */
class DmError extends Error {
    constructor(code, retryAfter) {
        super('DM not sent: ' + code);
        this.code = code;
        this.retryAfter = retryAfter || 0;
    }
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// One POST to Discord with a JSON body. On 429 it waits as long as Discord says, if that still fits before `until`.
async function post(path, body, until) {
    for (;;) {
        let res;
        try {
            res = await fetch(API + path, {
                method: 'POST',
                headers: { Authorization: 'Bot ' + process.env.DISCORD_TOKEN, 'Content-Type': 'application/json', 'User-Agent': 'DiscordBot (https://pingway.app, 1.0)' },
                body: JSON.stringify(body)
            });
        } catch (e) { throw new DmError('busy', 5); }
        const data = await res.json().catch(() => null);
        if (res.ok) return data;
        if (res.status === 429) {
            const wait = Math.max(0.1, Number(data && data.retry_after) || Number(res.headers.get('retry-after')) || 1);
            if (Date.now() + wait * 1000 >= until) throw new DmError('busy', Math.ceil(wait));
            await sleep(wait * 1000);
            continue;
        }
        if (res.status === 403 || (data && (data.code === 50007 || data.code === 50033 || data.code === 10013))) throw new DmError('dm_closed');
        if (res.status === 400) throw new DmError('invalid');
        if (res.status < 500) console.error('❌ [TOOLS DM] Discord answered ' + res.status + '.'); // the status only, never the text
        throw new DmError('busy', 5);
    }
}

const channels = new Map(); // user id -> DM channel id (it never changes)
async function dmChannel(userId, until) {
    const known = channels.get(userId);
    if (known) return known;
    const ch = await post('/users/@me/channels', { recipient_id: userId }, until);
    if (!ch || !ch.id) throw new DmError('busy', 5);
    if (channels.size > 5000) channels.clear();
    channels.set(userId, String(ch.id));
    return String(ch.id);
}

/** The operation "tools_dm" of the line. Never throws. */
async function run(p, deps) {
    const until = Date.now() + WORK_MS;
    let sent = 0;
    try {
        const userId = String(p && p.userId), key = String((p && p.key) || '');
        if (!/^\d{15,22}$/.test(userId) || !key) throw new DmError('invalid');
        // the person's Pingway language, else the language of the game
        const choice = await ((deps && deps.choiceOf) || require('./userLanguage').getChoice)(userId);
        const lang = isLang(choice) ? choice : isLang(p.lang) ? p.lang : DEFAULT_LANG;
        let messages;
        if (p.kind === 'duty') messages = [dutyMessage(p.duty, lang)];
        else if (p.kind === 'test') messages = [testMessage(lang)];
        else if (p.kind === 'tell' && Array.isArray(p.tells) && p.tells.length) messages = tellMessages(p.tells);
        else throw new DmError('invalid');
        const channel = await dmChannel(userId, until);
        for (let i = 0; i < messages.length; i++) {
            // the same request sent again (its answer got lost) does not make Discord post the same message twice
            const nonce = crypto.createHash('sha256').update(key + '|' + i).digest('base64url').slice(0, 25);
            await post('/channels/' + channel + '/messages', { embeds: messages[i].embeds, allowed_mentions: { parse: [] }, nonce, enforce_nonce: true }, until);
            sent = messages[i].done;
        }
        return { ok: true, sent };
    } catch (e) {
        if (e instanceof DmError) return { ok: false, code: e.code, sent, ...(e.retryAfter ? { retryAfter: e.retryAfter } : {}) };
        console.error('❌ [TOOLS DM] Not sent: ' + ((e && e.name) || 'Error')); // the kind of error only, never the text
        return { ok: false, code: 'busy', retryAfter: 5, sent };
    }
}

module.exports = { run, clean, safe, tellParts, tellMessages, dutyMessage, testMessage, COLOR, TEXT_MAX, TOTAL_MAX, EMBEDS_MAX, _reset: () => channels.clear() };
