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

const db = { users: new Map(), guilds: new Map(), sent: [], nextId: 1, sql: [] };
const pool = {
    async execute(sql, p = []) {
        const q = sql.replace(/\s+/g, ' ').trim();
        db.sql.push(q);
        if (q.startsWith('CREATE TABLE')) return [[]];
        if (q.startsWith('SELECT * FROM hunt_user_settings WHERE user_id')) return [db.users.has(p[0]) ? [{ ...db.users.get(p[0]) }] : []];
        if (q.startsWith('SELECT * FROM hunt_guild_settings WHERE guild_id')) return [db.guilds.has(p[0]) ? [{ ...db.guilds.get(p[0]) }] : []];
        if (q.startsWith('SELECT * FROM hunt_user_settings WHERE enabled = 1')) return [[...db.users.values()].filter(r => r.enabled === 1).map(r => ({ ...r }))];
        if (q.startsWith('SELECT * FROM hunt_guild_settings WHERE enabled = 1')) return [[...db.guilds.values()].filter(r => r.enabled === 1).map(r => ({ ...r }))];
        if (q.startsWith('INSERT INTO hunt_user_settings')) {
            const [user_id, regions, datacenters, worlds, kinds, updated_at] = p;
            db.users.set(user_id, { user_id, enabled: 1, regions, datacenters, worlds, kinds, updated_at });
            return [{}];
        }
        if (q.startsWith('INSERT INTO hunt_guild_settings')) {
            const [guild_id, channel_id, role_id, regions, datacenters, worlds, kinds, updated_by, updated_at] = p;
            db.guilds.set(guild_id, { guild_id, enabled: 1, channel_id, role_id, regions, datacenters, worlds, kinds, updated_by, updated_at });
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
            const m = { id: 'm' + discord.nextMsg++, channelId: id, content: payload.content, allowedMentions: payload.allowedMentions, edits: [] };
            discord.messages.set(m.id, m);
            return m;
        },
        messages: {
            async edit(messageId, payload) {
                const m = discord.messages.get(messageId);
                if (!m) { const e = new Error('Unknown Message'); e.code = 10008; throw e; }
                m.content = payload.content;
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
    db.users.clear(); db.guilds.clear(); db.sent = []; db.sql = [];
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
    s = await click(i, s, 'dc', ['Aether']);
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
    assert.deepEqual(JSON.parse(row.datacenters), ['Aether']);
    assert.deepEqual(JSON.parse(row.worlds).sort(), ['Alexander', 'Anima']);
    assert.deepEqual(JSON.parse(row.kinds), ['S']);
    assert.equal(db.guilds.size, 0, 'server settings untouched');
});

test('This server: channel where /hunt was used by default, another channel can be picked, optional role, saved apart from personal', async () => {
    resetAll();
    hunt.setFeedRunning(true);
    const { i, screen } = await open({ manage: true });
    let s = await click(i, screen, 'server');
    s = await click(i, s, 'dc', ['Mana']);
    s = await click(i, s, 'next');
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
    s = await click(i, s, 'region', ['NA']);
    s = await click(i, s, 'next');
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
    s = await click(i, s, 'region', ['EU']);
    s = await click(i, s, 'next');
    s = await click(i, s, 'save');
    assert.ok(s.content.includes(t('en', 'hunt.saved.me')) && s.content.includes(t('en', 'hunt.saved.server', { channelId: 'c-here' })));
    assert.deepEqual(JSON.parse(db.users.get('u1').regions), ['EU']);
    assert.deepEqual(JSON.parse(db.guilds.get('g1').regions), ['EU']);

    ({ i, screen } = await open({ manage: true }));
    assert.match(screen.content, /\*\*Just me:\*\* S ranks \+ Boss FATEs · Europe \(EU\)/);
    assert.match(screen.content, /\*\*This server:\*\* S ranks \+ Boss FATEs · Europe \(EU\) · <#c-here>/);
    s = await click(i, screen, 'me');
    assert.deepEqual(component(s, 'region').items.filter(o => o.default).map(o => o.value), ['EU'], 'edit starts from the saved choices');
    s = await click(i, s, 'start');
    s = await click(i, s, 'off');
    s = await click(i, s, 'offme');
    assert.equal(s.content, t('en', 'hunt.offDone.me'));
    assert.equal(db.users.get('u1').enabled, 0);
    assert.equal(db.users.get('u1').regions, '["EU"]', 'choices kept');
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
    assert.ok(hunt.matches(S({ regions: ['NA'] }), spawn({ worldName: 'Cactuar', dataCenter: 'Aether', region: 'North America' })));
    assert.ok(hunt.matches(S({ regions: ['OCE'] }), spawn({ worldName: 'Bismarck', dataCenter: undefined, region: undefined })), 'region / DC from datacenter.json');
    assert.ok(hunt.matches(S({ kinds: ['S'], worlds: ['Anima'] }), spawn({ kind: 'SS' })), 'S ranks setting covers SS');
    assert.ok(!hunt.matches(S({ kinds: ['S'], worlds: ['Anima'] }), spawn({ kind: 'FATE' })));
    assert.ok(hunt.matches(S({ kinds: ['FATE'], worlds: ['Anima'] }), spawn({ kind: 'FATE' })));
    assert.ok(!hunt.matches(S({ kinds: ['FATE'], worlds: ['Anima'] }), spawn({ kind: 'S' })));
    assert.ok(!hunt.matches(S({ kinds: ['S', 'FATE'], worlds: ['Anima'] }), spawn({ kind: 'A' })), 'other kinds never');
    assert.ok(!hunt.matches(S({ enabled: false, worlds: ['Anima'] }), spawn()));
});

test('ping text: short, instance, coordinates; names from the feed are cleaned', () => {
    const text = hunt.buildText(spawn({ instance: 2 }), 'en');
    assert.match(text, /^🦖 \*\*S rank:\*\* Leucrotta — Anima \(Mana\) · Azys Lla i2 · X 12\.3 Y 4\.5\n🕒 Spawned <t:\d+:R>$/);
    assert.match(hunt.buildText(spawn({ kind: 'FATE', mobName: 'Archaeotania', x: null, y: null }), 'en'), /^🦖 \*\*Boss FATE:\*\* Archaeotania — Anima \(Mana\) · Azys Lla\n/);
    assert.match(hunt.buildText(spawn({ kind: 'SS' }), 'en'), /\*\*SS rank:\*\*/);
    const bad = hunt.buildText(spawn({ mobName: '**@everyone** <@&123>\nhi [x](http://y)' }), 'en');
    assert.ok(!bad.includes('@everyone') && !bad.includes('<@&') && !bad.includes('**@') && !bad.includes('](http'));
    assert.equal(bad.split('\n').length, 2);
    assert.match(hunt.buildText(spawn(), 'ja'), /Sモブ/);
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
    assert.match(dm.content, /S-Rang/, 'DM in the user language');
    assert.deepEqual(dm.allowedMentions, { parse: [] });
    assert.ok(ch.content.startsWith('<@&r1> '));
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
    for (const m of msgs()) { assert.match(m.content, /X 20\.1 Y 30\.0/); assert.deepEqual(m.edits.at(-1).allowedMentions, { parse: [] }, 'edits never ping again'); }
    assert.ok(msgs().find(x => x.channelId === 'c-hunt').content.startsWith('<@&r1> '), 'role text kept');

    const killedAt = new Date(clock.now);
    await hunt.onReport({ status: 'death', id: 'leucrotta|anima|0', time: killedAt });
    for (const m of msgs()) assert.ok(m.content.endsWith('✅ Killed <t:' + Math.floor(killedAt.getTime() / 1000) + ':R>'));
    assert.equal(db.sent.length, 0, 'rows deleted');
    assert.equal(hunt._active.size, 0, 'forgotten');

    await hunt.onReport(spawn({ id: 'f|anima|0' }));
    const before = msgs().length;
    await hunt.onReport({ status: 'false', id: 'f|anima|0' });
    const falseOnes = msgs().filter(m => m.content.endsWith(t('en', 'hunt.msg.falseReport')));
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
    for (const m of msgs()) { assert.match(m.content, / i3 · X 1\.0 Y 2\.0/); assert.match(m.content, /✅ Killed/); }
    assert.ok(msgs().find(x => x.channelId === 'c-hunt').content.startsWith('<@&r1> '));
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
    for (const m of msgs()) assert.match(m.content, /✅ Killed/);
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
