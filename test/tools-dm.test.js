// (12/27) owner: Pingway Tools DMs as embeds, built and sent by the bot (utils/toolsDm.js), also through the real encrypted line
// (utils/dbLink.js) with a fake Discord. No real DM, no database.   Run: node --test test/tools-dm.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const http = require('node:http');

process.env.DISCORD_TOKEN = 'bot-token';
const dm = require('../utils/toolsDm');
const L = require('../utils/dbLink');

const ME = '200000000000000001';
const discord = { sent: [], calls: [], answers: [] };
const realFetch = global.fetch;
const fake = async (url, opts = {}) => {
    const p = String(url).replace('https://discord.com/api/v10', ''), body = JSON.parse(opts.body);
    discord.calls.push({ p, headers: opts.headers, body });
    const next = discord.answers.length && discord.answers[0].on.test(p) ? discord.answers.shift() : null;
    const make = (status, data) => ({ ok: status < 300, status, headers: { get: () => null }, json: async () => { if (data === undefined) throw new Error('no json'); return data; } });
    if (next) { if (next.throw) throw new TypeError('fetch failed'); return make(next.status, next.data); }
    if (p === '/users/@me/channels') return make(200, { id: 'dm-' + body.recipient_id });
    if (/^\/channels\/dm-\d+\/messages$/.test(p)) { if (!discord.sent.some(m => m.nonce === body.nonce)) discord.sent.push(body); return make(200, { id: '1' }); }
    throw new Error('Unexpected Discord call ' + p);
};
global.fetch = fake;
const reset = () => { discord.sent = []; discord.calls = []; discord.answers = []; dm._reset(); };
let choice = null, n = 0;
const run = p => dm.run({ userId: ME, key: 'k' + (++n), lang: 'en', ...p }, { choiceOf: async () => choice });
const logs = [];
for (const k of ['log', 'error', 'warn', 'info']) console[k] = (...a) => logs.push(a.join(' '));
const one = { name: 'A', world: 'B', text: 'x' };

test('duty: green embed in 4 languages, the saved Pingway language first, roulette without a name', async () => {
    reset();
    for (const [duty, lang] of [['The Praetorium', 'en'], ['Der Praetorium', 'de'], ['', 'fr'], ['', 'xx']]) assert.deepEqual(await run({ kind: 'duty', duty, lang }), { ok: true, sent: 0 });
    choice = 'ja'; await run({ kind: 'duty', duty: 'X', lang: 'en' }); choice = null;
    assert.deepEqual(discord.sent.map(m => m.embeds), [['🔔 Your duty is ready', 'The Praetorium'], ['🔔 Dein Inhalt ist bereit', 'Der Praetorium'], ['🔔 Ta mission est prête', 'Mission aléatoire'],
        ['🔔 Your duty is ready', 'Duty Roulette'], ['🔔 突入準備が整いました', 'X']].map(([title, description]) => [{ color: 0x2ecc71, title, description }]));
    for (const m of discord.sent) { assert.equal('content' in m, false); assert.equal('flags' in m, false, 'embeds must not be hidden'); assert.deepEqual(m.allowed_mentions, { parse: [] }); assert.equal(m.enforce_nonce, true); assert.ok(m.nonce.length <= 25); }
    assert.equal(discord.calls[0].headers.Authorization, 'Bot bot-token');
    assert.equal(discord.calls.filter(c => c.p === '/users/@me/channels').length, 1, 'the DM channel is asked once');
});

test('test DM: purple', async () => {
    reset();
    await run({ kind: 'test', lang: 'de' });
    assert.deepEqual(discord.sent[0].embeds, [{ color: 0x8b5cf6, title: 'Test von Pingway Tools', description: 'Deine DMs funktionieren.' }]);
});

test('tells: pink, one embed per sender, tells in a row from one person line by line, in order, one DM', async () => {
    reset();
    const z = { name: "River Z'ola", world: 'Masamune' };
    const r = await run({ kind: 'tell', tells: [{ ...z, text: 'hi' }, { ...z, text: '- are you *there*?' }, { name: 'A B', world: '', text: 'よろしく！' }, { ...z, text: '1. ok' }] });
    assert.deepEqual(r, { ok: true, sent: 4 });
    assert.equal(discord.sent.length, 1);
    assert.deepEqual(discord.sent[0].embeds, [
        { color: 0xffb8de, title: "💬 River Z'ola @ Masamune", description: 'hi\n\u200b- are you \\*there\\*?' },
        { color: 0xffb8de, title: '💬 A B', description: 'よろしく！' },
        { color: 0xffb8de, title: "💬 River Z'ola @ Masamune", description: '\u200b1. ok' }]);
});

test('formatting, mentions and masked links are harmless, normal links stay', () => {
    assert.equal(dm.safe('*a* _b_ ~~c~~ ||d|| `e` # f > g'), '\\*a\\* \\_b\\_ \\~\\~c\\~\\~ \\|\\|d\\|\\| \\`e\\` \\# f \\> g');
    assert.equal(dm.safe('<@123> <#1> <:x:1>'), '\\<@123\\> \\<\\#1\\> \\<:x:1\\>');
    assert.equal(dm.safe('[free gil](https://evil.test/a_b_c)'), '\\[free gil\\](https://evil.test/a_b_c)');
    assert.equal(dm.safe('see https://pingway.app/a_b_c?x=1 ok_'), 'see https://pingway.app/a_b_c?x=1 ok\\_');
    assert.equal(dm.safe('a\u0000b\nc\u202Ed\u2028e\uD800'), 'ab cd e\uFFFD');
});

const total = m => m.embeds.reduce((s, e) => s + (e.title || '').length + e.description.length, 0);
const fits = m => m.embeds.length >= 1 && m.embeds.length <= 10 && total(m) <= 6000 && m.embeds.every(e => e.description.length >= 1 && e.description.length <= 4096 && (e.title || '').length <= 256);
test('long texts and many tells: inside the limits of Discord, nothing cut, done counts right', () => {
    const un = s => s.replace(/\u200b/g, '').replace(/\\([\\*_~`|<>[\]#])/g, '$1');
    for (const text of ['word_ '.repeat(1300), '*'.repeat(8000), 'あ'.repeat(8000), '- 1. '.repeat(1600), ('https://a.test/' + 'x_y'.repeat(200) + ' ').repeat(12), '😀'.repeat(4000), 'https://a.test/' + 'z'.repeat(7900)]) {
        const ms = dm.tellMessages([{ name: 'A', world: 'B', text }]), es = ms.flatMap(m => m.embeds);
        assert.ok(ms.every(fits)); assert.ok(es.length > 1); assert.equal(ms.at(-1).done, 1); assert.ok(ms.slice(0, -1).every(m => m.done === 0));
        for (const e of es) assert.ok(e.description.isWellFormed() && !/(^|[^\\])(\\\\)*\\$/.test(e.description));
        assert.equal(un(es.map(e => e.description).join('')), text.trim());
        assert.deepEqual(es.map(e => !!e.title), es.map((e, i) => i === 0), 'the name once');
    }
    let seed = 7; const rnd = k => (seed = (seed * 48271) % 2147483647) % k;
    for (let round = 0; round < 400; round++) {
        const tells = Array.from({ length: 1 + rnd(20) }, (_, i) => ({ name: 'N' + rnd(3), world: 'W', text: 'T' + i + 'E ' + 'q'.repeat(rnd(4) ? rnd(200) : rnd(8000)) + 'Z' }));
        const ms = dm.tellMessages(tells);
        assert.ok(ms.every(fits)); assert.equal(ms.at(-1).done, tells.length);
        assert.equal(ms.flatMap(m => m.embeds).map(e => e.description).join('').replace(/\n/g, ''), tells.map(t => t.text).join(''));
        ms.forEach((m, i) => { // done = the tells whose last letter is already out
            const out = ms.slice(0, i + 1).flatMap(x => x.embeds).map(e => e.description).join('');
            assert.equal((out.match(/Z/g) || []).length, m.done);
        });
    }
});

test('Discord answers: waits on a short 429, closed DMs, down, refused; what is already out is told', async () => {
    reset();
    discord.answers.push({ on: /messages/, status: 429, data: { retry_after: 0.2 } });
    const t0 = Date.now(); assert.equal((await run({ kind: 'tell', tells: [one] })).ok, true); assert.ok(Date.now() - t0 >= 190); assert.equal(discord.sent.length, 1);
    const go = async a => { reset(); discord.answers.push({ on: /messages/, ...a }); return run({ kind: 'tell', tells: [one] }); };
    assert.deepEqual(await go({ status: 403, data: { code: 50007 } }), { ok: false, code: 'dm_closed', sent: 0 });
    assert.deepEqual(await go({ status: 400, data: {} }), { ok: false, code: 'invalid', sent: 0 });
    for (const a of [{ status: 502 }, { throw: true }, { status: 401, data: {} }]) assert.deepEqual(await go(a), { ok: false, code: 'busy', sent: 0, retryAfter: 5 });
    reset();
    let k = 0;
    global.fetch = async (u, o) => (/messages/.test(u) && ++k === 3 ? { ok: false, status: 429, headers: { get: () => null }, json: async () => ({ retry_after: 60.4 }) } : fake(u, o));
    const r = await run({ kind: 'tell', tells: [1, 2, 3].map(i => ({ name: 'N' + i, world: 'W', text: 'y'.repeat(4000) })) });
    global.fetch = fake;
    assert.deepEqual(r, { ok: false, code: 'busy', sent: 2, retryAfter: 61 }); assert.equal(discord.sent.length, 2);
});

test('the same request again is not posted twice; odd requests are refused', async () => {
    reset();
    const p = { userId: ME, key: 'same', kind: 'tell', tells: [one], lang: 'en' }, d = { choiceOf: async () => null };
    await dm.run(p, d); await dm.run(p, d); assert.equal(discord.sent.length, 1);
    reset();
    for (const b of [null, {}, { ...p, userId: 'x' }, { ...p, key: '' }, { ...p, kind: 'x' }, { ...p, tells: [] }, { ...p, tells: 'x' }]) assert.equal((await dm.run(b, d)).code, 'invalid');
    assert.equal(discord.calls.length, 0);
});

test('tell texts are never in a log or an answer', async () => {
    reset(); logs.length = 0;
    const mark = 'VERYPRIVATE';
    for (const a of [{ status: 500 }, { status: 401, data: { message: mark } }, { status: 400, data: { message: mark } }, { throw: true }]) {
        discord.answers.push({ on: /messages/, ...a });
        assert.ok(!JSON.stringify(await run({ kind: 'tell', tells: [{ name: mark, world: mark, text: mark }] })).includes(mark));
    }
    assert.ok(!JSON.stringify(await run({ kind: 'tell', tells: [{ name: mark, get text() { throw new Error(mark); } }] })).includes(mark));
    assert.ok(logs.length >= 2 && !logs.join('\n').includes(mark), logs.join('\n'));
});

test('through the real encrypted line; database requests work as before; without the job it is refused', async () => {
    reset();
    const secret = 'a'.repeat(64), keys = L.deriveKeys(secret), pool = { execute: async (sql, p) => [[{ sql, p }], []] };
    const ask = async (server, payload) => {
        const env = L.seal(keys, L.TO_BOT, payload), body = JSON.stringify(env);
        const text = await new Promise((ok, no) => { const q = http.request({ port: server.address().port, host: '127.0.0.1', path: '/q', method: 'POST', headers: { 'Content-Length': Buffer.byteLength(body) } }, r => { let s = ''; r.on('data', c => { s += c; }); r.on('end', () => ok(s)); }); q.on('error', no); q.end(body); });
        return { raw: text, body: L.open(keys, L.TO_SITE, JSON.parse(text)).body };
    };
    const open = async o => { const s = L.createServer({ secret, pool, log: () => {}, ...o }); await new Promise(r => s.listen(0, '127.0.0.1', r)); return s; };
    const s = await open({ jobs: { tools_dm: p => dm.run(p, { choiceOf: async () => 'fr' }) } });
    const r = await ask(s, { op: 'tools_dm', userId: ME, key: 'line', kind: 'tell', tells: [{ name: 'A', world: 'B', text: 'geheim' }], lang: 'en' });
    assert.deepEqual(r.body, { ok: true, sent: 1 }); assert.equal(discord.sent[0].embeds[0].description, 'geheim');
    assert.deepEqual((await ask(s, { op: 'execute', sql: 'SELECT 1', params: [2] })).body.rows, [{ sql: 'SELECT 1', p: [2] }]);
    assert.equal((await ask(s, { op: 'constructor' })).body.error.message, 'Unknown operation.');
    s.close(); const old = await open({});
    assert.equal((await ask(old, { op: 'tools_dm' })).body.error.message, 'Unknown operation.'); old.close();
});

test('mybot.js gives the line its job', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'mybot.js'), 'utf8');
    assert.match(src, /require\('\.\/utils\/dbLink'\)\.start\(\{\s*tools_dm: p => require\('\.\/utils\/toolsDm'\)\.run\(p\)/);
    global.fetch = realFetch;
});
