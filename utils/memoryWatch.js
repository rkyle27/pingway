// Daily memory check (owner 2026-12-12): every day at 6:00 PM JST Pingway writes its memory use to the console, and DMs
// the bot's owner (the Discord application owner) only when memory is higher than 750 MB.
// Nothing is kept between checks: it reads process.memoryUsage() once a day and keeps only the timer for the next check.

const LIMIT_MB = 750;
const JST_HOUR = 18; // 6:00 PM JST = 09:00 UTC

let started = false;

function msUntilNext(now = Date.now()) {
    const d = new Date(now);
    const next = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), JST_HOUR - 9, 0, 0);
    return next > now ? next - now : next + 24 * 60 * 60 * 1000 - now;
}

function reading() {
    const m = process.memoryUsage();
    const mb = (b) => Math.round(b / 1048576);
    return { rss: mb(m.rss), heap: mb(m.heapUsed), uptimeH: (process.uptime() / 3600).toFixed(1) };
}

async function check(client) {
    const r = reading();
    console.log(`🧮 [MEMORY] Daily check: ${r.rss} MB in use (heap ${r.heap} MB), uptime ${r.uptimeH} h.`);
    if (r.rss <= LIMIT_MB) return;
    try {
        const app = await client.application.fetch();
        const owner = app.owner && (app.owner.ownerId ? await client.users.fetch(app.owner.ownerId) : app.owner);
        if (owner) await owner.send(`⚠️ Pingway memory is ${r.rss} MB (over ${LIMIT_MB} MB). Uptime ${r.uptimeH} h.`);
    } catch (e) {
        console.error('🧮 [MEMORY] Could not DM the owner: ' + (e && e.message));
    }
}

function schedule(client) {
    setTimeout(async () => {
        await check(client).catch(() => {});
        schedule(client);
    }, msUntilNext());
}

function start(client) {
    if (started) return;
    started = true;
    schedule(client);
}

module.exports = { start, _test: { msUntilNext, reading, check, LIMIT_MB } };
