// Reaction roles: per-emoji text. Pingway's posted message = general message, then one "<emoji> <text>" line per emoji
// that has a text. The hash covers the final text (changing a text edits the message); old rows without texts stay as
// they are; messages in "existing" mode (someone else's message) are never edited.
// Plain node, no Discord / database:  node --test test/reaction-roles-text.test.js
'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const crypto = require('crypto');
const Module = require('module');

const ROOT = path.join(__dirname, '..');

// ---------- module stand-ins ----------
function inject(file, exports) {
    const m = new Module(file);
    m.filename = file;
    m.loaded = true;
    m.exports = exports;
    require.cache[file] = m;
}
function canLoad(name) { try { require.resolve(name); return true; } catch (e) { return false; } }
if (!canLoad('discord.js')) {
    const orig = Module._resolveFilename;
    Module._resolveFilename = function (request, ...rest) {
        if (request === 'discord.js') return 'shim:discord.js';
        return orig.call(this, request, ...rest);
    };
    inject('shim:discord.js', { Routes: { guildMemberRole: (g, u, r) => '/guilds/' + g + '/members/' + u + '/roles/' + r } });
}

// Fake database: rr_messages
const db = { rows: [], writes: [] };
const pool = {
    async execute(sql, params = []) {
        const q = sql.replace(/\s+/g, ' ').trim();
        if (/^CREATE TABLE IF NOT EXISTS rr_messages/.test(q)) return [[]];
        if (/^SHOW COLUMNS FROM rr_messages LIKE 'perk_owner'/.test(q)) return [[{ Field: 'perk_owner' }]];
        if (/^SELECT \* FROM rr_messages/.test(q)) return [db.rows.map(r => ({ ...r }))];
        if (/^UPDATE rr_messages SET/.test(q)) {
            db.writes.push({ q, params });
            const id = params[params.length - 1];
            const r = db.rows.find(x => String(x.id) === String(id));
            if (r) {
                const cols = q.slice('UPDATE rr_messages SET '.length, q.indexOf(' WHERE')).split(',').map(s => s.trim().split(' ')[0]);
                cols.forEach((c, i) => { r[c] = params[i]; });
            }
            return [{ affectedRows: 1 }];
        }
        if (/^DELETE FROM rr_messages/.test(q)) return [{ affectedRows: 1 }];
        throw new Error('Fake pool: unexpected SQL: ' + q);
    }
};
inject(path.join(ROOT, 'utils', 'db.js'), { pool });
inject(path.join(ROOT, 'utils', 'membership.js'), {
    ownerHasMembership: async () => false,
    sponsorHasPerks: async () => false,
    findPerksAdmin: async () => null
});

const rr = require('../utils/reactionRoles');
const { buildText } = rr;

const sha = s => crypto.createHash('sha256').update(s).digest('hex');

// ---------- fake Discord ----------
function makeWorld() {
    const sent = [];
    const edits = [];
    const messages = new Map();
    let nextId = 900;
    const makeMessage = (id, content, author) => ({
        id, content, author: { id: author },
        reactions: { cache: Object.assign(new Map(), { find(fn) { for (const v of this.values()) if (fn(v)) return v; return undefined; } }) },
        async edit(data) { edits.push({ id, ...data }); this.content = data.content; return this; },
        async react() {},
        async delete() { messages.delete(id); }
    });
    const channel = {
        id: 'C1',
        isTextBased: () => true,
        async send(data) { const m = makeMessage(String(nextId++), data.content, 'BOT'); messages.set(m.id, m); sent.push(data); return m; },
        messages: { async fetch(id) { const m = messages.get(String(id)); if (!m) { const e = new Error('Unknown Message'); e.code = 10008; throw e; } return m; } }
    };
    const guild = { id: 'G1', name: 'Test', ownerId: 'O1', channels: { cache: new Map([['C1', channel]]) } };
    const client = { user: { id: 'BOT' }, guilds: { cache: new Map([['G1', guild]]) } };
    return { client, channel, messages, sent, edits, makeMessage };
}

let rowId = 1;
function row(extra) {
    return {
        id: rowId++, guild_id: 'G1', position: 0, mode: 'post', channel_id: 'C1', message_id: null,
        content: 'Pick your roles', pairs: '[]', posted_channel_id: null, posted_hash: null, status: null,
        deleted: 0, updated_at: Date.now() + rowId, perk_owner: null, ...extra
    };
}

// ---------- buildText ----------
test('buildText: no texts -> exactly the general message (old rows unchanged)', () => {
    const pairs = [{ emoji: { name: '💌' }, roleId: '1' }, { emoji: { id: '55', name: 'trex' }, roleId: '2' }];
    assert.equal(buildText('Hello', pairs), 'Hello');
    assert.equal(buildText('Hello', []), 'Hello');
    assert.equal(buildText(null, pairs), '');
});

test('buildText: empty / space-only / non-string texts give no line', () => {
    const pairs = [
        { emoji: { name: '💌' }, roleId: '1', text: '' },
        { emoji: { name: '🔥' }, roleId: '2', text: '   ' },
        { emoji: { name: '⭐' }, roleId: '3', text: 42 }
    ];
    assert.equal(buildText('Hello', pairs), 'Hello');
});

test('buildText: unicode, custom and animated emojis, pair order, trimmed texts', () => {
    const pairs = [
        { emoji: { name: '💌' }, roleId: '1', text: '  for @release  ' },
        { emoji: { name: '🔥' }, roleId: '2' },
        { emoji: { id: '111', name: 't_rex', animated: false }, roleId: '3', text: 'for S ranks & Boss FATEs channel' },
        { emoji: { id: '222', name: 'party', animated: true }, roleId: '4', text: 'for parties' }
    ];
    assert.equal(buildText('Pick your roles', pairs),
        'Pick your roles\n\n💌 for @release\n<:t_rex:111> for S ranks & Boss FATEs channel\n<a:party:222> for parties');
});

test('buildText: empty general message -> no blank line, only the lines', () => {
    const pairs = [{ emoji: { name: '💌' }, roleId: '1', text: 'news' }, { emoji: { name: '🔥' }, roleId: '2', text: 'raids' }];
    assert.equal(buildText('', pairs), '💌 news\n🔥 raids');
    assert.equal(buildText(null, pairs), '💌 news\n🔥 raids');
});

// ---------- syncing (post / edit) ----------
test('new post: sends the general message + lines, no pings, stores the hash of the full text', async () => {
    const w = makeWorld();
    const pairs = [{ emoji: { name: '💌' }, roleId: '1', text: 'for @everyone news' }, { emoji: { id: '7', name: 'x', animated: true }, roleId: '2' }];
    const r = row({ pairs: JSON.stringify(pairs) });
    db.rows = [r];
    await rr.load(w.client);
    assert.equal(w.sent.length, 1);
    const expected = 'Pick your roles\n\n💌 for @everyone news';
    assert.equal(w.sent[0].content, expected);
    assert.deepEqual(w.sent[0].allowedMentions, { parse: [] });
    assert.equal(r.posted_hash, sha(expected));
    assert.ok(r.message_id);
});

test('old row without texts: hash equals sha256(content) -> no edit, nothing sent', async () => {
    const w = makeWorld();
    const msg = w.makeMessage('500', 'Pick your roles', 'BOT');
    w.messages.set('500', msg);
    const r = row({
        message_id: '500', posted_channel_id: 'C1', posted_hash: sha('Pick your roles'),
        pairs: JSON.stringify([{ emoji: { name: '💌' }, roleId: '1' }, { emoji: { id: '9', name: 'y' }, roleId: '2' }])
    });
    db.rows = [r];
    await rr.load(w.client);
    assert.equal(w.edits.length, 0);
    assert.equal(w.sent.length, 0);
    assert.equal(r.posted_hash, sha('Pick your roles'));
});

test('adding / changing a text edits the message and stores the new hash', async () => {
    const w = makeWorld();
    const msg = w.makeMessage('501', 'Pick your roles', 'BOT');
    w.messages.set('501', msg);
    const r = row({
        message_id: '501', posted_channel_id: 'C1', posted_hash: sha('Pick your roles'),
        pairs: JSON.stringify([{ emoji: { name: '💌' }, roleId: '1', text: 'for news' }])
    });
    db.rows = [r];
    await rr.load(w.client);
    assert.equal(w.edits.length, 1);
    assert.equal(w.edits[0].content, 'Pick your roles\n\n💌 for news');
    assert.deepEqual(w.edits[0].allowedMentions, { parse: [] });
    assert.equal(r.posted_hash, sha('Pick your roles\n\n💌 for news'));

    // The text changes on the website (updated_at bumps) -> edited again
    r.pairs = JSON.stringify([{ emoji: { name: '💌' }, roleId: '1', text: 'for release news' }]);
    r.updated_at += 1;
    await rr.load(w.client);
    assert.equal(w.edits.length, 2);
    assert.equal(w.edits[1].content, 'Pick your roles\n\n💌 for release news');
    assert.equal(r.posted_hash, sha('Pick your roles\n\n💌 for release news'));

    // Same text again after another save -> no extra edit
    r.updated_at += 1;
    await rr.load(w.client);
    assert.equal(w.edits.length, 2);
});

test('"existing" mode (someone else\'s message): texts are ignored, never edited or posted', async () => {
    const w = makeWorld();
    const msg = w.makeMessage('502', 'Someone else wrote this', 'USER');
    w.messages.set('502', msg);
    const r = row({
        mode: 'existing', message_id: '502', content: null,
        pairs: JSON.stringify([{ emoji: { name: '💌' }, roleId: '1', text: 'for news' }])
    });
    db.rows = [r];
    await rr.load(w.client);
    assert.equal(w.edits.length, 0);
    assert.equal(w.sent.length, 0);
    assert.equal(msg.content, 'Someone else wrote this');
    assert.equal(r.posted_hash, null);
    assert.equal(r.status, 'ok');
});
