// /hunt: S rank and boss FATE pings. One command, one setup window (ephemeral):
//   1) Where should hunt pings go? Just me (DM) / This server / Both  (+ Turn off)
//      The server part is only for members with Manage Server or Administrator.
//   2) Which worlds? regions / data centers (all their worlds) / single worlds, picked one data center at a time
//   3) What to ping? S ranks (filtered by expansion) / Boss FATEs (filtered by boss)
//   4) This server / Both only: where to post? channel (default: where /hunt was used) and optional role
// Personal and server settings are kept separately (utils/hunt.js). Discord limits: 5 rows, 25 options per menu.
'use strict';

const {
    SlashCommandBuilder, ActionRowBuilder, ButtonBuilder, ButtonStyle, StringSelectMenuBuilder,
    ChannelSelectMenuBuilder, RoleSelectMenuBuilder, ChannelType, MessageFlags, PermissionFlagsBits
} = require('discord.js');
const crypto = require('crypto');
const { t, discordLocalizations } = require('../utils/i18n');
const userLanguage = require('../utils/userLanguage');
const hunt = require('../utils/hunt');

const WINDOW_MS = 15 * 60 * 1000; // same as Discord's interaction token life
const sessions = new Map();       // userId -> session

function canManage(interaction) {
    const p = interaction.memberPermissions;
    return Boolean(p && (p.has(PermissionFlagsBits.ManageGuild) || p.has(PermissionFlagsBits.Administrator)));
}

function id(s, action) { return 'hunt_' + action + ':' + s.nonce; }

function button(s, action, label, style = ButtonStyle.Secondary) {
    return new ButtonBuilder().setCustomId(id(s, action)).setLabel(label).setStyle(style);
}

function list(lang, arr) { return arr.length ? arr.join(', ') : t(lang, 'hunt.none'); }

const isAll = list => !Array.isArray(list) || list.includes('all');
function fateName(key) { const b = hunt.BOSS_FATES.find(x => x.key === key); return b ? b.name : key; }
// "S ranks (3.0, 5.0) + Boss FATEs (Chi, Odin)": the picks are only shown when they are not All
function kindsText(lang, kinds, expansions, fates) {
    if (!kinds.length) return t(lang, 'hunt.none');
    return kinds.map(k => {
        let text = t(lang, 'hunt.kinds.' + k);
        const picks = k === 'S' ? expansions : fates;
        if (!isAll(picks)) text += ' (' + (picks.length ? (k === 'S' ? picks : picks.map(fateName)).join(', ') : t(lang, 'hunt.none')) + ')';
        return text;
    }).join(' + ');
}
// Only regions that are open (utils/hunt.js OPEN_REGIONS), and their data centers / worlds; old closed picks are left out
function openPicks(s) {
    const a = hunt.areas();
    const inOpen = x => Boolean(x && hunt.isOpenRegion(x.region));
    return {
        regions: (s.regions || []).filter(c => hunt.isOpenRegion(c)),
        datacenters: (s.datacenters || []).filter(d => inOpen(a.dcIndex.get(String(d).toLowerCase()))),
        worlds: (s.worlds || []).filter(w => inOpen(a.worldIndex.get(String(w).toLowerCase())))
    };
}
function areaText(lang, all) {
    const s = openPicks(all);
    const parts = [];
    if (s.regions.length) parts.push(s.regions.map(c => t(lang, 'hunt.regions.' + c)).join(', '));
    if (s.datacenters.length) parts.push(s.datacenters.join(', '));
    if (s.worlds.length) parts.push(s.worlds.join(', '));
    return parts.length ? parts.join(' · ') : t(lang, 'hunt.none');
}
function summary(lang, s, server) {
    if (!s || !s.enabled) return t(lang, 'hunt.off');
    let text = kindsText(lang, s.kinds, s.expansions, s.fates) + ' · ' + areaText(lang, s);
    if (server && s.channelId) text += ' · <#' + s.channelId + '>';
    if (server && s.roleId) text += ' · <@&' + s.roleId + '>';
    return text;
}

// ---------- screens ----------
function whereScreen(lang, s, notice) {
    const lines = [];
    if (notice) lines.push(notice, '');
    lines.push(t(lang, 'hunt.title'));
    lines.push(t(lang, 'hunt.now.me', { summary: summary(lang, s.current.me, false) }));
    lines.push(t(lang, 'hunt.now.server', { summary: summary(lang, s.current.server, true) }));
    lines.push('', t(lang, 'hunt.where.question'));
    const rows = [new ActionRowBuilder().addComponents(
        button(s, 'me', t(lang, 'hunt.where.me'), ButtonStyle.Primary),
        button(s, 'server', t(lang, 'hunt.where.server'), ButtonStyle.Primary),
        button(s, 'both', t(lang, 'hunt.where.both'), ButtonStyle.Primary)
    )];
    const second = [];
    if ((s.current.me && s.current.me.enabled) || (s.current.server && s.current.server.enabled)) second.push(button(s, 'off', t(lang, 'hunt.where.off'), ButtonStyle.Danger));
    second.push(button(s, 'cancel', t(lang, 'hunt.cancel')));
    rows.push(new ActionRowBuilder().addComponents(...second));
    return { content: lines.join('\n'), components: rows };
}

function offScreen(lang, s, notice) {
    const lines = [];
    if (notice) lines.push(notice, '');
    lines.push(t(lang, 'hunt.offQuestion'));
    const btns = [];
    if (s.current.me && s.current.me.enabled) btns.push(button(s, 'offme', t(lang, 'hunt.where.me'), ButtonStyle.Danger));
    if (s.current.server && s.current.server.enabled) btns.push(button(s, 'offserver', t(lang, 'hunt.where.server'), ButtonStyle.Danger));
    btns.push(button(s, 'start', t(lang, 'hunt.back')));
    return { content: lines.join('\n'), components: [new ActionRowBuilder().addComponents(...btns)] };
}

function areaScreen(lang, s, notice) {
    const a = hunt.areas();
    const lines = [];
    if (notice) lines.push(notice, '');
    lines.push(t(lang, 'hunt.area.title'));
    lines.push(t(lang, 'hunt.area.regions', { list: list(lang, s.regions.map(c => t(lang, 'hunt.regions.' + c))) }));
    lines.push(t(lang, 'hunt.area.dcs', { list: list(lang, s.datacenters) }));
    lines.push(t(lang, 'hunt.area.worlds', { list: list(lang, s.worlds) }));
    lines.push(t(lang, 'hunt.area.later'));

    // Discord menus cannot grey options out: closed regions (and their data centers / worlds) are not listed
    const openRegions = a.regions.filter(r => hunt.isOpenRegion(r.code));
    const regionMenu = new StringSelectMenuBuilder().setCustomId(id(s, 'region')).setPlaceholder(t(lang, 'hunt.area.regionPh'))
        .setMinValues(0).setMaxValues(openRegions.length)
        .addOptions(openRegions.map(r => ({ label: t(lang, 'hunt.regions.' + r.code), value: r.code, default: s.regions.includes(r.code) })));
    const allDcs = openRegions.flatMap(r => r.dcs.map(d => ({ dc: d.name, region: r.code })));
    const dcMenu = new StringSelectMenuBuilder().setCustomId(id(s, 'dc')).setPlaceholder(t(lang, 'hunt.area.dcPh'))
        .setMinValues(0).setMaxValues(Math.min(allDcs.length, 25))
        .addOptions(allDcs.slice(0, 25).map(d => ({ label: d.dc, value: d.dc, description: t(lang, 'hunt.regions.' + d.region), default: s.datacenters.includes(d.dc) })));
    const browseMenu = new StringSelectMenuBuilder().setCustomId(id(s, 'browse')).setPlaceholder(t(lang, 'hunt.area.browsePh'))
        .setMinValues(1).setMaxValues(1)
        .addOptions(allDcs.slice(0, 25).map(d => ({ label: t(lang, 'hunt.area.browseOpt', { dc: d.dc }), value: d.dc, default: s.browseDc === d.dc })));
    const rows = [
        new ActionRowBuilder().addComponents(regionMenu),
        new ActionRowBuilder().addComponents(dcMenu),
        new ActionRowBuilder().addComponents(browseMenu)
    ];
    const browse = s.browseDc && a.dcIndex.get(s.browseDc.toLowerCase());
    if (browse && hunt.isOpenRegion(browse.region)) {
        rows.push(new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder().setCustomId(id(s, 'world')).setPlaceholder(t(lang, 'hunt.area.worldPh', { dc: browse.dc }))
                .setMinValues(0).setMaxValues(Math.min(browse.worlds.length, 25))
                .addOptions(browse.worlds.slice(0, 25).map(w => ({ label: w, value: w, default: s.worlds.includes(w) })))
        ));
    }
    rows.push(new ActionRowBuilder().addComponents(
        button(s, 'start', t(lang, 'hunt.back')),
        button(s, 'next', t(lang, 'hunt.next'), ButtonStyle.Primary),
        button(s, 'cancel', t(lang, 'hunt.cancel'))
    ));
    return { content: lines.join('\n'), components: rows };
}

function whatScreen(lang, s, notice) {
    const server = s.scope !== 'me';
    const lines = [];
    if (notice) lines.push(notice, '');
    lines.push(t(lang, 'hunt.what.title'));
    lines.push(t(lang, 'hunt.what.kinds', { list: kindsText(lang, s.kinds, s.expansions, s.fates) }));
    const rows = [new ActionRowBuilder().addComponents(
        new StringSelectMenuBuilder().setCustomId(id(s, 'kinds')).setPlaceholder(t(lang, 'hunt.what.kindsPh'))
            .setMinValues(1).setMaxValues(hunt.KINDS.length)
            .addOptions(hunt.KINDS.map(k => ({ label: t(lang, 'hunt.kinds.' + k), value: k, default: s.kinds.includes(k) })))
    )];
    // Discord menus cannot grey options out: 8.0 is listed from its date on; with All picked only All is ticked
    if (s.kinds.includes('S')) {
        const all = isAll(s.expansions);
        const opts = [{ label: t(lang, 'hunt.what.all'), value: 'all', default: all }]
            .concat(hunt.expansionChoices().map(e => ({ label: e, value: e, default: !all && s.expansions.includes(e) })));
        rows.push(new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder().setCustomId(id(s, 'exp')).setPlaceholder(t(lang, 'hunt.what.expPh'))
                .setMinValues(1).setMaxValues(opts.length).addOptions(opts)
        ));
    }
    if (s.kinds.includes('FATE')) {
        const all = isAll(s.fates);
        const opts = [{ label: t(lang, 'hunt.what.all'), value: 'all', default: all }]
            .concat(hunt.BOSS_FATES.map(b => ({ label: b.name, value: b.key, description: b.expansion, default: !all && s.fates.includes(b.key) })));
        rows.push(new ActionRowBuilder().addComponents(
            new StringSelectMenuBuilder().setCustomId(id(s, 'fates')).setPlaceholder(t(lang, 'hunt.what.fatesPh'))
                .setMinValues(1).setMaxValues(opts.length).addOptions(opts)
        ));
    }
    rows.push(new ActionRowBuilder().addComponents(
        button(s, 'area', t(lang, 'hunt.back')),
        server ? button(s, 'post', t(lang, 'hunt.next'), ButtonStyle.Primary) : button(s, 'save', t(lang, 'hunt.save'), ButtonStyle.Success),
        button(s, 'cancel', t(lang, 'hunt.cancel'))
    ));
    return { content: lines.join('\n'), components: rows };
}

function postScreen(lang, s, notice) {
    const lines = [];
    if (notice) lines.push(notice, '');
    lines.push(t(lang, 'hunt.post.title'));
    lines.push(s.channelId ? t(lang, 'hunt.what.channel', { channelId: s.channelId }) : t(lang, 'hunt.what.noChannel'));
    lines.push(s.roleId ? t(lang, 'hunt.what.role', { roleId: s.roleId }) : t(lang, 'hunt.what.noRole'));
    const ch = new ChannelSelectMenuBuilder().setCustomId(id(s, 'channel')).setPlaceholder(t(lang, 'hunt.what.channelPh'))
        .setChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement).setMinValues(1).setMaxValues(1);
    if (s.channelId) ch.setDefaultChannels(s.channelId);
    const role = new RoleSelectMenuBuilder().setCustomId(id(s, 'role')).setPlaceholder(t(lang, 'hunt.what.rolePh'))
        .setMinValues(0).setMaxValues(1);
    if (s.roleId) role.setDefaultRoles(s.roleId);
    return {
        content: lines.join('\n'),
        components: [
            new ActionRowBuilder().addComponents(ch),
            new ActionRowBuilder().addComponents(role),
            new ActionRowBuilder().addComponents(
                button(s, 'what', t(lang, 'hunt.back')),
                button(s, 'save', t(lang, 'hunt.save'), ButtonStyle.Success),
                button(s, 'cancel', t(lang, 'hunt.cancel'))
            )
        ]
    };
}

// Screen 3 checks: at least one kind, and at least one expansion / boss FATE for the kinds that are on
function whatProblem(lang, s) {
    if (!s.kinds.length) return t(lang, 'hunt.what.needKind');
    if (s.kinds.includes('S') && !s.expansions.length) return t(lang, 'hunt.what.needExp');
    if (s.kinds.includes('FATE') && !s.fates.length) return t(lang, 'hunt.what.needFate');
    return null;
}

// ---------- flow ----------
function loadScope(s, scope) {
    s.scope = scope;
    const me = s.current.me, server = s.current.server;
    const from = scope === 'server' ? server : (me || (scope === 'both' ? server : null));
    const open = from ? openPicks(from) : { regions: [], datacenters: [], worlds: [] }; // old closed picks are dropped
    s.regions = open.regions;
    s.datacenters = open.datacenters;
    s.worlds = open.worlds;
    s.kinds = from && from.kinds.length ? from.kinds.slice() : hunt.KINDS.slice();
    s.expansions = from && from.expansions && from.expansions.length ? from.expansions.slice() : ['all'];
    s.fates = from && from.fates && from.fates.length ? from.fates.slice() : ['all'];
    s.channelId = (server && server.channelId) || s.usedInChannelId;
    s.roleId = server ? server.roleId : null;
    s.browseDc = null;
}

async function execute(interaction) {
    const lang = await userLanguage.forInteraction(interaction);
    let me = null, server = null;
    try {
        me = await hunt.getUser(interaction.user.id);
        server = interaction.guildId ? await hunt.getGuild(interaction.guildId) : null;
    } catch (err) {
        console.error('❌ [HUNT] Could not read hunt settings:', err.message);
        return interaction.reply({ content: t(lang, 'hunt.failed'), flags: [MessageFlags.Ephemeral] });
    }
    const s = {
        nonce: crypto.randomBytes(4).toString('hex'),
        time: Date.now(),
        guildId: interaction.guildId,
        usedInChannelId: interaction.channelId,
        current: { me, server }
    };
    sessions.set(interaction.user.id, s);
    return interaction.reply({ ...whereScreen(lang, s), flags: [MessageFlags.Ephemeral] });
}

async function handleInteraction(interaction) {
    const lang = await userLanguage.forInteraction(interaction);
    const [head, nonce] = String(interaction.customId).split(':');
    const action = head.slice('hunt_'.length);
    const s = sessions.get(interaction.user.id);
    if (!s || s.nonce !== nonce || Date.now() - s.time > WINDOW_MS) {
        if (s && s.nonce === nonce) sessions.delete(interaction.user.id);
        return interaction.update({ content: t(lang, 'hunt.expired'), components: [] });
    }
    const a = hunt.areas();
    const noPerm = t(lang, 'hunt.noPerm');

    switch (action) {
        case 'start':
            return interaction.update(whereScreen(lang, s));
        case 'me':
        case 'server':
        case 'both':
            if (action !== 'me' && !canManage(interaction)) return interaction.update(whereScreen(lang, s, noPerm));
            loadScope(s, action);
            return interaction.update(areaScreen(lang, s));
        case 'off':
            return interaction.update(offScreen(lang, s));
        case 'offme':
        case 'offserver': {
            if (action === 'offserver' && !canManage(interaction)) return interaction.update(offScreen(lang, s, noPerm));
            try {
                if (action === 'offme') { await hunt.turnOffUser(interaction.user.id); if (s.current.me) s.current.me.enabled = false; }
                else { await hunt.turnOffGuild(s.guildId, interaction.user.id); if (s.current.server) s.current.server.enabled = false; }
            } catch (err) {
                console.error('❌ [HUNT] Could not turn off hunt pings:', err.message);
                return interaction.update({ content: t(lang, 'hunt.failed'), components: [] });
            }
            sessions.delete(interaction.user.id);
            return interaction.update({ content: t(lang, action === 'offme' ? 'hunt.offDone.me' : 'hunt.offDone.server'), components: [] });
        }
        case 'cancel':
            sessions.delete(interaction.user.id);
            return interaction.update({ content: t(lang, 'hunt.cancelled'), components: [] });
        case 'region':
            s.regions = interaction.values.filter(v => hunt.REGION_CODES.includes(v) && hunt.isOpenRegion(v));
            return interaction.update(areaScreen(lang, s));
        case 'dc':
            s.datacenters = interaction.values.filter(v => a.dcIndex.has(String(v).toLowerCase()) && hunt.isOpenRegion(a.dcIndex.get(String(v).toLowerCase()).region));
            return interaction.update(areaScreen(lang, s));
        case 'browse': {
            const picked = a.dcIndex.get(String(interaction.values[0]).toLowerCase());
            s.browseDc = picked && hunt.isOpenRegion(picked.region) ? picked.dc : null;
            return interaction.update(areaScreen(lang, s));
        }
        case 'world': {
            // the menu shows one data center's worlds: picks from the other data centers are kept
            const dc = s.browseDc && a.dcIndex.get(s.browseDc.toLowerCase());
            if (!dc || !hunt.isOpenRegion(dc.region)) return interaction.update(areaScreen(lang, s));
            const others = s.worlds.filter(w => !dc.worlds.includes(w));
            const picked = dc.worlds.filter(w => interaction.values.includes(w));
            s.worlds = others.concat(picked);
            return interaction.update(areaScreen(lang, s));
        }
        case 'next':
            if (!s.regions.length && !s.datacenters.length && !s.worlds.length) return interaction.update(areaScreen(lang, s, t(lang, 'hunt.area.needOne')));
            return interaction.update(whatScreen(lang, s));
        case 'area':
            return interaction.update(areaScreen(lang, s));
        case 'kinds':
            s.kinds = hunt.KINDS.filter(k => interaction.values.includes(k));
            if (!s.expansions.length) s.expansions = ['all'];
            if (!s.fates.length) s.fates = ['all'];
            return interaction.update(whatScreen(lang, s));
        case 'exp': // All picked together with others = All
            s.expansions = hunt.cleanFilter(interaction.values, hunt.EXPANSIONS);
            return interaction.update(whatScreen(lang, s));
        case 'fates':
            s.fates = hunt.cleanFilter(interaction.values, hunt.FATE_KEYS);
            return interaction.update(whatScreen(lang, s));
        case 'what':
            return interaction.update(whatScreen(lang, s));
        case 'post': {
            const problem = whatProblem(lang, s);
            if (problem) return interaction.update(whatScreen(lang, s, problem));
            return interaction.update(postScreen(lang, s));
        }
        case 'channel':
            s.channelId = interaction.values[0] || s.channelId;
            return interaction.update(postScreen(lang, s));
        case 'role': {
            const r = interaction.values[0] || null;
            s.roleId = r && r !== s.guildId ? r : null; // @everyone is not a ping role
            return interaction.update(postScreen(lang, s));
        }
        case 'save':
            return save(interaction, lang, s);
        default:
            return interaction.update(whereScreen(lang, s));
    }
}

async function save(interaction, lang, s) {
    const problem = whatProblem(lang, s);
    if (problem) return interaction.update(whatScreen(lang, s, problem));
    const server = s.scope !== 'me';
    if (server) {
        if (!canManage(interaction)) return interaction.update(postScreen(lang, s, t(lang, 'hunt.noPerm')));
        if (!s.channelId) return interaction.update(postScreen(lang, s, t(lang, 'hunt.what.needChannel')));
        const guild = interaction.guild;
        const channel = guild && (guild.channels.cache.get(s.channelId) || await guild.channels.fetch(s.channelId).catch(() => null));
        const me = guild && guild.members && guild.members.me;
        const perms = channel && me && typeof channel.permissionsFor === 'function' ? channel.permissionsFor(me) : null;
        if (!perms || !perms.has(PermissionFlagsBits.ViewChannel) || !perms.has(PermissionFlagsBits.SendMessages)) {
            return interaction.update(postScreen(lang, s, t(lang, 'hunt.what.channelPerms', { channelId: s.channelId })));
        }
    }
    // a kind that is off saves [] for its filter (like the website)
    const settings = {
        regions: s.regions, datacenters: s.datacenters, worlds: s.worlds, kinds: s.kinds,
        expansions: s.kinds.includes('S') ? s.expansions : [], fates: s.kinds.includes('FATE') ? s.fates : [],
        channelId: s.channelId, roleId: s.roleId
    };
    const lines = [];
    try {
        if (s.scope === 'me' || s.scope === 'both') { await hunt.saveUser(interaction.user.id, settings); lines.push(t(lang, 'hunt.saved.me')); }
        if (server) { await hunt.saveGuild(s.guildId, settings, interaction.user.id); lines.push(t(lang, 'hunt.saved.server', { channelId: s.channelId })); }
    } catch (err) {
        console.error('❌ [HUNT] Could not save hunt settings:', err.message);
        return interaction.update({ content: t(lang, 'hunt.failed'), components: [] });
    }
    lines.push(kindsText(lang, s.kinds, s.expansions, s.fates) + ' · ' + areaText(lang, s));
    if (!hunt.isAvailable()) lines.push('', t(lang, 'hunt.notAvailable'));
    sessions.delete(interaction.user.id);
    return interaction.update({ content: lines.join('\n'), components: [] });
}

module.exports = {
    data: new SlashCommandBuilder()
        .setName('hunt')
        .setDescription(t('en', 'hunt.cmd.description'))
        .setDescriptionLocalizations(discordLocalizations('hunt.cmd.description')),
    execute,
    handleInteraction,
    _sessions: sessions
};
