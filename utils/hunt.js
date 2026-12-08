// Hunt pings (/hunt): S ranks and boss FATEs for the worlds, data centers or regions a user or a server picks.
// The hunt feed is an optional private module (private/huntFeed.js, not in the public repository). It calls onReport()
// with spawn / location / death / false reports. Without it /hunt still saves settings, and no pings are sent.
// Tables (shared with the website): hunt_user_settings (personal, DM), hunt_guild_settings (one per server, channel + role),
// hunt_sent (the ping messages of reports that are still up, so they can be edited when the mob is killed).
'use strict';

const fs = require('fs');
const path = require('path');
const { t } = require('./i18n');

const FORGET_MS = 6 * 60 * 60 * 1000;   // a report with no news for 6 hours is forgotten (and its hunt_sent rows deleted)
const CLEANUP_EVERY_MS = 10 * 60 * 1000;
const KINDS = ['S', 'FATE'];            // setting values: 'S' covers S and SS ranks, 'FATE' covers boss FATEs
const REGION_CODES = ['NA', 'EU', 'OCE', 'JP'];
// Regions hunt pings work for now; the others are shown as coming later. Re-opening one = add its code here.
const OPEN_REGIONS = ['JP'];
function isOpenRegion(code) { return OPEN_REGIONS.includes(code); }
const FEED_REGIONS = { 'north america': 'NA', 'europe': 'EU', 'oceania': 'OCE', 'japan': 'JP' };
// S rank expansion filter: 8.0 can be picked from 2027-02-19 00:00 JST by itself (no deploy needed)
const EXPANSIONS = ['2.0', '3.0', '4.0', '5.0', '6.0', '7.0', '8.0'];
const EXPANSION_8_FROM = Date.parse('2027-02-18T15:00:00Z');
// Boss FATE filter: key (= the feed's mobKey), English name (all languages), expansion
const BOSS_FATES = [
    { key: 'behemoth', name: 'Behemoth', expansion: '2.0' },
    { key: 'odin', name: 'Odin', expansion: '2.0' },
    { key: 'coeurlregina', name: 'Coeurlregina', expansion: '3.0' },
    { key: 'noctilucale', name: 'Noctilucale', expansion: '3.0' },
    { key: 'ixion', name: 'Ixion', expansion: '4.0' },
    { key: 'tamamo_gozen', name: 'Tamamo Gozen', expansion: '4.0' },
    { key: 'archaeotania', name: 'Archaeotania', expansion: '5.0' },
    { key: 'formidable', name: 'Formidable', expansion: '5.0' },
    { key: 'chi', name: 'Chi', expansion: '6.0' },
    { key: 'daivadipa', name: 'Daivadipa', expansion: '6.0' },
    { key: 'ttokrrone', name: 'Ttokrrone', expansion: '7.0' },
    { key: 'mica_the_magical_mu', name: 'Mica the Magical Mu', expansion: '7.0' }
];
const FATE_KEYS = BOSS_FATES.map(b => b.key);
const COLOR_S = 0xe74c3c, COLOR_FATE = 0x9b59b6, COLOR_DONE = 0x95a5a6;

const USER_DDL = `CREATE TABLE IF NOT EXISTS hunt_user_settings (
    user_id VARCHAR(32) PRIMARY KEY,
    enabled TINYINT(1) NOT NULL DEFAULT 1,
    regions TEXT NULL,
    datacenters TEXT NULL,
    worlds TEXT NULL,
    kinds VARCHAR(32) NOT NULL DEFAULT '["S","FATE"]',
    expansions TEXT NULL,
    fates TEXT NULL,
    updated_at BIGINT NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;
const GUILD_DDL = `CREATE TABLE IF NOT EXISTS hunt_guild_settings (
    guild_id VARCHAR(32) PRIMARY KEY,
    enabled TINYINT(1) NOT NULL DEFAULT 1,
    channel_id VARCHAR(32) NULL,
    role_id VARCHAR(32) NULL,
    regions TEXT NULL,
    datacenters TEXT NULL,
    worlds TEXT NULL,
    kinds VARCHAR(32) NOT NULL DEFAULT '["S","FATE"]',
    expansions TEXT NULL,
    fates TEXT NULL,
    updated_by VARCHAR(32) NULL,
    updated_at BIGINT NOT NULL DEFAULT 0
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;
const SENT_DDL = `CREATE TABLE IF NOT EXISTS hunt_sent (
    id BIGINT AUTO_INCREMENT PRIMARY KEY,
    report_id VARCHAR(191) NOT NULL,
    target_type VARCHAR(8) NOT NULL,
    target_id VARCHAR(32) NOT NULL,
    channel_id VARCHAR(32) NOT NULL,
    message_id VARCHAR(32) NOT NULL,
    lang VARCHAR(2) NOT NULL DEFAULT 'en',
    role_id VARCHAR(32) NULL,
    report_json TEXT NOT NULL,
    created_at BIGINT NOT NULL,
    updated_at BIGINT NOT NULL,
    KEY idx_report (report_id),
    KEY idx_updated (updated_at)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`;

// Tables made before /hunt v2: the new columns are added when they are missing (MySQL has no ADD COLUMN IF NOT EXISTS)
const COLUMN_ADDS = [
    { table: 'hunt_user_settings', column: 'expansions', sql: 'ALTER TABLE hunt_user_settings ADD COLUMN expansions TEXT NULL' },
    { table: 'hunt_user_settings', column: 'fates', sql: 'ALTER TABLE hunt_user_settings ADD COLUMN fates TEXT NULL' },
    { table: 'hunt_guild_settings', column: 'expansions', sql: 'ALTER TABLE hunt_guild_settings ADD COLUMN expansions TEXT NULL' },
    { table: 'hunt_guild_settings', column: 'fates', sql: 'ALTER TABLE hunt_guild_settings ADD COLUMN fates TEXT NULL' }
];
const COLUMNS_SQL = "SELECT COLUMN_NAME FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME IN ('expansions','fates')";

// ---------- dependencies (replaced in tests) ----------
const deps = {
    get pool() { return require('./db').pool; },
    get dmStatus() { return require('./dmStatus'); },
    get userLanguage() { return require('./userLanguage'); },
    client: null,
    now: () => Date.now()
};
function _setDeps(d) {
    for (const [k, v] of Object.entries(d)) Object.defineProperty(deps, k, { value: v, writable: true, configurable: true, enumerable: true });
}

// ---------- worlds / data centers / regions (data/datacenter.json) ----------
let areaCache = null;
function areas() {
    if (areaCache) return areaCache;
    const raw = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'data', 'datacenter.json'), 'utf8')).regions || {};
    const regions = [];
    const worldIndex = new Map(); // lower-case world -> { world, dc, region }
    const dcIndex = new Map();    // lower-case dc -> { dc, region, worlds }
    for (const [label, dcs] of Object.entries(raw)) {
        const m = label.match(/\(([A-Z]+)\)\s*$/);
        const code = m ? m[1] : label;
        const list = [];
        for (const [dc, worlds] of Object.entries(dcs)) {
            list.push({ name: dc, worlds: worlds.slice() });
            dcIndex.set(dc.toLowerCase(), { dc, region: code, worlds: worlds.slice() });
            for (const w of worlds) worldIndex.set(w.toLowerCase(), { world: w, dc, region: code });
        }
        regions.push({ code, label, dcs: list });
    }
    areaCache = { regions, worldIndex, dcIndex };
    return areaCache;
}

// ---------- settings ----------
let tablesReady = false;
async function ensureTables() {
    if (tablesReady) return;
    await deps.pool.execute(USER_DDL);
    await deps.pool.execute(GUILD_DDL);
    await deps.pool.execute(SENT_DDL);
    await addColumns();
    tablesReady = true;
}
async function addColumns() {
    for (const table of [...new Set(COLUMN_ADDS.map(c => c.table))]) {
        const [rows] = await deps.pool.execute(COLUMNS_SQL, [table]);
        const have = new Set((rows || []).map(r => String(r.COLUMN_NAME || r.column_name || '').toLowerCase()));
        for (const c of COLUMN_ADDS.filter(x => x.table === table && !have.has(x.column))) {
            try { await deps.pool.execute(c.sql); }
            catch (err) { if (!err || (err.errno !== 1060 && err.code !== 'ER_DUP_FIELDNAME')) throw err; } // added by the website meanwhile
        }
    }
}

// Expansion / boss FATE filters. Reading: NULL, bad JSON or anything with "all" = ["all"]; else only known values ([] = nothing).
function parseFilter(v, known) {
    if (v == null) return ['all'];
    let a = v;
    if (!Array.isArray(a)) { try { a = JSON.parse(v); } catch (e) { return ['all']; } }
    if (!Array.isArray(a)) return ['all'];
    return cleanFilter(a, known);
}
// "all" together with other values = all
function cleanFilter(list, known) {
    const a = (list || []).map(String);
    if (a.includes('all')) return ['all'];
    return known.filter(k => a.includes(k));
}
function filterPasses(list, value) {
    if (!Array.isArray(list) || list.includes('all')) return true;
    return value != null && list.includes(String(value));
}
function expansionChoices(now = deps.now()) {
    return EXPANSIONS.filter(e => e !== '8.0' || now >= EXPANSION_8_FROM);
}

function parseList(v) {
    if (Array.isArray(v)) return v.map(String);
    if (v == null || v === '') return [];
    try { const a = JSON.parse(v); return Array.isArray(a) ? a.map(String) : []; } catch (e) { return []; }
}
function rowToSettings(r) {
    if (!r) return null;
    return {
        enabled: Number(r.enabled) === 1,
        regions: parseList(r.regions),
        datacenters: parseList(r.datacenters),
        worlds: parseList(r.worlds),
        kinds: parseList(r.kinds).filter(k => KINDS.includes(k)),
        expansions: parseFilter(r.expansions, EXPANSIONS),
        fates: parseFilter(r.fates, FATE_KEYS),
        channelId: r.channel_id ? String(r.channel_id) : null,
        roleId: r.role_id ? String(r.role_id) : null
    };
}
// Only names that really exist in data/datacenter.json are saved, and only in open regions
function cleanArea(s) {
    const a = areas();
    const regions = [...new Set((s.regions || []).filter(c => REGION_CODES.includes(c) && isOpenRegion(c) && a.regions.some(r => r.code === c)))];
    const datacenters = [...new Set((s.datacenters || []).map(d => a.dcIndex.get(String(d).toLowerCase())).filter(x => x && isOpenRegion(x.region)).map(x => x.dc))];
    const worlds = [...new Set((s.worlds || []).map(w => a.worldIndex.get(String(w).toLowerCase())).filter(x => x && isOpenRegion(x.region)).map(x => x.world))];
    const kinds = KINDS.filter(k => (s.kinds || []).includes(k));
    // not given (an older caller): the saved value is kept
    const expansions = Array.isArray(s.expansions) ? cleanFilter(s.expansions, EXPANSIONS) : undefined;
    const fates = Array.isArray(s.fates) ? cleanFilter(s.fates, FATE_KEYS) : undefined;
    return { regions, datacenters, worlds, kinds, expansions, fates };
}

// A new row gets ["all"] when no filter is given; an existing row keeps its saved filter then
function filterUpdates(c) {
    return (c.expansions ? 'expansions = VALUES(expansions), ' : '') + (c.fates ? 'fates = VALUES(fates), ' : '');
}

async function getUser(userId) {
    await ensureTables();
    const [rows] = await deps.pool.execute('SELECT * FROM hunt_user_settings WHERE user_id = ?', [String(userId)]);
    return rowToSettings(rows[0]);
}
async function getGuild(guildId) {
    await ensureTables();
    const [rows] = await deps.pool.execute('SELECT * FROM hunt_guild_settings WHERE guild_id = ?', [String(guildId)]);
    return rowToSettings(rows[0]);
}
async function saveUser(userId, s) {
    await ensureTables();
    const c = cleanArea(s);
    await deps.pool.execute(
        'INSERT INTO hunt_user_settings (user_id, enabled, regions, datacenters, worlds, kinds, expansions, fates, updated_at) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?) ' +
        'ON DUPLICATE KEY UPDATE enabled = 1, regions = VALUES(regions), datacenters = VALUES(datacenters), worlds = VALUES(worlds), kinds = VALUES(kinds), ' +
        filterUpdates(c) + 'updated_at = VALUES(updated_at)',
        [String(userId), JSON.stringify(c.regions), JSON.stringify(c.datacenters), JSON.stringify(c.worlds), JSON.stringify(c.kinds),
            JSON.stringify(c.expansions || ['all']), JSON.stringify(c.fates || ['all']), deps.now()]
    );
}
async function saveGuild(guildId, s, byUserId) {
    await ensureTables();
    const c = cleanArea(s);
    await deps.pool.execute(
        'INSERT INTO hunt_guild_settings (guild_id, enabled, channel_id, role_id, regions, datacenters, worlds, kinds, expansions, fates, updated_by, updated_at) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ' +
        'ON DUPLICATE KEY UPDATE enabled = 1, channel_id = VALUES(channel_id), role_id = VALUES(role_id), regions = VALUES(regions), datacenters = VALUES(datacenters), ' +
        'worlds = VALUES(worlds), kinds = VALUES(kinds), ' + filterUpdates(c) + 'updated_by = VALUES(updated_by), updated_at = VALUES(updated_at)',
        [String(guildId), s.channelId ? String(s.channelId) : null, s.roleId ? String(s.roleId) : null,
            JSON.stringify(c.regions), JSON.stringify(c.datacenters), JSON.stringify(c.worlds), JSON.stringify(c.kinds),
            JSON.stringify(c.expansions || ['all']), JSON.stringify(c.fates || ['all']), byUserId ? String(byUserId) : null, deps.now()]
    );
}
// Turn off (the selections are kept, so /hunt can show and reuse them)
async function turnOffUser(userId) {
    await ensureTables();
    await deps.pool.execute('UPDATE hunt_user_settings SET enabled = 0, updated_at = ? WHERE user_id = ?', [deps.now(), String(userId)]);
}
async function turnOffGuild(guildId, byUserId) {
    await ensureTables();
    await deps.pool.execute('UPDATE hunt_guild_settings SET enabled = 0, updated_by = ?, updated_at = ? WHERE guild_id = ?', [byUserId ? String(byUserId) : null, deps.now(), String(guildId)]);
}

// ---------- matching ----------
function kindGroup(kind) {
    if (kind === 'S' || kind === 'SS') return 'S';
    if (kind === 'FATE') return 'FATE';
    return null;
}
// Where a report is: world from the report, data center and region from the report or else from data/datacenter.json
function placeOf(report) {
    const known = areas().worldIndex.get(String(report.worldName || '').toLowerCase());
    const region = FEED_REGIONS[String(report.region || '').toLowerCase()] || (known && known.region) || null;
    return {
        world: known ? known.world : String(report.worldName || ''),
        dc: report.dataCenter ? String(report.dataCenter) : (known ? known.dc : ''),
        region
    };
}
function matches(settings, report) {
    if (!settings || !settings.enabled) return false;
    const group = kindGroup(report.kind);
    if (!group || !settings.kinds.includes(group)) return false;
    if (group === 'S' && !filterPasses(settings.expansions, report.expansion)) return false;
    if (group === 'FATE' && !filterPasses(settings.fates, report.mobKey)) return false;
    const p = placeOf(report);
    if (!p.region || !isOpenRegion(p.region)) return false; // closed (or unknown) region: never pings
    const lc = a => a.map(x => String(x).toLowerCase());
    if (p.world && lc(settings.worlds).includes(p.world.toLowerCase())) return true;
    if (p.dc && lc(settings.datacenters).includes(p.dc.toLowerCase())) return true;
    if (p.region && settings.regions.includes(p.region)) return true;
    return false;
}

// ---------- ping text ----------
// Names come from the hunt feed (outside data): no markdown, mentions or line breaks, and not too long
function cleanName(v) {
    return String(v == null ? '' : v).replace(/[\r\n\t]+/g, ' ').replace(/[*_~`|>#@<\[\]()\\]/g, '').replace(/\s+/g, ' ').trim().slice(0, 60);
}
function unix(time) {
    const d = time instanceof Date ? time : new Date(time);
    const ms = d.getTime();
    return Math.floor((Number.isFinite(ms) ? ms : deps.now()) / 1000);
}
function coord(v) {
    const n = Number(v);
    return v != null && v !== '' && Number.isFinite(n) ? n.toFixed(1) : null;
}

// state: { status: 'up' | 'killed' | 'false', deathTime }
// The ping is an embed (plain object, like the retainer undercut ping). Killed / false report: grey, lines struck through.
function buildEmbed(report, lang, state = { status: 'up' }) {
    const p = placeOf(report);
    const kindKey = report.kind === 'SS' ? 'SS' : report.kind === 'FATE' ? 'FATE' : 'S';
    const n = Number(report.instance);
    const x = coord(report.x), y = coord(report.y);
    const dc = cleanName(p.dc);
    const world = cleanName(p.world) || '?';
    const place = [cleanName(report.zoneName) || '?'];
    if (Number.isInteger(n) && n > 0) place.push(t(lang, 'hunt.msg.instance', { n }));
    if (x && y) place.push('X ' + x + ' Y ' + y);
    let lines = [
        '🌍 ' + (dc ? '[' + dc + '] ' : '') + world,
        '📍 ' + place.join(' · '),
        t(lang, 'hunt.msg.spawned', { time: '<t:' + unix(report.time) + ':R>' })
    ];
    let title = t(lang, 'hunt.msg.title', { kind: t(lang, 'hunt.msg.' + kindKey), mob: cleanName(report.mobName) || '?' });
    let color = kindKey === 'FATE' ? COLOR_FATE : COLOR_S;
    if (state.status === 'killed' || state.status === 'false') {
        lines = lines.map(l => '~~' + l + '~~');
        color = COLOR_DONE;
        if (state.status === 'killed') {
            title += ' ' + t(lang, 'hunt.msg.killedTag');
            lines.push(t(lang, 'hunt.msg.killed', { time: '<t:' + unix(state.deathTime) + ':R>' }));
        } else {
            title += ' ' + t(lang, 'hunt.msg.falseReport');
            lines.push(t(lang, 'hunt.msg.falseReport'));
        }
    }
    return { title, color, description: lines.join('\n') };
}

// ---------- reports ----------
const active = new Map(); // report id -> { report, state, last }
// Killed / false reports (the same hunt can come from several feed accounts): report id -> { until, at }
// until = death time (or the time of the false report): a spawn of that id from before it is a late copy and is ignored
const finished = new Map();
let feedRunning = false;
function isAvailable() { return feedRunning; }
function setFeedRunning(v) { feedRunning = Boolean(v); }

function log(msg) { console.log('🦖 [HUNT] ' + msg); }
function logErr(msg, err) { console.error('❌ [HUNT] ' + msg + (err ? ': ' + (err.message || err) : '')); }

function storable(report) {
    const time = report.time instanceof Date ? report.time.toISOString() : report.time;
    return JSON.stringify({ ...report, time });
}
function revive(json) {
    try { const r = JSON.parse(json); return r && typeof r === 'object' ? r : null; } catch (e) { return null; }
}

async function sentRows(id) {
    const [rows] = await deps.pool.execute('SELECT * FROM hunt_sent WHERE report_id = ?', [id]);
    return rows;
}

// Edits: the role mention stays in the content (outside the embed); old plain-text pings become the embed
function editPayload(row, report, state) {
    return { content: row.role_id ? '<@&' + row.role_id + '>' : '', embeds: [buildEmbed(report, row.lang, state)], allowedMentions: { parse: [] } };
}

async function editRow(row, report, state) {
    const client = deps.client;
    if (!client) return;
    try {
        const channel = await client.channels.fetch(String(row.channel_id));
        if (!channel || !channel.messages) return;
        await channel.messages.edit(String(row.message_id), editPayload(row, report, state));
    } catch (err) {
        // message or channel deleted, or no access any more: nothing to edit
        if (!err || (err.code !== 10008 && err.code !== 10003 && err.code !== 50001 && err.code !== 50013)) logErr('Could not edit a hunt ping', err);
    }
}

async function onSpawn(report) {
    const id = String(report.id || '');
    if (!id || !kindGroup(report.kind)) return;
    const now = deps.now();
    if (active.has(id)) { active.get(id).last = now; return; } // never twice while it is up
    const done = finished.get(id);
    if (done) {
        const spawned = new Date(report.time).getTime();
        if (!Number.isFinite(spawned) || spawned <= done.until) return; // a late copy of a hunt that is already over
        finished.delete(id);
    }
    const entry = { report: { ...report }, state: { status: 'up' }, last: now };
    active.set(id, entry);
    await ensureTables();
    // after a restart: already sent before
    if ((await sentRows(id)).length) return;

    const [users] = await deps.pool.execute('SELECT * FROM hunt_user_settings WHERE enabled = 1');
    const [guilds] = await deps.pool.execute('SELECT * FROM hunt_guild_settings WHERE enabled = 1');
    const targets = [];
    for (const u of users) if (matches(rowToSettings(u), report)) targets.push({ type: 'user', id: String(u.user_id) });
    for (const g of guilds) {
        const s = rowToSettings(g);
        if (s.channelId && matches(s, report)) targets.push({ type: 'channel', id: String(g.guild_id), channelId: s.channelId, roleId: s.roleId });
    }
    if (!targets.length) return;
    log('Spawn ' + cleanName(report.mobName) + ' on ' + cleanName(report.worldName) + ': ' + targets.length + ' ping(s)');
    await Promise.all(targets.map(tg => sendOne(id, entry, tg)));
}

async function sendOne(id, entry, tg) {
    const client = deps.client;
    if (!client) return;
    let msg = null;
    let lang = 'en';
    let roleId = null;
    const builtFor = entry.state.status;
    const builtVersion = entry.version || 0;
    try {
        if (tg.type === 'user') {
            if (deps.dmStatus.isBlocked(tg.id)) return;
            lang = await deps.userLanguage.forUser(tg.id);
            try {
                const user = await client.users.fetch(tg.id);
                msg = await user.send({ embeds: [buildEmbed(entry.report, lang, entry.state)], allowedMentions: { parse: [] } });
                await deps.dmStatus.markOk(tg.id);
            } catch (err) {
                if (err && err.code === 10013) await deps.dmStatus.markFailed(tg.id, 'unknown_user');
                else if (err && err.code === 50007) await deps.dmStatus.markFailed(tg.id, 'dm_closed');
                else logErr('Could not DM a hunt ping', err);
                return;
            }
        } else {
            const channel = await client.channels.fetch(tg.channelId).catch(() => null);
            if (!channel || typeof channel.send !== 'function') return;
            lang = deps.userLanguage.forGuild(channel.guild);
            roleId = tg.roleId && tg.roleId !== tg.id ? tg.roleId : null; // never the @everyone role
            const payload = { embeds: [buildEmbed(entry.report, lang, entry.state)], allowedMentions: { parse: [], roles: roleId ? [roleId] : [] } };
            if (roleId) payload.content = '<@&' + roleId + '>'; // mentions inside embeds do not notify
            try {
                msg = await channel.send(payload);
            } catch (err) {
                if (!err || (err.code !== 50001 && err.code !== 50013)) logErr('Could not post a hunt ping', err);
                return;
            }
        }
    } catch (err) {
        logErr('Hunt ping failed', err);
        return;
    }
    if (!msg) return;
    const row = { report_id: id, target_type: tg.type, target_id: tg.id, channel_id: String(msg.channelId || (msg.channel && msg.channel.id) || ''), message_id: String(msg.id), lang, role_id: roleId };
    const finished = entry.state.status !== 'up' || !active.has(id);
    if (!finished) {
        try {
            const now = deps.now();
            await deps.pool.execute(
                'INSERT INTO hunt_sent (report_id, target_type, target_id, channel_id, message_id, lang, role_id, report_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                [id, row.target_type, row.target_id, row.channel_id, row.message_id, lang, row.role_id, storable(entry.report), now, now]
            );
        } catch (err) { logErr('Could not remember a hunt ping', err); }
    }
    // killed / false / moved while this one was being sent: bring it up to date now
    if (entry.state.status !== builtFor || (entry.version || 0) !== builtVersion) await editRow(row, entry.report, entry.state);
}

// Rows of one report, with the report itself (from memory, or from the table after a restart)
async function rowsWithReport(id) {
    await ensureTables();
    const rows = await sentRows(id);
    const entry = active.get(id);
    const report = entry ? entry.report : (rows.length ? revive(rows[0].report_json) : null);
    return { rows, report, entry };
}

async function onLocation(report) {
    const id = String(report.id || '');
    const x = coord(report.x), y = coord(report.y);
    if (!id || x === null || y === null) return;
    const { rows, report: base, entry } = await rowsWithReport(id);
    if (!base) return;
    if (coord(base.x) === x && coord(base.y) === y) return; // the same place again (another feed account): nothing to edit
    const merged = { ...base, x: Number(report.x), y: Number(report.y) };
    if (entry) { entry.report.x = merged.x; entry.report.y = merged.y; entry.last = deps.now(); entry.version = (entry.version || 0) + 1; }
    const state = entry ? entry.state : { status: 'up' };
    for (const r of rows) {
        await editRow(r, merged, state);
        await deps.pool.execute('UPDATE hunt_sent SET report_json = ?, updated_at = ? WHERE id = ?', [storable(merged), deps.now(), r.id]).catch(() => {});
    }
}

async function finish(id, state) {
    if (!id || finished.has(id)) return; // already handled (another feed account sent it too)
    const deathMs = state.deathTime ? new Date(state.deathTime).getTime() : NaN;
    finished.set(id, { until: Number.isFinite(deathMs) ? deathMs : deps.now(), at: deps.now() });
    const { rows, report, entry } = await rowsWithReport(id);
    if (entry) entry.state = state;
    active.delete(id); // forgotten after its death / false report
    if (report) for (const r of rows) await editRow(r, report, state);
    if (rows.length) await deps.pool.execute('DELETE FROM hunt_sent WHERE report_id = ?', [id]);
}

async function onReport(report) {
    try {
        if (!report || typeof report !== 'object') return;
        const id = String(report.id || '');
        if (report.status === 'spawn') return await onSpawn(report);
        if (report.status === 'location') return await onLocation(report);
        if (report.status === 'death') return await finish(id, { status: 'killed', deathTime: report.time || new Date(deps.now()) });
        if (report.status === 'false') return await finish(id, { status: 'false' });
    } catch (err) {
        logErr('Could not handle a hunt report', err);
    }
}

// Forget reports with no news for 6 hours
async function cleanup() {
    const cutoff = deps.now() - FORGET_MS;
    for (const [id, e] of active) if (e.last < cutoff) active.delete(id);
    for (const [id, f] of finished) if (f.at < cutoff) finished.delete(id);
    try {
        await ensureTables();
        await deps.pool.execute('DELETE FROM hunt_sent WHERE updated_at < ?', [cutoff]);
    } catch (err) { logErr('Cleanup failed', err); }
}

let timer = null;
// feed = the private module (or null). It starts only when HUNT_USERNAME and HUNT_PASSWORD are set in .env.
function start(client, feed) {
    deps.client = client;
    if (!timer) {
        timer = setInterval(() => cleanup().catch(() => {}), CLEANUP_EVERY_MS);
        if (timer.unref) timer.unref();
    }
    ensureTables().catch(err => logErr('Could not create the hunt tables', err));
    if (!feed || typeof feed.start !== 'function') { log('Hunt feed not installed: /hunt saves settings only.'); return false; }
    if (!process.env.HUNT_USERNAME || !process.env.HUNT_PASSWORD) { log('Hunt feed login not set in .env: hunt pings are off.'); return false; }
    try {
        const r = feed.start({ onReport, log });
        setFeedRunning(true);
        if (r && typeof r.catch === 'function') r.catch(err => { setFeedRunning(false); logErr('Hunt feed stopped', err); });
        log('Hunt feed started.');
        return true;
    } catch (err) {
        setFeedRunning(false);
        logErr('Hunt feed could not start', err);
        return false;
    }
}

function _reset() { active.clear(); finished.clear(); tablesReady = false; feedRunning = false; }

module.exports = {
    KINDS, REGION_CODES, OPEN_REGIONS, isOpenRegion, FORGET_MS, USER_DDL, GUILD_DDL, SENT_DDL, COLUMN_ADDS, COLUMNS_SQL,
    EXPANSIONS, EXPANSION_8_FROM, BOSS_FATES, FATE_KEYS, expansionChoices, parseFilter, cleanFilter,
    areas, getUser, getGuild, saveUser, saveGuild, turnOffUser, turnOffGuild, cleanArea,
    kindGroup, placeOf, matches, buildEmbed, onReport, cleanup, start, isAvailable, setFeedRunning,
    _setDeps, _reset, _active: active
};
