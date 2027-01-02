'use strict';
// What the plugin's live tools share (live-pages.js, live-updates.js, live-backups.js, live-putback.js, live-restart.js, live-playback.js, live-maintenance.js, maintenance.js): the server
// tools/live-server.sh started, its checks' output, its API as a device of its own, the shared live media's movies,
// and signing in through the real web client.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const SERVER = 'http://127.0.0.1:8096';
const BASE = SERVER + '/web/';
const PASSWORD = process.env.JELLYFIN_LIVE_PASSWORD || 'live-test';
const LIVE_DIR = path.resolve(process.env.JELLYFIN_LIVE_DIR || '/tmp/jellyfin-live');
const DEVICES = [
    ['desktop', { viewport: { width: 1440, height: 900 } }],
    ['phone', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }]
];

let failed = 0;
function check(name, ok, detail) {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : ' (' + detail + ')'}`);
    failed += ok ? 0 : 1;
}
// The run's end: how many checks failed, and the exit status.
function finish() {
    console.log(failed ? `\n${failed} failed` : '\nall passed');
    process.exit(failed ? 1 : 0);
}
const failures = () => failed;
const sleep = ms => new Promise(r => setTimeout(r, ms));

// The API, as a device of its own (so its session is not the browser's). raw() answers whatever came; api() throws on a
// failure and answers the JSON, or null for an empty body. Each tool names its own default device.
function auth(device, token, client = 'SCI live check') {
    return `MediaBrowser Client="${client}", Device="${device}", DeviceId="sci-live-${device.replace(/\W/g, '')}", Version="1.0"` + (token ? `, Token="${token}"` : '');
}
function apiAs(defaultDevice) {
    const raw = (method, url, { device = defaultDevice, token, body, client } = {}) =>
        fetch(SERVER + url, { method, headers: { Authorization: auth(device, token, client), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    async function api(method, url, opts = {}) {
        const r = await raw(method, url, opts);
        if (!r.ok) { throw new Error(`${method} ${url}: ${r.status} ${await r.text()}`); }
        const text = await r.text();
        return text ? JSON.parse(text) : null;
    }
    return { raw, api };
}

const adminToken = api => api('POST', '/Users/AuthenticateByName', { body: { Username: 'admin', Pw: PASSWORD } }).then(r => r.AccessToken);

// Has Jellyfin restarted (asked through its API, or as given) and waits until it answers again: whether it did, within a minute.
async function restarted(api, token, ask = () => api('POST', '/System/Restart', { token })) {
    const before = (await api('GET', '/ServerControlInterface/Ping')).bootId;
    await ask();
    for (let i = 0; i < 120; i++) {
        await sleep(500);
        if (await api('GET', '/ServerControlInterface/Ping').then(p => p.ready && p.bootId !== before, () => false)) { return true; }
    }
    return false;
}

// Home Load Probe as this repository's published manifest has it, for the checks that install a plugin: an older version
// than the newest, removed again whatever version it is by then.
const MANIFEST = 'https://raw.githubusercontent.com/makemeifyoucan/jellyfin-plugins/main/manifest.json';
const PROBE = 'Home Load Probe';
const probes = async (api, token) => (await api('GET', '/Plugins', { token })).filter(p => p.Name === PROBE);
async function installOlderProbe(api, token) {
    const probe = (await api('GET', '/Packages', { token })).find(p => p.name === PROBE);
    const version = probe.versions[1].version;
    await api('POST', `/Packages/Installed/${encodeURIComponent(PROBE)}?version=${version}`, { token });
    return { probe, version };
}
async function removeProbe(api, token) {
    for (const p of await probes(api, token)) {
        await api('DELETE', `/Plugins/${p.Id}/${p.Version}`, { token }).catch(e => check('Home Load Probe removed', false, e.message));
    }
}

// A page's errors from now on, but for jellyfin-web's own Scroller's, leaving the home page.
function pageErrors(page) {
    const errors = [];
    page.on('pageerror', e => { if (!/unexpected null reference/i.test(e.message)) { errors.push(e.message); } });
    return errors;
}

// The Settings backups page, its copies listed.
async function openBackups(page) {
    await page.goto(BASE + '#/configurationpage?name=ServerControlBackups', { waitUntil: 'networkidle' });
    await page.waitForSelector('#sciCopies table', { timeout: 15000 });
}

// The shared live media's movies (README, *Checking the plugins in a real Jellyfin*): the files and the Movies library,
// scanned to the end, made or added only when missing; then each item's id by its path under media/.
function liveMovies() {
    execFileSync(path.join(__dirname, '../../tools/live-media.py'), ['--sets', 'movies'], { stdio: ['ignore', 2, 2] });
    return JSON.parse(fs.readFileSync(path.join(LIVE_DIR, 'media', 'items.json'), 'utf8'));
}

// Signs a browser page in, the administrator by default, and waits on the home screen.
async function signIn(page, name = 'admin', pw = PASSWORD) {
    await page.goto(BASE + '#/login', { waitUntil: 'networkidle' });
    await page.waitForSelector('#txtManualName, .btnManual', { timeout: 30000 });
    if (!(await page.isVisible('#txtManualName'))) { await page.click('.btnManual'); }
    await page.fill('#txtManualName', name);
    await page.fill('#txtManualPassword', pw);
    // The home screen loads the user's libraries once for jellyfin-web's toolbar and its older library menu together.
    // Leaving it while that request runs cancels it, and the menu, which doesn't catch, reports "Uncaught
    // CancelledError" (jellyfin-web's own, as tools/live-pages.js says): so the request is let finish first.
    const libraries = page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/UserViews'), { timeout: 30000 })
        .then(r => r.finished()).catch(() => null);
    await page.click('.manualLoginForm button[type=submit]');
    await page.waitForURL(/#\/home/, { timeout: 30000 });
    await libraries;
    await page.waitForTimeout(500);
}

module.exports = {
    SERVER, BASE, PASSWORD, LIVE_DIR, DEVICES, check, failures, finish, sleep, auth, apiAs, adminToken, restarted, MANIFEST, PROBE, probes, installOlderProbe, removeProbe, pageErrors, openBackups, liveMovies, signIn
};
