'use strict';
// Maintenance mode in the real Jellyfin tools/live-server.sh started, with a real viewer (a user who isn't an
// administrator, made here) next to the administrator:
// - the administrator turns it on from the settings page (stopping playback), sees it in the corner, and turns it off there;
// - the server refuses the viewer's sign-in and requests, but not the web client's files or the administrator's;
// - the viewer's open page shows the maintenance screen, and returns where it was, still signed in, once it's off;
// - the sign-in page says so; it stays on through a restart; the activity log records it;
// - "finish": a device playing may finish that item, and is kept out once it plays another;
// - "now": a playing device gets the message and the stop command.
// The devices say they play Alpha and Bravo, two films of the shared live media (tools/live-media.py's movies, which it
// runs first: it makes only what is missing); nothing streams, so the films' length doesn't matter.
// From the repository root, inside the build lock (CLAUDE.md The lock: live-server.sh starts a server only there):
//   flock -o "$(CDPATH= cd -- "$(git rev-parse --git-common-dir)" >/dev/null && pwd -P)/build.lock" bash -c \
//     'trap "./tools/live-server.sh stop" EXIT;
//     JELLYFIN_LIVE_PLUGINS=ServerControlInterface ./tools/live-server.sh &&
//     node ServerControlInterface/tools/live-maintenance.js <out-dir>'
// Uses the Playwright that comes with the cloud container, and tools/live-media.py (ffmpeg from the PATH) with the same
// JELLYFIN_LIVE_DIR.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');

const out = path.resolve(process.argv[2] || 'live-maintenance');
const SERVER = 'http://127.0.0.1:8096';
const BASE = SERVER + '/web/';
const PASSWORD = process.env.JELLYFIN_LIVE_PASSWORD || 'live-test';
const VIEWER = 'viewer', VIEWER_PASSWORD = 'viewer-pass';
const MESSAGE = 'Live check: moving the disks, back soon.';

let failed = 0;
function check(name, ok, detail) {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : ' (' + detail + ')'}`);
    failed += ok ? 0 : 1;
}
const sleep = ms => new Promise(r => setTimeout(r, ms));

function auth(device, token) {
    return `MediaBrowser Client="SCI live check", Device="${device}", DeviceId="sci-live-${device.replace(/\W/g, '')}", Version="1.0"` + (token ? `, Token="${token}"` : '');
}
async function raw(method, url, { device = 'Check', token, body } = {}) {
    return fetch(SERVER + url, { method, headers: { Authorization: auth(device, token), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
}
async function api(method, url, opts = {}) {
    const r = await raw(method, url, opts);
    if (!r.ok) { throw new Error(`${method} ${url}: ${r.status} ${await r.text()}`); }
    const text = await r.text();
    return text ? JSON.parse(text) : null;
}
const signIn = (name, pw, device) => api('POST', '/Users/AuthenticateByName', { device, body: { Username: name, Pw: pw } }).then(r => r.AccessToken);

// A device that says it plays an item, with the live connection Jellyfin sends commands over.
async function player(token, device) {
    await api('POST', '/Sessions/Capabilities/Full', { device, token, body: { PlayableMediaTypes: ['Video'], SupportedCommands: ['DisplayMessage'], SupportsMediaControl: true } });
    const received = [];
    const socket = new WebSocket(`ws://127.0.0.1:8096/socket?ApiKey=${token}&deviceId=sci-live-${device.replace(/\W/g, '')}`);
    socket.onmessage = e => { try { received.push(JSON.parse(e.data)); } catch { /* not JSON */ } };
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    await sleep(500);
    return { received, socket, play: item => api('POST', '/Sessions/Playing', { device, token, body: { ItemId: item, PositionTicks: 100000000, PlayMethod: 'DirectPlay', CanSeek: true } }) };
}

// The shared live media's movies (README, *Checking the plugins in a real Jellyfin*): the files and the Movies library,
// scanned to the end, made or added only when missing; then each item's id by its path under media/.
function liveMovies() {
    execFileSync(path.join(__dirname, '../../tools/live-media.py'), ['--sets', 'movies'], { stdio: ['ignore', 2, 2] });
    const dir = path.resolve(process.env.JELLYFIN_LIVE_DIR || '/tmp/jellyfin-live');
    return JSON.parse(fs.readFileSync(path.join(dir, 'media', 'items.json'), 'utf8'));
}

async function setUp(admin) {
    const users = await api('GET', '/Users', { token: admin });
    let viewer = users.find(u => u.Name === VIEWER);
    if (!viewer) {
        viewer = await api('POST', '/Users/New', { token: admin, body: { Name: VIEWER, Password: VIEWER_PASSWORD } });
    }
    const movies = liveMovies();
    const items = ['Alpha (2020)/Alpha (2020).mp4', 'Bravo (2021)/Bravo (2021).mp4'].map(file => {
        const item = movies['movies/' + file];
        if (!item) { throw new Error('tools/live-media.py lists no ' + file); }
        return item.Id;
    });
    return { items };
}

async function browserSignIn(page, name, pw) {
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

(async () => {
    fs.mkdirSync(out, { recursive: true });
    const admin = await signIn('admin', PASSWORD, 'Check');
    await api('DELETE', '/ServerControlInterface/Maintenance', { token: admin });
    const { items } = await setUp(admin);
    const browser = await chromium.launch();
    const errors = [];
    try {
        // The viewer, signed in on a phone before maintenance starts, on the home page.
        const viewerContext = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 });
        const viewerPage = await viewerContext.newPage();
        viewerPage.on('pageerror', e => errors.push('viewer: ' + e.message + ' ' + String(e.stack || '').split('\n').slice(0, 4).join(' / ')));
        await browserSignIn(viewerPage, VIEWER, VIEWER_PASSWORD);
        await viewerPage.waitForTimeout(1500);
        // The same viewer on a computer, for Sign in as an administrator.
        const deskContext = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
        const deskPage = await deskContext.newPage();
        deskPage.on('pageerror', e => errors.push('viewer: ' + e.message + ' ' + String(e.stack || '').split('\n').slice(0, 4).join(' / ')));
        await browserSignIn(deskPage, VIEWER, VIEWER_PASSWORD);
        const viewerToken = await signIn(VIEWER, VIEWER_PASSWORD, 'Viewer TV');
        const tv = await player(viewerToken, 'Viewer TV');
        await tv.play(items[0]);

        // The administrator turns it on from the settings page: "now" stops the viewer's TV.
        const adminContext = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });
        const adminPage = await adminContext.newPage();
        adminPage.on('pageerror', e => errors.push('admin: ' + e.message + ' ' + String(e.stack || '').split('\n').slice(0, 4).join(' / ')));
        await browserSignIn(adminPage, 'admin', PASSWORD);
        await adminPage.goto(BASE + '#/configurationpage?name=' + encodeURIComponent('Server Control Interface'), { waitUntil: 'networkidle' });
        await adminPage.waitForSelector('#sciMaintForm:not(.hide)', { timeout: 15000 });
        check('admin: maintenance mode is off, with the form', /Off\./.test(await adminPage.locator('#sciMaint').textContent()));
        await adminPage.fill('#sciMaintMessage', MESSAGE);
        await adminPage.screenshot({ path: path.join(out, 'admin-settings-off.png'), fullPage: true });
        await adminPage.click('#sciMaintForm button[type=submit]');
        await adminPage.waitForFunction(() => /^On since/.test(document.querySelector('#sciMaint').textContent), null, { timeout: 15000 });
        const state = await adminPage.locator('#sciMaint').textContent();
        check('admin: the settings page says it is on, by admin, with the message', /On since .*by admin: only administrators can use Jellyfin/.test(state) && state.includes(MESSAGE), state);
        await adminPage.waitForSelector('#sciCard >> text=Maintenance mode is on', { timeout: 10000 });
        check('admin: the corner card says so', /Only administrators can use Jellyfin/.test(await adminPage.locator('#sciCard').textContent()));
        await adminPage.screenshot({ path: path.join(out, 'admin-settings-on.png'), fullPage: true });
        await sleep(1000);
        const words = tv.received.filter(m => m.MessageType === 'GeneralCommand' && m.Data && m.Data.Name === 'DisplayMessage').map(m => m.Data.Arguments.Text);
        check('now: the playing viewer gets the message and the stop command', words.includes(MESSAGE) && tv.received.some(m => m.MessageType === 'Playstate' && m.Data && m.Data.Command === 'Stop'),
            JSON.stringify(tv.received.map(m => m.MessageType)));

        // The server: the viewer is refused, the way a parental schedule refuses; others aren't.
        const signInRefused = await raw('POST', '/Users/AuthenticateByName', { device: 'Fresh', body: { Username: VIEWER, Pw: VIEWER_PASSWORD } });
        check('server: the viewer\'s sign-in is refused (403, marked)', signInRefused.status === 403 && signInRefused.headers.get('x-sci-maintenance') === '1', signInRefused.status);
        const adminAgain = await raw('POST', '/Users/AuthenticateByName', { device: 'Fresh admin', body: { Username: 'admin', Pw: PASSWORD } });
        check('server: an administrator still signs in', adminAgain.status === 200, adminAgain.status);
        const me = await raw('GET', '/UserViews', { device: 'Viewer TV', token: viewerToken });
        check('server: the viewer\'s requests are refused as ParentalControl, with the message', me.status === 403 && me.headers.get('x-application-error-code') === 'ParentalControl' &&
            (await me.text()) === MESSAGE, me.status);
        const stream = await fetch(`${SERVER}/Videos/${items[0]}/stream?static=true&ApiKey=${viewerToken}`, { method: 'HEAD' });
        check('server: a stream with the token in its address is refused too', stream.status === 403, stream.status);
        const adminMe = await raw('GET', '/UserViews', { token: admin });
        check('server: the administrator\'s requests pass', adminMe.status === 200, adminMe.status);
        const open = await Promise.all(['/web/', '/System/Info/Public', '/ServerControlInterface/Maintenance'].map(u => raw('GET', u, { device: 'Viewer TV', token: viewerToken })));
        check('server: the web client, public info and the maintenance state still answer the viewer', open.every(r => r.status === 200), open.map(r => r.status).join(','));

        // The viewer's open page: the next request shows the maintenance screen.
        await viewerPage.reload({ waitUntil: 'domcontentloaded' }).catch(() => null);
        await viewerPage.waitForSelector('#sciMaintenance', { timeout: 20000 });
        await viewerPage.waitForFunction(m => document.querySelector('#sciMaintenance').textContent.includes(m), MESSAGE, { timeout: 15000 });
        const screen = await viewerPage.locator('#sciMaintenance').textContent();
        check('viewer: the maintenance screen, with the message', /Jellyfin is down for maintenance/.test(screen) && /carries on by itself/.test(screen), screen);
        await viewerPage.screenshot({ path: path.join(out, 'viewer-maintenance.png') });

        // Sign in as an administrator, from the search page: the sign-in page, and the screen doesn't come back for the
        // viewer's requests still on their way.
        await deskPage.goto(BASE + '#/search', { waitUntil: 'domcontentloaded' }).catch(() => null);
        await deskPage.reload({ waitUntil: 'domcontentloaded' }).catch(() => null);
        await deskPage.waitForSelector('#sciMaintenance', { timeout: 20000 });
        await deskPage.click('#sciMaintenance [data-act="admin"]');
        await deskPage.waitForURL(/#\/login/, { timeout: 10000 }).catch(() => null);
        await deskPage.waitForTimeout(3000);
        check('viewer: Sign in as an administrator goes to the sign-in page, and the screen stays away',
            /#\/login/.test(deskPage.url()) && await deskPage.locator('#sciMaintenance').count() === 0, deskPage.url());
        await deskPage.screenshot({ path: path.join(out, 'viewer-sign-in-as-admin.png') });
        await deskContext.close();

        // A device that isn't signed in: the sign-in page says so.
        const freshContext = await browser.newContext({ viewport: { width: 1280, height: 800 }, deviceScaleFactor: 2 });
        const fresh = await freshContext.newPage();
        await fresh.goto(BASE + '#/login', { waitUntil: 'networkidle' });
        await fresh.waitForSelector('#sciCard >> text=Down for maintenance', { timeout: 15000 });
        check('sign-in page: says it is down for maintenance, administrators only', /Only administrators can sign in/.test(await fresh.locator('#sciCard').textContent()));
        await fresh.screenshot({ path: path.join(out, 'signin-notice.png') });
        await freshContext.close();

        // It stays on through a restart.
        const before = (await api('GET', '/ServerControlInterface/Ping')).bootId;
        await api('POST', '/System/Restart', { token: admin });
        let after = before;
        for (let i = 0; i < 60 && after === before; i++) {
            await sleep(1000);
            after = await api('GET', '/ServerControlInterface/Ping').then(p => p.ready ? p.bootId : before, () => before);
        }
        const kept = await api('GET', '/ServerControlInterface/Maintenance');
        check('restart: back, and maintenance mode is still on', after !== before && kept.On === true && kept.Message === MESSAGE, JSON.stringify(kept));
        await sleep(2000);
        check('restart: the viewer still sees the screen', await viewerPage.locator('#sciMaintenance').count() === 1);

        // The administrator turns it off from the corner card; the viewer's page returns, signed in.
        // Its page followed the restart: the card's report comes first; closing it shows maintenance mode again.
        await adminPage.goto(BASE + '#/dashboard', { waitUntil: 'networkidle' });
        const done = adminPage.locator('#sciCard [data-sci="done"], #sciCard [data-sci="hide"]');
        if (await done.count() && !/Maintenance mode is on/.test(await adminPage.locator('#sciCard').textContent())) {
            await done.first().click();
        }
        await adminPage.waitForSelector('#sciCard >> text=Maintenance mode is on', { timeout: 15000 });
        await adminPage.screenshot({ path: path.join(out, 'admin-corner.png') });
        await adminPage.click('#sciCard [data-sci="maintOff"]');
        await adminPage.waitForSelector('#sciCard >> text=Maintenance mode is on', { state: 'detached', timeout: 10000 });
        check('admin: Turn off in the corner turns it off', (await api('GET', '/ServerControlInterface/Maintenance')).On === false);
        await viewerPage.waitForSelector('#sciMaintenance', { state: 'detached', timeout: 30000 });
        await viewerPage.waitForTimeout(3000);
        check('viewer: back where it was, still signed in', /#\/home/.test(viewerPage.url()) && await viewerPage.locator('#txtManualPassword:visible').count() === 0, viewerPage.url());
        await viewerPage.screenshot({ path: path.join(out, 'viewer-back.png') });
        const log = await api('GET', '/System/ActivityLog/Entries?limit=20', { token: admin });
        check('activity log: on and off recorded', log.Items.some(e => /Maintenance mode on, by admin/.test(e.Name)) && log.Items.some(e => /Maintenance mode off, by admin/.test(e.Name)));

        // "finish": a playing viewer may finish that item; the next item is refused.
        const viewer2 = await signIn(VIEWER, VIEWER_PASSWORD, 'Viewer Box');
        const box = await player(viewer2, 'Viewer Box');
        await box.play(items[0]);
        await sleep(500);
        await api('POST', '/ServerControlInterface/Maintenance', { token: admin, body: { Message: MESSAGE, Mode: 'finish', Hours: 1 } });
        const finishing = await raw('GET', '/UserViews', { device: 'Viewer Box', token: viewer2 });
        const status = await api('GET', '/ServerControlInterface/Status', { token: admin });
        check('finish: the playing device still gets in, and is named', finishing.status === 200 && status.Maintenance.Finishing.some(f => /viewer on Viewer Box/.test(f)) && !!status.Maintenance.UntilUtc,
            finishing.status + ' ' + JSON.stringify(status.Maintenance));
        const told = box.received.filter(m => m.MessageType === 'GeneralCommand' && m.Data && m.Data.Name === 'DisplayMessage').map(m => m.Data.Arguments.Text);
        check('finish: told it may finish, not stopped', told.some(t => /You can finish what you're watching/.test(t)) && !box.received.some(m => m.MessageType === 'Playstate'), JSON.stringify(told));
        await box.play(items[1]);
        await sleep(6500);
        const next = await raw('GET', '/UserViews', { device: 'Viewer Box', token: viewer2 });
        check('finish: on another item, it is kept out', next.status === 403, next.status);
        await api('DELETE', '/ServerControlInterface/Maintenance', { token: admin });
        box.socket.close();
        tv.socket.close();
        // jellyfin-web's legacy client rejects a refused request with its Response, uncaught, as it does for a parental
        // schedule's refusal: expected on the viewer's page (behind the screen), and nothing else.
        const unexpected = errors.filter(e => !/^viewer: Response\s*$/.test(e));
        check('no page errors but jellyfin-web\'s refused requests on the viewer\'s page', unexpected.length === 0, unexpected.join(' | '));
    } finally {
        await browser.close();
        await api('DELETE', '/ServerControlInterface/Maintenance', { token: admin }).catch(() => null);
    }
    console.log(failed ? `\n${failed} failed` : '\nall passed');
    process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
