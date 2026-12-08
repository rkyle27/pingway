// /hunt (hunt pings): setup window (permissions, screens, saving), matching (world / data center / region / kind),
// the dispatcher (send once, edit on location / death / false report, also after a restart), and the optional private
// hunt feed (missing module, missing login). Fake Discord + fake database, PINGWAY_NO_PRIVATE=1.
// Plain node, no Discord / database:  node --test test/hunt.test.js
'use strict';

process.env.PINGWAY_NO_PRIVATE = '1';
console.log = () => {}; // the dispatcher's console lines are not needed here (test 'feed' checks them itself)

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const Module = require('module');

const ROOT = path.join(__dirname, '..');

function inject(file, exports) {
    const m = new Module(file);
    m.filename = file;
    m.loaded = true;
    m.exports = exports;
    require.cache[file] = m;
}

// ---------- discord.js stand-in: builders that record what was set ----------
function recorder(kind) {
    const o = { kind, set: {}, items: [] };
    const p = new Proxy(o, {
        get(t, k) {
            if (k in t) return t[k];
            if (typeof k !== 'string') return undefined;
            return (...a) => {
                if (k.startsWith('add')) t.items.push(...a.flat());
                else t.set[k] = a.length > 1 ? a : a[0];
                return p;
            };
        }
    });
    return p;
}
const PERM = { Administrator: 8n, ManageGuild: 32n, ViewChannel: 1024n, SendMessages: 2048n };
const djs = {
    SlashCommandBuilder: function () { return recorder('command'); },
    ActionRowBuilder: function () { return recorder('row'); },
    ButtonBuilder: function () { return recorder('button'); },
    StringSelectMenuBuilder: function () { return recorder('string'); },
    ChannelSelectMenuBuilder: function () { return recorder('channel'); },
    RoleSelectMenuBuilder: function () { return recorder('role'); },
    ButtonStyle: { Primary: 1, Secondary: 2, Success: 3, Danger: 4, Link: 5 },
    ChannelType: { GuildText: 0, GuildAnnouncement: 5 },
    MessageFlags: { Ephemeral: 64 },
    PermissionFlagsBits: PERM
};
inject('shim:discord.js', djs);
const origResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
    if (request === 'discord.js') return 'shim:discord.js';
    return origResolve.call(this, request, ...rest);
};

// ---------- language / database stand-ins ----------
const lang = { v: 'en', user: {}, guild: 'en' };
inject(path.join(ROOT, 'utils', 'userLanguage.js'), {
    forInteraction: async () => lang.v,
    forUser: async id => lang.user[id] || 'en',
    forGuild: () => lang.guild
});
inject(path.join(ROOT, 'utils', 'db.js'), { pool: { execute: async () => { throw new Error('use the fake pool'); } } });

const db = { users: new Map(), guilds: new Map(), sent: [], nextId: 1, sql: [], columns: null, alterFail: null };
const pool = {
    async execute(sql, p = []) {
        const q = sql.replace(/\s+/g, ' ').trim();
        db.sql.push(q);
        if (q.startsWith('CREATE TABLE')) return [[]];
        if (q.startsWith('SELECT COLUMN_NAME FROM information_schema.COLUMNS')) {
            const have = db.columns ? db.columns[p[0]] || [] : ['expansions', 'fates'];
            return [have.map(c => ({ COLUMN_NAME: c }))];
        }
        if (q.startsWith('ALTER TABLE')) { if (db.alterFail) throw db.alterFail; return [{}]; }
        if (q.startsWith('SELECT * FROM hunt_user_settings WHERE user_id')) return [db.users.has(p[0]) ? [{ ...db.users.get(p[0]) }] : []];
        if (q.startsWith('SELECT * FROM hunt_guild_settings WHERE guild_id')) return [db.guilds.has(p[0]) ? [{ ...db.guilds.get(p[0]) }] : []];
        if (q.startsWith('SELECT * FROM hunt_user_settings WHERE enabled = 1')) return [[...db.users.values()].filter(r => r.enabled === 1).map(r => ({ ...r }))];
        if (q.startsWith('SELECT * FROM hunt_guild_settings WHERE enabled = 1')) return [[...db.guilds.values()].filter(r => r.enabled === 1).map(r => ({ ...r }))];
        if (q.startsWith('INSERT INTO hunt_user_settings')) {
            const [user_id, regions, datacenters, worlds, kinds, expansions, fates, updated_at] = p;
            const old = db.users.get(user_id);
            const row = { user_id, enabled: 1, regions, datacenters, worlds, kinds, expansions, fates, updated_at };
            if (old && !q.includes('expansions = VALUES')) row.expansions = old.expansions; // not given: kept
            if (old && !q.includes('fates = VALUES')) row.fates = old.fates;
            db.users.set(user_id, row);
            return [{}];
        }
        if (q.startsWith('INSERT INTO hunt_guild_settings')) {
            const [guild_id, channel_id, role_id, regions, datacenters, worlds, kinds, expansions, fates, updated_by, updated_at] = p;
            const old = db.guilds.get(guild_id);
            const row = { guild_id, enabled: 1, channel_id, role_id, regions, datacenters, worlds, kinds, expansions, fates, updated_by, updated_at };
            if (old && !q.includes('expansions = VALUES')) row.expansions = old.expansions;
            if (old && !q.includes('fates = VALUES')) row.fates = old.fates;
            db.guilds.set(guild_id, row);
            return [{}];
        }
        if (q.startsWith('UPDATE hunt_user_settings SET enabled = 0')) { const r = db.users.get(p[1]); if (r) r.enabled = 0; return [{}]; }
        if (q.startsWith('UPDATE hunt_guild_settings SET enabled = 0')) { const r = db.guilds.get(p[2]); if (r) { r.enabled = 0; r.updated_by = p[0]; } return [{}]; }
        if (q.startsWith('SELECT * FROM hunt_sent WHERE report_id')) return [db.sent.filter(r => r.report_id === p[0]).map(r => ({ ...r }))];
        if (q.startsWith('INSERT INTO hunt_sent')) {
            const [report_id, target_type, target_id, channel_id, message_id, lng, role_id, report_json, created_at, updated_at] = p;
            db.sent.push({ id: db.nextId++, report_id, target_type, target_id, channel_id, message_id, lang: lng, role_id, report_json, created_at, updated_at });
            return [{}];
        }
        if (q.startsWith('UPDATE hunt_sent SET report_json')) { const r = db.sent.find(x => x.id === p[2]); if (r) { r.report_json = p[0]; r.updated_at = p[1]; } return [{}]; }
        if (q.startsWith('DELETE FROM hunt_sent WHERE report_id')) { db.sent = db.sent.filter(r => r.report_id !== p[0]); return [{}]; }
        if (q.startsWith('DELETE FROM hunt_sent WHERE updated_at <')) { db.sent = db.sent.filter(r => r.updated_at >= p[0]); return [{}]; }
        throw new Error('unexpected SQL: ' + q);
    }
};

// ---------- fake Discord client ----------
const discord = { messages: new Map(), nextMsg: 1, blocked: new Set(), closed: new Set(), dmFails: [], dmOk: [] };
function makeChannel(id, extra = {}) {
    return {
        id, guild: extra.guild || null,
        async send(payload) {
            const m = { id: 'm' + discord.nextMsg++, channelId: id, content: payload.content, embeds: payload.embeds, allowedMentions: payload.allowedMentions, edits: [] };
            discord.messages.set(m.id, m);
            return m;
        },
        messages: {
            async edit(messageId, payload) {
                const m = discord.messages.get(messageId);
                if (!m) { const e = new Error('Unknown Message'); e.code = 10008; throw e; }
                m.content = payload.content;
                m.embeds = payload.embeds;
                m.edits.push(payload);
                return m;
            }
        }
    };
}
const channels = new Map();
const client = {
    users: {
        async fetch(id) {
            return {
                id,
                async send(payload) {
                    if (discord.closed.has(id)) { const e = new Error('Cannot send messages to this user'); e.code = 50007; throw e; }
                    if (!channels.has('dm-' + id)) channels.set('dm-' + id, makeChannel('dm-' + id));
                    return channels.get('dm-' + id).send(payload);
                }
            };
        }
    },
    channels: { async fetch(id) { if (!channels.has(id)) { const e = new Error('Unknown Channel'); e.code = 10003; throw e; } return channels.get(id); } }
};
const dmStatus = {
    isBlocked: id => discord.blocked.has(id),
    markFailed: async (id, reason) => { discord.dmFails.push([id, reason]); },
    markOk: async id => { discord.dmOk.push(id); }
};

const { t } = require('../utils/i18n');
const hunt = require('../utils/hunt');
const clock = { now: 1_800_000_000_000 };
hunt._setDeps({ pool, dmStatus, client, now: () => clock.now });
const cmd = require('../commands/hunt');

function resetAll() {
    db.users.clear(); db.guilds.clear(); db.sent = []; db.sql = []; db.columns = null; db.alterFail = null;
    discord.messages.clear(); discord.blocked.clear(); discord.closed.clear(); discord.dmFails = []; discord.dmOk = [];
    channels.clear();
    channels.set('c-hunt', makeChannel('c-hunt', { guild: { id: 'g1' } }));
    hunt._reset();
    cmd._sessions.clear();
    lang.v = 'en'; lang.user = {}; lang.guild = 'en';
}

// ---------- interaction helpers ----------
function perms(list) { return { has: p => list.includes(p) }; }
function slash({ user = 'u1', manage = false, channelId = 'c-here', botCan = true } = {}) {
    const out = [];
    const guildChannels = new Map([
        ['c-here', { id: 'c-here', permissionsFor: () => perms(botCan ? [PERM.ViewChannel, PERM.SendMessages] : []) }],
        ['c-other', { id: 'c-other', permissionsFor: () => perms(botCan ? [PERM.ViewChannel, PERM.SendMessages] : []) }]
    ]);
    return {
        out, user: { id: user, tag: user }, guildId: 'g1', channelId, locale: 'en-US',
        memberPermissions: perms(manage ? [PERM.ManageGuild] : []),
        guild: { id: 'g1', channels: { cache: guildChannels, fetch: async id => guildChannels.get(id) || null }, members: { me: { id: 'bot' } } },
        reply: async x => { out.push(x); }
    };
}
// Finds the component of the last screen whose custom id starts with hunt_<action>
function idOf(screen, action) {
    for (const row of screen.components) for (const c of row.items) {
        const cid = c.set.setCustomId;
        if (cid && cid.split(':')[0] === 'hunt_' + action) return cid;
    }
    return null;
}
function component(screen, action) {
    for (const row of screen.components) for (const c of row.items) if (c.set.setCustomId && c.set.setCustomId.split(':')[0] === 'hunt_' + action) return c;
    return null;
}
async function click(base, screen, action, values) {
    const cid = idOf(screen, action);
    assert.ok(cid, 'the screen has hunt_' + action);
    const out = [];
    const i = { ...base, customId: cid, values: values || [], update: async x => { out.push(x); } };
    await cmd.handleInteraction(i);
    assert.equal(out.length, 1, 'one update for ' + action);
    return out[0];
}
async function open(opts) {
    const i = slash(opts);
    await cmd.execute(i);
    assert.equal(i.out.length, 1);
    assert.deepEqual(i.out[0].flags, [64], 'the window is only visible to the user');
    return { i, screen: i.out[0] };
}

// ---------- command shape ----------
test('/hunt is one word with no options (no sub-commands), in all 4 languages', () => {
    assert.equal(cmd.data.set.setName, 'hunt');
    assert.deepEqual(cmd.data.items, []);
    assert.equal(cmd.data.set.setDescription, t('en', 'hunt.cmd.description'));
    assert.deepEqual(Object.keys(cmd.data.set.setDescriptionLocalizations).sort(), ['de', 'fr', 'ja']);
});

// ---------- permissions ----------
test('server part: only Manage Server or Administrator; others get a polite no and can still pick Just me', async () => {
    resetAll();
    const { i, screen } = await open({ manage: false });
    assert.match(screen.content, /Where should hunt pings go\?/);
    for (const action of ['server', 'both']) {
        const s = await click(i, screen, action);
        assert.ok(s.content.startsWith(t('en', 'hunt.noPerm')));
        assert.ok(idOf(s, 'me'), 'still on the first screen');
    }
    const me = await click(i, screen, 'me');
    assert.ok(idOf(me, 'region'), 'Just me works');

    const admin = await open({ manage: false });
    admin.i.memberPermissions = perms([PERM.Administrator]);
    const s2 = await click(admin.i, admin.screen, 'server');
    assert.ok(idOf(s2, 'region'), 'Administrator may set the server part');
});

// ---------- setup flow ----------
test('Just me: regions, data centers and worlds (one data center at a time, other picks kept), kinds, save', async () => {
    resetAll();
    const { i, screen } = await open();
    let s = await click(i, screen, 'me');
    assert.ok(s.components.length <= 5, 'max 5 rows');
    assert.equal(idOf(s, 'world'), null, 'no world menu before a data center is picked');
    s = await click(i, s, 'next');
    assert.ok(s.content.startsWith(t('en', 'hunt.area.needOne')), 'needs at least one area');
    s = await click(i, s, 'region', ['JP']);
    s = await click(i, s, 'dc', ['Meteor']);
    s = await click(i, s, 'browse', ['Mana']);
    assert.equal(s.components.length, 5);
    for (const row of s.components) for (const c of row.items) if (c.items.length) assert.ok(c.items.length <= 25, 'max 25 options');
    assert.deepEqual(component(s, 'world').items.map(o => o.value), ['Anima', 'Asura', 'Chocobo', 'Hades', 'Ixion', 'Masamune', 'Pandaemonium', 'Titan']);
    s = await click(i, s, 'world', ['Anima', 'Titan']);
    s = await click(i, s, 'browse', ['Gaia']);
    s = await click(i, s, 'world', ['Alexander']);
    s = await click(i, s, 'browse', ['Mana']);
    assert.deepEqual(component(s, 'world').items.filter(o => o.default).map(o => o.value), ['Anima', 'Titan'], 'earlier picks are shown');
    s = await click(i, s, 'world', ['Anima']);
    assert.match(s.content, /Worlds: Alexander, Anima/);
    s = await click(i, s, 'next');
    assert.equal(idOf(s, 'channel'), null, 'no channel / role for Just me');
    assert.equal(idOf(s, 'role'), null);
    assert.deepEqual(component(s, 'kinds').items.filter(o => o.default).map(o => o.value), ['S', 'FATE'], 'both kinds by default');
    s = await click(i, s, 'kinds', ['S']);
    s = await click(i, s, 'save');
    assert.deepEqual(s.components, []);
    assert.ok(s.content.includes(t('en', 'hunt.saved.me')));
    assert.ok(s.content.includes(t('en', 'hunt.notAvailable')), 'feed not running: says pings are not available, settings saved');
    const row = db.users.get('u1');
    assert.equal(row.enabled, 1);
    assert.deepEqual(JSON.parse(row.regions), ['JP']);
    assert.deepEqual(JSON.parse(row.datacenters), ['Meteor']);
    assert.deepEqual(JSON.parse(row.worlds).sort(), ['Alexander', 'Anima']);
    assert.deepEqual(JSON.parse(row.kinds), ['S']);
    assert.deepEqual(JSON.parse(row.expansions), ['all'], 'expansions: All by default');
    assert.deepEqual(JSON.parse(row.fates), [], 'boss FATEs off: [] like the website');
    assert.equal(db.guilds.size, 0, 'server settings untouched');
});

test('This server: channel where /hunt was used by default, another channel can be picked, optional role, saved apart from personal', async () => {
    resetAll();
    hunt.setFeedRunning(true);
    const { i, screen } = await open({ manage: true });
    let s = await click(i, screen, 'server');
    s = await click(i, s, 'dc', ['Mana']);
    s = await click(i, s, 'next');
    assert.equal(idOf(s, 'save'), null, 'server: screen 3 has Next, not Save');
    assert.equal(idOf(s, 'channel'), null);
    s = await click(i, s, 'post');
    assert.equal(component(s, 'channel').set.setDefaultChannels, 'c-here', 'default = channel where /hunt was used');
    assert.ok(component(s, 'role'), 'role menu');
    assert.ok(s.components.length <= 5);
    s = await click(i, s, 'channel', ['c-other']);
    s = await click(i, s, 'role', ['r-hunt']);
    s = await click(i, s, 'save');
    assert.ok(s.content.includes(t('en', 'hunt.saved.server', { channelId: 'c-other' })));
    assert.ok(!s.content.includes(t('en', 'hunt.notAvailable')));
    const g = db.guilds.get('g1');
    assert.equal(g.channel_id, 'c-other');
    assert.equal(g.role_id, 'r-hunt');
    assert.equal(g.updated_by, 'u1');
    assert.deepEqual(JSON.parse(g.datacenters), ['Mana']);
    assert.equal(db.users.size, 0, 'personal settings untouched');
});

test('the @everyone role is not used as ping role; bot without access to the channel -> message, nothing saved', async () => {
    resetAll();
    const { i, screen } = await open({ manage: true, botCan: false });
    let s = await click(i, screen, 'server');
    s = await click(i, s, 'region', ['JP']);
    s = await click(i, s, 'next');
    s = await click(i, s, 'post');
    s = await click(i, s, 'role', ['g1']);
    assert.match(s.content, /Role to ping: none/);
    s = await click(i, s, 'save');
    assert.ok(s.content.startsWith(t('en', 'hunt.what.channelPerms', { channelId: 'c-here' })));
    assert.equal(db.guilds.size, 0);
});

test('Both saves the same choices to personal and server; /hunt again shows them; Turn off keeps the choices', async () => {
    resetAll();
    let { i, screen } = await open({ manage: true });
    let s = await click(i, screen, 'both');
    s = await click(i, s, 'region', ['JP']);
    s = await click(i, s, 'next');
    s = await click(i, s, 'post');
    s = await click(i, s, 'save');
    assert.ok(s.content.includes(t('en', 'hunt.saved.me')) && s.content.includes(t('en', 'hunt.saved.server', { channelId: 'c-here' })));
    assert.deepEqual(JSON.parse(db.users.get('u1').regions), ['JP']);
    assert.deepEqual(JSON.parse(db.guilds.get('g1').regions), ['JP']);

    ({ i, screen } = await open({ manage: true }));
    assert.match(screen.content, /\*\*Just me:\*\* S ranks \+ Boss FATEs · Japan \(JP\)/);
    assert.match(screen.content, /\*\*This server:\*\* S ranks \+ Boss FATEs · Japan \(JP\) · <#c-here>/);
    s = await click(i, screen, 'me');
    assert.deepEqual(component(s, 'region').items.filter(o => o.default).map(o => o.value), ['JP'], 'edit starts from the saved choices');
    s = await click(i, s, 'start');
    s = await click(i, s, 'off');
    s = await click(i, s, 'offme');
    assert.equal(s.content, t('en', 'hunt.offDone.me'));
    assert.equal(db.users.get('u1').enabled, 0);
    assert.equal(db.users.get('u1').regions, '["JP"]', 'choices kept');
    assert.equal(db.guilds.get('g1').enabled, 1, 'server still on');

    // a member without Manage Server cannot turn the server part off
    ({ i, screen } = await open({ manage: false, user: 'u2' }));
    s = await click(i, screen, 'off');
    s = await click(i, s, 'offserver');
    assert.ok(s.content.startsWith(t('en', 'hunt.noPerm')));
    assert.equal(db.guilds.get('g1').enabled, 1);
});

test('an old or expired window says so; Cancel changes nothing', async () => {
    resetAll();
    const first = await open();
    const second = await open(); // a new /hunt replaces the old window
    const s = await click(first.i, first.screen, 'me');
    assert.equal(s.content, t('en', 'hunt.expired'));
    const c = await click(second.i, second.screen, 'cancel');
    assert.equal(c.content, t('en', 'hunt.cancelled'));
    assert.equal(db.users.size, 0);
    const third = await open();
    cmd._sessions.get('u1').time -= 16 * 60 * 1000;
    assert.equal((await click(third.i, third.screen, 'me')).content, t('en', 'hunt.expired'));
});

test('the window is translated (fr / de / ja)', async () => {
    for (const l of ['fr', 'de', 'ja']) {
        resetAll();
        lang.v = l;
        const { screen } = await open();
        assert.ok(screen.content.includes(t(l, 'hunt.where.question')));
        assert.notEqual(t(l, 'hunt.where.question'), t('en', 'hunt.where.question'));
        assert.ok(!/\{\w+\}/.test(screen.content));
    }
});

// ---------- matching ----------
const S = (o) => ({ enabled: true, regions: [], datacenters: [], worlds: [], kinds: ['S', 'FATE'], ...o });
const spawn = (o = {}) => ({ status: 'spawn', id: 'leucrotta|anima|0', kind: 'S', mobName: 'Leucrotta', worldName: 'Anima', dataCenter: 'Mana', region: 'Japan', zoneName: 'Azys Lla', instance: null, x: 12.34, y: 4.5, time: new Date(clock.now - 60000), ...o });

test('matching: world, data center, region, kind (S covers SS), off', () => {
    assert.ok(hunt.matches(S({ worlds: ['Anima'] }), spawn()));
    assert.ok(hunt.matches(S({ datacenters: ['Mana'] }), spawn()));
    assert.ok(hunt.matches(S({ regions: ['JP'] }), spawn()));
    assert.ok(!hunt.matches(S({ regions: ['NA'] }), spawn()));
    assert.ok(!hunt.matches(S({ worlds: ['Titan'], datacenters: ['Gaia'] }), spawn()));
    assert.ok(hunt.matches(S({ worlds: ['anima'] }), spawn()), 'case does not matter');
    assert.ok(hunt.matches(S({ regions: ['JP'] }), spawn({ worldName: 'Bahamut', dataCenter: 'Gaia', region: 'Japan' })));
    assert.ok(hunt.matches(S({ datacenters: ['Gaia'] }), spawn({ worldName: 'Bahamut', dataCenter: undefined, region: undefined })), 'region / DC from datacenter.json');
    assert.ok(hunt.matches(S({ kinds: ['S'], worlds: ['Anima'] }), spawn({ kind: 'SS' })), 'S ranks setting covers SS');
    assert.ok(!hunt.matches(S({ kinds: ['S'], worlds: ['Anima'] }), spawn({ kind: 'FATE' })));
    assert.ok(hunt.matches(S({ kinds: ['FATE'], worlds: ['Anima'] }), spawn({ kind: 'FATE' })));
    assert.ok(!hunt.matches(S({ kinds: ['FATE'], worlds: ['Anima'] }), spawn({ kind: 'S' })));
    assert.ok(!hunt.matches(S({ kinds: ['S', 'FATE'], worlds: ['Anima'] }), spawn({ kind: 'A' })), 'other kinds never');
    assert.ok(!hunt.matches(S({ enabled: false, worlds: ['Anima'] }), spawn()));
});

test('ping embed: title, colour, [DC] world, place, spawned; names from the feed are cleaned', () => {
    const e = hunt.buildEmbed(spawn({ instance: 2 }), 'en');
    assert.equal(e.title, '🦖 S rank: Leucrotta');
    assert.equal(e.color, 0xe74c3c);
    assert.match(e.description, /^🌍 \[Mana\] Anima\n📍 Azys Lla · instance 2 · X 12\.3 Y 4\.5\n🕒 Spawned <t:\d+:R>$/);
    const f = hunt.buildEmbed(spawn({ kind: 'FATE', mobName: 'Archaeotania', x: null, y: null }), 'en');
    assert.equal(f.title, '🦖 Boss FATE: Archaeotania');
    assert.equal(f.color, 0x9b59b6);
    assert.match(f.description, /\n📍 Azys Lla\n/, 'unknown instance / coordinates left out');
    assert.equal(hunt.buildEmbed(spawn({ kind: 'SS' }), 'en').title, '🦖 SS rank: Leucrotta');
    assert.match(hunt.buildEmbed(spawn({ dataCenter: undefined, worldName: 'Nowhere', zoneName: null, x: null }), 'en').description, /^🌍 Nowhere\n📍 \?\n/);
    const bad = hunt.buildEmbed(spawn({ mobName: '**@everyone** <@&123>\nhi [x](http://y)~~' }), 'en');
    assert.ok(!bad.title.includes('@everyone') && !bad.title.includes('<@&') && !bad.title.includes('](http') && !bad.title.includes('~') && !bad.title.includes('\n'));
    assert.match(hunt.buildEmbed(spawn(), 'ja').title, /Sモブ/);
    for (const l of ['fr', 'de', 'ja']) assert.ok(!/\{\w+\}/.test(JSON.stringify(hunt.buildEmbed(spawn({ instance: 1 }), l, { status: 'killed', deathTime: new Date() }))));

    const k = hunt.buildEmbed(spawn({ instance: 2 }), 'en', { status: 'killed', deathTime: new Date(clock.now) });
    assert.equal(k.title, '🦖 S rank: Leucrotta ✅ Killed');
    assert.equal(k.color, 0x95a5a6);
    const kl = k.description.split('\n');
    assert.equal(kl.length, 4);
    for (const l of kl.slice(0, 3)) assert.match(l, /^~~.+~~$/, 'struck through');
    assert.equal(kl[3], '✅ Killed <t:' + Math.floor(clock.now / 1000) + ':R>');
    const x = hunt.buildEmbed(spawn(), 'en', { status: 'false' });
    assert.equal(x.title, '🦖 S rank: Leucrotta ❌ False report');
    assert.equal(x.color, 0x95a5a6);
    assert.equal(x.description.split('\n')[3], '❌ False report');
    assert.match(x.description.split('\n')[0], /^~~🌍/);
});

// ---------- dispatcher ----------
function saveSettings() {
    db.users.set('dm1', { user_id: 'dm1', enabled: 1, regions: '[]', datacenters: '["Mana"]', worlds: '[]', kinds: '["S"]' });
    db.users.set('dm2', { user_id: 'dm2', enabled: 1, regions: '["NA"]', datacenters: '[]', worlds: '[]', kinds: '["S","FATE"]' });
    db.users.set('dm3', { user_id: 'dm3', enabled: 0, regions: '["JP"]', datacenters: '[]', worlds: '[]', kinds: '["S","FATE"]' });
    db.guilds.set('g1', { guild_id: 'g1', enabled: 1, channel_id: 'c-hunt', role_id: 'r1', regions: '[]', datacenters: '[]', worlds: '["Anima"]', kinds: '["S","FATE"]' });
}
const msgs = () => [...discord.messages.values()];

test('spawn: DM to matching users and post in matching server channels (role ping), never twice', async () => {
    resetAll(); saveSettings();
    lang.user.dm1 = 'de';
    await hunt.onReport(spawn());
    const m = msgs();
    assert.equal(m.length, 2);
    const dm = m.find(x => x.channelId === 'dm-dm1');
    const ch = m.find(x => x.channelId === 'c-hunt');
    assert.match(dm.embeds[0].title, /S-Rang/, 'DM in the user language');
    assert.equal(dm.content, undefined, 'DM: embed only');
    assert.deepEqual(dm.allowedMentions, { parse: [] });
    assert.equal(ch.content, '<@&r1>', 'role mention outside the embed');
    assert.equal(ch.embeds[0].title, '🦖 S rank: Leucrotta');
    assert.deepEqual(ch.allowedMentions, { parse: [], roles: ['r1'] });
    assert.equal(db.sent.length, 2);
    assert.deepEqual(discord.dmOk, ['dm1']);

    await hunt.onReport(spawn()); // same id again
    assert.equal(msgs().length, 2, 'dedupe');
    await hunt.onReport(spawn({ id: 'other|anima|0', kind: 'FATE' })); // dm1 has S only
    assert.equal(msgs().length, 3);
});

test('location / death / false report edit every sent message; then the report is forgotten', async () => {
    resetAll(); saveSettings();
    await hunt.onReport(spawn());
    await hunt.onReport({ status: 'location', id: 'leucrotta|anima|0', x: 20.06, y: 30 });
    for (const m of msgs()) { assert.match(m.embeds[0].description, /X 20\.1 Y 30\.0/); assert.deepEqual(m.edits.at(-1).allowedMentions, { parse: [] }, 'edits never ping again'); }
    assert.equal(msgs().find(x => x.channelId === 'c-hunt').content, '<@&r1>', 'role text kept');
    assert.equal(msgs().find(x => x.channelId === 'dm-dm1').content, '');

    const killedAt = new Date(clock.now);
    await hunt.onReport({ status: 'death', id: 'leucrotta|anima|0', time: killedAt });
    for (const m of msgs()) assert.ok(m.embeds[0].description.endsWith('✅ Killed <t:' + Math.floor(killedAt.getTime() / 1000) + ':R>'));
    assert.equal(db.sent.length, 0, 'rows deleted');
    assert.equal(hunt._active.size, 0, 'forgotten');

    await hunt.onReport(spawn({ id: 'f|anima|0' }));
    const before = msgs().length;
    await hunt.onReport({ status: 'false', id: 'f|anima|0' });
    const falseOnes = msgs().filter(m => m.embeds[0].description.endsWith(t('en', 'hunt.msg.falseReport')));
    assert.equal(falseOnes.length, 2);
    assert.equal(msgs().length, before);
    assert.equal(db.sent.length, 0);
});

test('after a restart (memory empty): spawn is not sent again and death still edits the messages', async () => {
    resetAll(); saveSettings();
    await hunt.onReport(spawn({ instance: 3 }));
    hunt._active.clear(); // restart
    await hunt.onReport(spawn({ instance: 3 }));
    assert.equal(msgs().length, 2, 'not sent twice');
    hunt._active.clear();
    await hunt.onReport({ status: 'location', id: 'leucrotta|anima|0', x: 1, y: 2 });
    hunt._active.clear();
    await hunt.onReport({ status: 'death', id: 'leucrotta|anima|0', time: new Date(clock.now) });
    for (const m of msgs()) { assert.match(m.embeds[0].description, / instance 3 · X 1\.0 Y 2\.0/); assert.match(m.embeds[0].title, /✅ Killed/); }
    assert.equal(msgs().find(x => x.channelId === 'c-hunt').content, '<@&r1>');
    assert.equal(db.sent.length, 0);
});

test('killed while pings were still being sent: those pings are brought up to date', async () => {
    resetAll(); saveSettings();
    const origFetch = client.users.fetch;
    let release;
    const gate = new Promise(r => { release = r; });
    client.users.fetch = async id => { await gate; return origFetch(id); };
    const p = hunt.onReport(spawn());
    await new Promise(r => setImmediate(r));
    await hunt.onReport({ status: 'death', id: 'leucrotta|anima|0', time: new Date(clock.now) });
    release();
    await p;
    client.users.fetch = origFetch;
    for (const m of msgs()) assert.match(m.embeds[0].title, /✅ Killed/);
    assert.equal(db.sent.length, 0);
});

test('reports with no news for 6 hours are forgotten (memory and table)', async () => {
    resetAll(); saveSettings();
    await hunt.onReport(spawn());
    clock.now += hunt.FORGET_MS - 1000;
    await hunt.cleanup();
    assert.equal(db.sent.length, 2);
    clock.now += 2000;
    await hunt.cleanup();
    assert.equal(db.sent.length, 0);
    assert.equal(hunt._active.size, 0);
    await hunt.onReport(spawn({ time: new Date(clock.now) }));
    assert.equal(msgs().length, 4, 'a later spawn with the same id is sent again');
});

test('DMs: paused users are skipped, closed DMs are recorded; deleted messages / channels do not break edits', async () => {
    resetAll(); saveSettings();
    db.users.set('dm4', { user_id: 'dm4', enabled: 1, regions: '["JP"]', datacenters: '[]', worlds: '[]', kinds: '["S"]' });
    db.users.set('dm5', { user_id: 'dm5', enabled: 1, regions: '["JP"]', datacenters: '[]', worlds: '[]', kinds: '["S"]' });
    discord.blocked.add('dm4');
    discord.closed.add('dm5');
    db.guilds.set('g2', { guild_id: 'g2', enabled: 1, channel_id: 'c-gone', role_id: null, regions: '["JP"]', datacenters: '[]', worlds: '[]', kinds: '["S"]' });
    await hunt.onReport(spawn());
    assert.ok(!msgs().some(m => m.channelId === 'dm-dm4'));
    assert.deepEqual(discord.dmFails, [['dm5', 'dm_closed']]);
    assert.equal(msgs().length, 2);
    discord.messages.clear(); // messages deleted by users
    await hunt.onReport({ status: 'death', id: 'leucrotta|anima|0', time: new Date(clock.now) });
    assert.equal(db.sent.length, 0);
});

test('bad reports are ignored', async () => {
    resetAll(); saveSettings();
    await hunt.onReport(null);
    await hunt.onReport({ status: 'spawn' });
    await hunt.onReport(spawn({ kind: 'A' }));
    await hunt.onReport({ status: 'location', id: 'nope', x: 'a', y: 1 });
    await hunt.onReport({ status: 'death', id: 'nope' });
    assert.equal(msgs().length, 0);
});

// ---------- v2: expansion / boss FATE filters, tables, duplicate reports ----------
test('filters: reading NULL / bad JSON / "all" = All, [] = nothing, unknown values dropped', () => {
    assert.deepEqual(hunt.parseFilter(null, hunt.EXPANSIONS), ['all']);
    assert.deepEqual(hunt.parseFilter(undefined, hunt.EXPANSIONS), ['all']);
    assert.deepEqual(hunt.parseFilter('not json', hunt.EXPANSIONS), ['all']);
    assert.deepEqual(hunt.parseFilter('{"a":1}', hunt.EXPANSIONS), ['all']);
    assert.deepEqual(hunt.parseFilter('["3.0","all"]', hunt.EXPANSIONS), ['all']);
    assert.deepEqual(hunt.parseFilter('[]', hunt.EXPANSIONS), []);
    assert.deepEqual(hunt.parseFilter('["5.0","9.9","3.0","8.0"]', hunt.EXPANSIONS), ['3.0', '5.0', '8.0']);
    assert.deepEqual(hunt.parseFilter('["chi","nope"]', hunt.FATE_KEYS), ['chi']);
    assert.equal(hunt.BOSS_FATES.length, 12);
    assert.deepEqual(hunt.expansionChoices(Date.parse('2027-02-18T14:59:59Z')), ['2.0', '3.0', '4.0', '5.0', '6.0', '7.0']);
    assert.deepEqual(hunt.expansionChoices(Date.parse('2027-02-18T15:00:00Z')).at(-1), '8.0');
});

test('matching: S ranks by expansion, boss FATEs by boss; only for that kind', () => {
    const w = { worlds: ['Anima'] };
    assert.ok(hunt.matches(S({ ...w, expansions: ['all'] }), spawn({ expansion: '3.0' })));
    assert.ok(hunt.matches(S({ ...w, expansions: ['3.0', '5.0'] }), spawn({ expansion: '3.0' })));
    assert.ok(hunt.matches(S({ ...w, expansions: ['3.0'] }), spawn({ kind: 'SS', expansion: '3.0' })), 'SS too');
    assert.ok(!hunt.matches(S({ ...w, expansions: ['5.0'] }), spawn({ expansion: '3.0' })));
    assert.ok(!hunt.matches(S({ ...w, expansions: [] }), spawn({ expansion: '3.0' })), '[] = nothing');
    assert.ok(!hunt.matches(S({ ...w, expansions: ['3.0'] }), spawn({ expansion: null })), 'unknown expansion: only All');
    assert.ok(hunt.matches(S({ ...w, expansions: ['all'] }), spawn({ expansion: null })));
    const fate = o => spawn({ kind: 'FATE', mobName: 'Chi', mobKey: 'chi', expansion: '6.0', ...o });
    assert.ok(hunt.matches(S({ ...w, fates: ['all'] }), fate()));
    assert.ok(hunt.matches(S({ ...w, fates: ['chi', 'odin'] }), fate()));
    assert.ok(!hunt.matches(S({ ...w, fates: ['odin'] }), fate()));
    assert.ok(!hunt.matches(S({ ...w, fates: [] }), fate()));
    assert.ok(hunt.matches(S({ ...w, expansions: ['2.0'], fates: ['chi'] }), fate()), 'the expansion filter is only for S ranks');
    assert.ok(hunt.matches(S({ ...w, expansions: ['3.0'], fates: [] }), spawn({ expansion: '3.0' })), 'the FATE filter is only for boss FATEs');
});

test('screen 3: expansion and boss FATE menus (All by default, All wins, 8.0 from its date), limits, saved', async () => {
    resetAll();
    const { i, screen } = await open({ manage: true });
    let s = await click(i, screen, 'me');
    s = await click(i, s, 'region', ['JP']);
    s = await click(i, s, 'next');
    const exp = component(s, 'exp'), fates = component(s, 'fates');
    assert.deepEqual(exp.items.map(o => o.value), ['all', '2.0', '3.0', '4.0', '5.0', '6.0', '7.0'], '8.0 not listed before 2027-02-19 JST');
    assert.deepEqual(exp.items.filter(o => o.default).map(o => o.value), ['all']);
    assert.equal(exp.set.setMinValues, 1);
    assert.equal(fates.items.length, 13);
    assert.deepEqual(fates.items.filter(o => o.default).map(o => o.value), ['all']);
    assert.equal(fates.items.find(o => o.value === 'mica_the_magical_mu').label, 'Mica the Magical Mu');
    assert.equal(fates.items.find(o => o.value === 'chi').description, '6.0');
    assert.ok(s.components.length <= 5);
    for (const row of s.components) for (const c of row.items) {
        if (c.items.length) assert.ok(c.items.length <= 25);
        if (c.set.setCustomId) assert.ok(c.set.setCustomId.length <= 100);
    }
    s = await click(i, s, 'exp', ['all', '3.0']);
    assert.deepEqual(component(s, 'exp').items.filter(o => o.default).map(o => o.value), ['all'], 'All picked with others = All');
    s = await click(i, s, 'exp', ['5.0', '3.0']);
    assert.deepEqual(component(s, 'exp').items.filter(o => o.default).map(o => o.value), ['3.0', '5.0']);
    s = await click(i, s, 'fates', ['chi', 'odin']);
    assert.match(s.content, /S ranks \(3\.0, 5\.0\) \+ Boss FATEs \(Odin, Chi\)/);
    s = await click(i, s, 'kinds', ['FATE']);
    assert.equal(component(s, 'exp'), null, 'no expansion menu while S ranks are off');
    s = await click(i, s, 'kinds', ['S', 'FATE']);
    assert.deepEqual(component(s, 'exp').items.filter(o => o.default).map(o => o.value), ['3.0', '5.0'], 'picks kept');
    s = await click(i, s, 'fates', []);
    s = await click(i, s, 'save');
    assert.ok(s.content.startsWith(t('en', 'hunt.what.needFate')), 'nothing picked: same style as pick at least one');
    assert.equal(db.users.size, 0);
    s = await click(i, s, 'fates', ['ttokrrone']);
    s = await click(i, s, 'save');
    assert.ok(s.content.includes(t('en', 'hunt.saved.me')));
    assert.deepEqual(JSON.parse(db.users.get('u1').expansions), ['3.0', '5.0']);
    assert.deepEqual(JSON.parse(db.users.get('u1').fates), ['ttokrrone']);

    // /hunt again: the summary shows the picks; 8.0 is listed from its date on
    clock.now = Date.parse('2027-02-18T15:00:00Z');
    const again = await open({ manage: true });
    assert.match(again.screen.content, /\*\*Just me:\*\* S ranks \(3\.0, 5\.0\) \+ Boss FATEs \(Ttokrrone\)/);
    s = await click(again.i, again.screen, 'me');
    s = await click(again.i, s, 'next');
    assert.equal(component(s, 'exp').items.at(-1).value, '8.0');
    s = await click(again.i, s, 'exp', ['8.0']);
    s = await click(again.i, s, 'save');
    assert.deepEqual(JSON.parse(db.users.get('u1').expansions), ['8.0']);
    clock.now = 1_800_000_000_000;
});

test('server flow: screen 3 checks the picks before screen 4 (where to post)', async () => {
    resetAll();
    const { i, screen } = await open({ manage: true });
    let s = await click(i, screen, 'server');
    s = await click(i, s, 'region', ['JP']);
    s = await click(i, s, 'next');
    s = await click(i, s, 'exp', []);
    s = await click(i, s, 'post');
    assert.ok(s.content.startsWith(t('en', 'hunt.what.needExp')));
    assert.equal(idOf(s, 'channel'), null, 'still on screen 3');
    s = await click(i, s, 'exp', ['all']);
    s = await click(i, s, 'post');
    assert.ok(s.content.includes(t('en', 'hunt.post.title')));
    assert.equal(s.components.length, 3);
    s = await click(i, s, 'what');
    assert.ok(idOf(s, 'kinds'), 'Back goes to screen 3');
    s = await click(i, s, 'post');
    s = await click(i, s, 'save');
    const g = db.guilds.get('g1');
    assert.deepEqual(JSON.parse(g.expansions), ['all']);
    assert.deepEqual(JSON.parse(g.fates), ['all']);
});

test('saving without filters (older caller) keeps the saved ones; a new row gets All', async () => {
    resetAll();
    await hunt.saveUser('u9', { regions: ['JP'], kinds: ['S'] });
    assert.equal(db.users.get('u9').expansions, '["all"]');
    await hunt.saveUser('u9', { regions: ['JP'], kinds: ['S'], expansions: ['4.0'], fates: [] });
    await hunt.saveUser('u9', { datacenters: ['Mana'], kinds: ['S'] });
    assert.equal(db.users.get('u9').expansions, '["4.0"]');
    assert.equal(db.users.get('u9').fates, '[]');
    assert.equal(db.users.get('u9').datacenters, '["Mana"]');
    const sql = db.sql.filter(q => q.startsWith('INSERT INTO hunt_user_settings'));
    assert.ok(sql[1].includes('expansions = VALUES(expansions)') && !sql[2].includes('expansions = VALUES'));
});

test('tables: the new columns are added only when missing; a column added meanwhile (1060) is fine', async () => {
    assert.match(hunt.USER_DDL, /kinds VARCHAR\(32\) NOT NULL DEFAULT '\["S","FATE"\]',\n {4}expansions TEXT NULL,\n {4}fates TEXT NULL,\n/);
    assert.match(hunt.GUILD_DDL, /kinds VARCHAR\(32\) NOT NULL DEFAULT '\["S","FATE"\]',\n {4}expansions TEXT NULL,\n {4}fates TEXT NULL,\n/);
    assert.deepEqual(hunt.COLUMN_ADDS.map(c => c.sql), [
        'ALTER TABLE hunt_user_settings ADD COLUMN expansions TEXT NULL',
        'ALTER TABLE hunt_user_settings ADD COLUMN fates TEXT NULL',
        'ALTER TABLE hunt_guild_settings ADD COLUMN expansions TEXT NULL',
        'ALTER TABLE hunt_guild_settings ADD COLUMN fates TEXT NULL'
    ]);
    resetAll();
    await hunt.getUser('x');
    assert.equal(db.sql.filter(q => q.startsWith('ALTER')).length, 0, 'columns there: no ALTER');
    assert.ok(db.sql.some(q => q.includes('TABLE_SCHEMA = DATABASE()')));

    resetAll();
    db.columns = { hunt_user_settings: ['expansions'], hunt_guild_settings: [] };
    await hunt.getUser('x');
    assert.deepEqual(db.sql.filter(q => q.startsWith('ALTER')), [
        'ALTER TABLE hunt_user_settings ADD COLUMN fates TEXT NULL',
        'ALTER TABLE hunt_guild_settings ADD COLUMN expansions TEXT NULL',
        'ALTER TABLE hunt_guild_settings ADD COLUMN fates TEXT NULL'
    ]);

    resetAll();
    db.columns = { hunt_user_settings: [], hunt_guild_settings: [] };
    db.alterFail = Object.assign(new Error('Duplicate column name'), { errno: 1060, code: 'ER_DUP_FIELDNAME' });
    assert.equal(await hunt.getUser('x'), null, 'no error');

    resetAll();
    db.columns = { hunt_user_settings: [], hunt_guild_settings: [] };
    db.alterFail = Object.assign(new Error('other'), { errno: 1142 });
    await assert.rejects(hunt.getUser('x'), /other/, 'other errors are not hidden');
});

test('spawn filters: only users / servers whose expansions or bosses match get the ping', async () => {
    resetAll();
    db.users.set('a', { user_id: 'a', enabled: 1, regions: '["JP"]', datacenters: '[]', worlds: '[]', kinds: '["S","FATE"]', expansions: '["3.0"]', fates: '["odin"]' });
    db.users.set('b', { user_id: 'b', enabled: 1, regions: '["JP"]', datacenters: '[]', worlds: '[]', kinds: '["S","FATE"]', expansions: '["7.0"]', fates: '["chi"]' });
    db.users.set('c', { user_id: 'c', enabled: 1, regions: '["JP"]', datacenters: '[]', worlds: '[]', kinds: '["S","FATE"]' }); // before v2: NULL = All
    await hunt.onReport(spawn({ mobKey: 'leucrotta', expansion: '3.0' }));
    assert.deepEqual(msgs().map(m => m.channelId).sort(), ['dm-a', 'dm-c']);
    await hunt.onReport(spawn({ id: 'chi|anima|0', kind: 'FATE', mobName: 'Chi', mobKey: 'chi', expansion: '6.0' }));
    assert.deepEqual(msgs().slice(2).map(m => m.channelId).sort(), ['dm-b', 'dm-c']);
});

test('several feed accounts: the same location, death or false report twice edits once; a late copy of the spawn is ignored', async () => {
    resetAll(); saveSettings();
    await hunt.onReport(spawn());
    await hunt.onReport(spawn());
    assert.equal(msgs().length, 2);
    await hunt.onReport({ status: 'location', id: 'leucrotta|anima|0', x: 20, y: 30 });
    await hunt.onReport({ status: 'location', id: 'leucrotta|anima|0', x: 20.04, y: 30 });
    for (const m of msgs()) assert.equal(m.edits.length, 1, 'same place again: no second edit');
    const killedAt = new Date(clock.now);
    await Promise.all([
        hunt.onReport({ status: 'death', id: 'leucrotta|anima|0', time: killedAt }),
        hunt.onReport({ status: 'death', id: 'leucrotta|anima|0', time: killedAt })
    ]);
    for (const m of msgs()) assert.equal(m.edits.length, 2, 'killed: edited once');
    await hunt.onReport({ status: 'false', id: 'leucrotta|anima|0' });
    for (const m of msgs()) { assert.equal(m.edits.length, 2); assert.match(m.embeds[0].title, /✅ Killed/); }
    await hunt.onReport({ status: 'location', id: 'leucrotta|anima|0', x: 1, y: 1 });
    for (const m of msgs()) assert.equal(m.edits.length, 2);

    await hunt.onReport(spawn()); // a late copy (spawned before it was killed)
    assert.equal(msgs().length, 2, 'not pinged again');
    clock.now += 60 * 60 * 1000;
    await hunt.onReport(spawn({ time: new Date(clock.now) })); // a real new spawn later
    assert.equal(msgs().length, 4);
});

test('pings sent before v2 (plain text) become the embed when edited', async () => {
    resetAll();
    channels.set('dm-old', makeChannel('dm-old'));
    const oldDm = await channels.get('dm-old').send({ content: '🦖 **S rank:** Leucrotta — Anima (Mana) · Azys Lla\n🕒 Spawned <t:1:R>' });
    const oldCh = await channels.get('c-hunt').send({ content: '<@&r1> 🦖 **S rank:** Leucrotta — Anima (Mana) · Azys Lla\n🕒 Spawned <t:1:R>' });
    const json = JSON.stringify({ ...spawn(), time: new Date(clock.now - 60000).toISOString() });
    db.sent.push({ id: db.nextId++, report_id: 'leucrotta|anima|0', target_type: 'user', target_id: 'old', channel_id: 'dm-old', message_id: oldDm.id, lang: 'en', role_id: null, report_json: json, created_at: 1, updated_at: clock.now });
    db.sent.push({ id: db.nextId++, report_id: 'leucrotta|anima|0', target_type: 'channel', target_id: 'g1', channel_id: 'c-hunt', message_id: oldCh.id, lang: 'en', role_id: 'r1', report_json: json, created_at: 1, updated_at: clock.now });
    await hunt.onReport({ status: 'death', id: 'leucrotta|anima|0', time: new Date(clock.now) });
    assert.equal(oldDm.content, '');
    assert.equal(oldDm.embeds[0].title, '🦖 S rank: Leucrotta ✅ Killed');
    assert.equal(oldCh.content, '<@&r1>');
    assert.equal(oldCh.embeds[0].color, 0x95a5a6);
    assert.deepEqual(oldCh.edits[0].allowedMentions, { parse: [] });
});

// ---------- the private feed ----------
test('feed: missing module -> not started; login missing -> not started; with login -> started (login never logged)', () => {
    const { loadPrivate } = require('../utils/privateHook');
    assert.equal(loadPrivate('huntFeed'), null, 'PINGWAY_NO_PRIVATE=1');
    const logs = [];
    const origLog = console.log;
    console.log = (...a) => logs.push(a.join(' '));
    const oldU = process.env.HUNT_USERNAME, oldP = process.env.HUNT_PASSWORD;
    try {
        resetAll();
        assert.equal(hunt.start(client, null), false);
        assert.equal(hunt.isAvailable(), false);
        let started = null;
        const feed = { start: ctx => { started = ctx; } };
        delete process.env.HUNT_USERNAME; delete process.env.HUNT_PASSWORD;
        assert.equal(hunt.start(client, feed), false);
        assert.equal(started, null);
        process.env.HUNT_USERNAME = 'secret-user-xyz'; process.env.HUNT_PASSWORD = 'secret-pass-xyz';
        assert.equal(hunt.start(client, feed), true);
        assert.equal(hunt.isAvailable(), true);
        assert.equal(started.onReport, hunt.onReport);
        assert.equal(typeof started.log, 'function');
        assert.ok(!logs.some(l => l.includes('secret-user-xyz') || l.includes('secret-pass-xyz')));
    } finally {
        console.log = origLog;
        if (oldU === undefined) delete process.env.HUNT_USERNAME; else process.env.HUNT_USERNAME = oldU;
        if (oldP === undefined) delete process.env.HUNT_PASSWORD; else process.env.HUNT_PASSWORD = oldP;
        hunt.setFeedRunning(false);
    }
});

// ---------- only Japan for now (North America, Europe and Oceania: coming later) ----------
test('open regions: only JP for now, one line in utils/hunt.js', () => {
    assert.deepEqual(hunt.OPEN_REGIONS, ['JP']);
    assert.match(fs.readFileSync(path.join(ROOT, 'utils', 'hunt.js'), 'utf8'), /const OPEN_REGIONS = \['JP'\];/);
    assert.ok(hunt.isOpenRegion('JP'));
    for (const c of ['NA', 'EU', 'OCE']) assert.ok(!hunt.isOpenRegion(c));
});

test('screen 2: closed regions, their data centers and worlds are not listed; the coming-later note is shown (4 languages)', async () => {
    const texts = {
        en: 'North America, Europe and Oceania: coming later.',
        fr: 'Amérique du Nord, Europe et Océanie : bientôt disponibles.',
        de: 'Nordamerika, Europa und Ozeanien: folgen später.',
        ja: '北米・ヨーロッパ・オセアニア：今後対応予定。'
    };
    for (const l of ['en', 'fr', 'de', 'ja']) {
        resetAll();
        lang.v = l;
        assert.equal(t(l, 'hunt.area.later'), texts[l]);
        const { i, screen } = await open();
        let s = await click(i, screen, 'me');
        const textLines = s.content.split('\n');
        assert.equal(textLines[textLines.length - 1], texts[l], 'note is the last line of the screen text');
        assert.deepEqual(component(s, 'region').items.map(o => o.value), ['JP']);
        assert.equal(component(s, 'region').set.setMaxValues, 1);
        assert.deepEqual(component(s, 'dc').items.map(o => o.value), ['Elemental', 'Gaia', 'Mana', 'Meteor']);
        assert.deepEqual(component(s, 'browse').items.map(o => o.value), ['Elemental', 'Gaia', 'Mana', 'Meteor']);
        // stale / forged values of closed regions are not taken
        s = await click(i, s, 'region', ['NA', 'JP', 'EU']);
        s = await click(i, s, 'dc', ['Aether', 'Mana', 'Chaos']);
        s = await click(i, s, 'browse', ['Light']);
        assert.equal(idOf(s, 'world'), null, 'no world menu for a closed data center');
        const sess = cmd._sessions.get('u1');
        assert.deepEqual(sess.regions, ['JP']);
        assert.deepEqual(sess.datacenters, ['Mana']);
    }
});

test('closed picks are dropped on save; needOne counts open picks only; summaries show open picks only', async () => {
    resetAll();
    // an old row (before only-Japan) with closed and open picks
    db.users.set('u1', { user_id: 'u1', enabled: 1, regions: '["NA","JP"]', datacenters: '["Aether","Chaos"]', worlds: '["Bismarck","Anima"]', kinds: '["S"]', expansions: '["all"]', fates: '[]' });
    let { i, screen } = await open();
    assert.match(screen.content, /\*\*Just me:\*\* S ranks · Japan \(JP\) · Anima$/m, 'summary: open picks only');
    let s = await click(i, screen, 'me');
    assert.match(s.content, /Regions: Japan \(JP\)\nData centers: —\nWorlds: Anima\n/);
    assert.deepEqual(component(s, 'region').items.filter(o => o.default).map(o => o.value), ['JP']);
    s = await click(i, s, 'next');
    s = await click(i, s, 'save');
    assert.match(s.content, /S ranks · Japan \(JP\) · Anima$/m, 'save summary: open picks only');
    const row = db.users.get('u1');
    assert.equal(row.regions, '["JP"]');
    assert.equal(row.datacenters, '[]');
    assert.equal(row.worlds, '["Anima"]');

    // only closed picks saved: shown as nothing, and Next asks for at least one
    resetAll();
    db.users.set('u1', { user_id: 'u1', enabled: 1, regions: '["EU"]', datacenters: '["Materia"]', worlds: '["Cactuar"]', kinds: '["S","FATE"]', expansions: '["all"]', fates: '["all"]' });
    ({ i, screen } = await open());
    assert.match(screen.content, /\*\*Just me:\*\* S ranks \+ Boss FATEs · —$/m);
    s = await click(i, screen, 'me');
    s = await click(i, s, 'next');
    assert.ok(s.content.startsWith(t('en', 'hunt.area.needOne')), 'closed picks do not count');
    assert.equal(db.users.get('u1').regions, '["EU"]', 'the row is not rewritten until a save');

    // direct saves (user and server) drop closed values too
    await hunt.saveUser('u5', { regions: ['NA', 'JP', 'OCE'], datacenters: ['Primal', 'Gaia'], worlds: ['Ragnarok', 'Behemoth', 'Ifrit'], kinds: ['S'] });
    assert.equal(db.users.get('u5').regions, '["JP"]');
    assert.equal(db.users.get('u5').datacenters, '["Gaia"]');
    assert.equal(db.users.get('u5').worlds, '["Ifrit"]');
    await hunt.saveGuild('g5', { regions: ['EU'], datacenters: ['Dynamis'], worlds: ['Ravana', 'Unicorn'], kinds: ['FATE'], channelId: 'c-hunt' }, 'u1');
    assert.equal(db.guilds.get('g5').regions, '[]');
    assert.equal(db.guilds.get('g5').datacenters, '[]');
    assert.equal(db.guilds.get('g5').worlds, '["Unicorn"]');
});

test('a report from a closed (or unknown) region never pings, whatever old settings say', async () => {
    const na = { worldName: 'Cactuar', dataCenter: 'Aether', region: 'North America' };
    assert.ok(!hunt.matches(S({ regions: ['NA'] }), spawn(na)));
    assert.ok(!hunt.matches(S({ datacenters: ['Aether'] }), spawn(na)));
    assert.ok(!hunt.matches(S({ worlds: ['Cactuar'] }), spawn(na)));
    assert.ok(!hunt.matches(S({ regions: ['OCE'] }), spawn({ worldName: 'Bismarck', dataCenter: undefined, region: undefined })), 'region from datacenter.json');
    assert.ok(!hunt.matches(S({ worlds: ['Nowhere'], datacenters: ['Mana'] }), spawn({ worldName: 'Nowhere', dataCenter: 'Mana', region: undefined })), 'unknown region = closed');
    assert.ok(!hunt.matches(S({ regions: ['JP'] }), spawn({ worldName: 'Anima', dataCenter: 'Mana', region: 'Europe' })), 'the feed says a closed region');

    resetAll();
    db.users.set('old', { user_id: 'old', enabled: 1, regions: '["NA","EU","OCE"]', datacenters: '["Aether"]', worlds: '["Cactuar","Bismarck"]', kinds: '["S","FATE"]' });
    db.guilds.set('g1', { guild_id: 'g1', enabled: 1, channel_id: 'c-hunt', role_id: null, regions: '["NA"]', datacenters: '[]', worlds: '["Cactuar"]', kinds: '["S","FATE"]' });
    await hunt.onReport(spawn({ id: 'leucrotta|cactuar|0', ...na }));
    await hunt.onReport(spawn({ id: 'leucrotta|bismarck|0', worldName: 'Bismarck', dataCenter: 'Materia', region: 'Oceania' }));
    assert.equal(discord.messages.size, 0);
    assert.equal(db.sent.length, 0);
});

test('the hunt source is never named in the public files', () => {
    const name = ['f', 'a', 'l', 'o', 'o', 'p'].join('');
    const bad = [];
    const walk = dir => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            if (['node_modules', '.git', 'private'].includes(e.name)) continue;
            const p = path.join(dir, e.name);
            if (e.isDirectory()) walk(p);
            else if (/\.(js|json|md|txt|html)$/.test(e.name) && fs.statSync(p).size < 5e6 && fs.readFileSync(p, 'utf8').toLowerCase().includes(name)) bad.push(path.relative(ROOT, p));
        }
    };
    walk(ROOT);
    assert.deepEqual(bad, []);
});
