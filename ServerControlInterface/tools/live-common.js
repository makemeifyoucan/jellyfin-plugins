'use strict';
// What the plugin's live tools share (live-pages.js, live-updates.js, live-backups.js, live-restart.js, live-maintenance.js, maintenance.js): the server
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
const sleep = ms => new Promise(r => setTimeout(r, ms));

// The API, as a device of its own (so its session is not the browser's). raw() answers whatever came; api() throws on a
// failure and answers the JSON, or null for an empty body. Each tool names its own default device.
function auth(device, token) {
    return `MediaBrowser Client="SCI live check", Device="${device}", DeviceId="sci-live-${device.replace(/\W/g, '')}", Version="1.0"` + (token ? `, Token="${token}"` : '');
}
function apiAs(defaultDevice) {
    const raw = (method, url, { device = defaultDevice, token, body } = {}) =>
        fetch(SERVER + url, { method, headers: { Authorization: auth(device, token), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    async function api(method, url, opts = {}) {
        const r = await raw(method, url, opts);
        if (!r.ok) { throw new Error(`${method} ${url}: ${r.status} ${await r.text()}`); }
        const text = await r.text();
        return text ? JSON.parse(text) : null;
    }
    return { raw, api };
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

module.exports = { SERVER, BASE, PASSWORD, LIVE_DIR, DEVICES, check, finish, sleep, auth, apiAs, liveMovies, signIn };
