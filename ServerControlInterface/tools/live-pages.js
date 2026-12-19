'use strict';
// Opens the plugin's Sessions, Server health and Server log pages in the real Jellyfin tools/live-server.sh started, on desktop and
// phone, with something on them: a second "device" that says it plays Delta, the 60 s film of the shared live media
// (tools/live-media.py's movies, which it runs first: it makes only what is missing), and a library of its own whose
// folder is removed afterwards, so Server health has a missing folder to report. Then it stops that playback from the
// Sessions page and sends a message to everyone, searches, filters and follows the server log, and saves screenshots.
// From the repository root, inside the build lock (CLAUDE.md The lock: live-server.sh starts a server only there):
//   flock -o "$(CDPATH= cd -- "$(git rev-parse --git-common-dir)" >/dev/null && pwd -P)/build.lock" bash -c \
//     'trap "./tools/live-server.sh stop" EXIT;
//     JELLYFIN_LIVE_PLUGINS=ServerControlInterface ./tools/live-server.sh &&
//     node ServerControlInterface/tools/live-pages.js <out-dir>'
// (or every plugin installed, for the check before a release: the same with JELLYFIN_LIVE_PLUGINS left unset)
// Uses the Playwright that comes with the cloud container, and tools/live-media.py (ffmpeg from the PATH) with the same
// JELLYFIN_LIVE_DIR.
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const zlib = require('zlib');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');
const { pluginsToCheck, ourPlugins } = require('../../tools/live-start.js');
const { strip, withoutBom } = require('../../tools/strip.js');

const out = path.resolve(process.argv[2] || 'live-pages');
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
const sleep = ms => new Promise(r => setTimeout(r, ms));

// The API, as a device of its own (so its session is not the browser's).
function auth(device, token) {
    return `MediaBrowser Client="SCI live check", Device="${device}", DeviceId="sci-live-${device.replace(/\W/g, '')}", Version="1.0"` + (token ? `, Token="${token}"` : '');
}
async function api(method, url, { device = 'Test TV', token, body } = {}) {
    const r = await fetch(SERVER + url, { method, headers: { Authorization: auth(device, token), 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined });
    if (!r.ok) { throw new Error(`${method} ${url}: ${r.status} ${await r.text()}`); }
    const text = await r.text();
    return text ? JSON.parse(text) : null;
}

// The shared live media's movies (README, *Checking the plugins in a real Jellyfin*): the files and the Movies library,
// scanned to the end, made or added only when missing; then each item's id by its path under media/.
function liveMovies() {
    execFileSync(path.join(__dirname, '../../tools/live-media.py'), ['--sets', 'movies'], { stdio: ['ignore', 2, 2] });
    return JSON.parse(fs.readFileSync(path.join(LIVE_DIR, 'media', 'items.json'), 'utf8'));
}

// Fills live as it goes (item, token, socket, and the device's received messages), so cleanUp() undoes what was made
// before a step failed.
async function setUp(live) {
    // A next part of the log left by a run cut short (its write time ahead keeps it the newest): it would be today's.
    // Jellyfin never dates its own ahead.
    const logs = path.join(LIVE_DIR, 'log');
    for (const name of fs.existsSync(logs) ? fs.readdirSync(logs) : []) {
        if (/^log_\d{8}_001\.log$/.test(name) && fs.statSync(path.join(logs, name)).mtimeMs > Date.now() + 60000) { fs.rmSync(path.join(logs, name)); }
    }
    const item = liveMovies()['movies/Delta (2023)/Delta (2023).mkv'];
    if (!item) { throw new Error('tools/live-media.py lists no Delta (2023)'); }
    live.item = item;
    // SCI's own: a library whose folder is gone, for Server health.
    const gone = fs.mkdtempSync(path.join(os.tmpdir(), 'sci-live-gone-'));
    const login = await api('POST', '/Users/AuthenticateByName', { body: { Username: 'admin', Pw: PASSWORD } });
    const token = login.AccessToken;
    live.token = token;
    const existing = await api('GET', '/Library/VirtualFolders', { token });
    if (existing.some(f => f.Name === 'SCI Gone')) { await api('DELETE', '/Library/VirtualFolders?name=SCI%20Gone', { token }); }
    try {
        await api('POST', `/Library/VirtualFolders?name=SCI%20Gone&collectionType=movies&refreshLibrary=false`, { token, body: { LibraryOptions: { PathInfos: [{ Path: gone }] } } });
    } finally {
        fs.rmSync(gone, { recursive: true });
    }
    // A second device says it plays Delta, 30 s in: a session with something playing, as a real app's would be (it only
    // says so, and nothing streams, so the film's length only shows on the page). Its WebSocket is how Jellyfin sends
    // it commands, so the check sees the Stop and the messages arrive.
    await api('POST', '/Sessions/Capabilities/Full', { token, body: { PlayableMediaTypes: ['Video'], SupportedCommands: ['DisplayMessage'], SupportsMediaControl: true } });
    const received = live.received = [];
    const socket = live.socket = new WebSocket(`ws://127.0.0.1:8096/socket?ApiKey=${token}&deviceId=sci-live-TestTV`);
    socket.onmessage = e => { try { received.push(JSON.parse(e.data)); } catch { /* not JSON */ } };
    await new Promise((resolve, reject) => { socket.onopen = resolve; socket.onerror = reject; });
    await sleep(1000);
    await api('POST', '/Sessions/Playing', { token, body: { ItemId: item.Id, PositionTicks: 300000000, PlayMethod: 'DirectPlay', CanSeek: true } });
}

// Undoes what setUp() made, as far as it got. Stopped (again) first: a session still playing, as after a run cut short,
// would mark Delta played again at Jellyfin's next automatic progress.
async function cleanUp({ token, item, socket }) {
    if (!token) { return; } // nothing made on the server yet (item is set before token)
    await api('POST', '/Sessions/Playing/Stopped', { token, body: { ItemId: item.Id, PositionTicks: 0 } }).catch(() => null);
    if (socket) { socket.close(); }
    // The shared Movies library stays, for the next check, with Delta unplayed, as live-media.py makes it: played to
    // 40 s of its 60, it is marked played for the administrator (Jellyfin marks a film under MinResumeDurationSeconds
    // played once past MinResumePct: UserDataManager.UpdatePlayState), and would drop out of the home page's Latest.
    const unplayed = await api('DELETE', `/UserPlayedItems/${item.Id}`, { token }).catch(e => e);
    check('Delta put back to unplayed for the next check', unplayed && unplayed.Played === false && !unplayed.PlayCount, unplayed && (unplayed.message || JSON.stringify(unplayed)));
    await api('DELETE', '/Library/VirtualFolders?name=SCI%20Gone', { token }).catch(() => null);
}

async function signIn(page) {
    await page.goto(BASE + '#/login', { waitUntil: 'networkidle' });
    await page.waitForSelector('#txtManualName, .btnManual', { timeout: 30000 });
    if (!(await page.isVisible('#txtManualName'))) { await page.click('.btnManual'); }
    await page.fill('#txtManualName', 'admin');
    await page.fill('#txtManualPassword', PASSWORD);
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

// A file as a browser asks for it (Node's fetch would decompress it out of sight): status, headers, the bytes sent, the
// file. index.html by default.
function getPage(headers, where = '/web/') {
    return new Promise((resolve, reject) => {
        http.get(SERVER + where, { headers }, res => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => {
                const raw = Buffer.concat(chunks);
                const coding = res.headers['content-encoding'] || '';
                const body = coding === 'br' ? zlib.brotliDecompressSync(raw) : coding === 'gzip' ? zlib.gunzipSync(raw) : raw;
                resolve({ status: res.statusCode, headers: res.headers, raw, page: body.toString('utf8') });
            });
        }).on('error', reject);
    });
}

(async () => {
    fs.mkdirSync(out, { recursive: true });
    // Every step, setUp() too, runs inside the clean-up below: a step that throws (the server's answer, a file read)
    // would otherwise leave the test device playing and SCI Gone on the shared live server.
    const live = {};
    let browser;
    try {
        await setUp(live);
        const { token, received } = live;
        // The edited index.html goes out as Jellyfin's own would: Brotli, an ETag, and a 304 on a reload.
        const br = await getPage({ 'Accept-Encoding': 'gzip, deflate, br, zstd' });
        const etag = br.headers.etag || '';
        // Beside other plugins that edit the page, the outermost one's ETag goes out, hashed from the whole page (ours in it).
        // Alone when it is the only one of this repository's plugins active on the server (one not active edits no page).
        const { active } = pluginsToCheck(await api('GET', '/Plugins', { token }), ourPlugins());
        const alone = active.length === 1 && active[0] === 'Server Control Interface';
        check(`page: Brotli, with the script, a weak ${alone ? 'sci-' : 'plugin'} ETag and Vary`, br.status === 200 && br.headers['content-encoding'] === 'br' && /ServerControlInterface\/sci\.js/.test(br.page)
            && (alone ? /^W\/"sci-[0-9a-f]{16}"$/ : /^W\/"[a-z]+-[0-9a-f]{16}"$/).test(etag) && /Accept-Encoding/i.test(br.headers.vary || ''), `${br.status} ${br.headers['content-encoding']} ${etag}`);
        check(`page: ${br.raw.length} bytes sent for ${Buffer.byteLength(br.page)}`, br.raw.length * 3 < Buffer.byteLength(br.page));
        const reload = await getPage({ 'Accept-Encoding': 'gzip, deflate, br, zstd', 'If-None-Match': etag });
        check('page: a reload with its ETag gets a 304, no body', reload.status === 304 && reload.raw.length === 0, `${reload.status} ${reload.raw.length} B`);
        const gz = await getPage({ 'Accept-Encoding': 'gzip' });
        check('page: gzip for a device without Brotli, the same page and ETag', gz.status === 200 && gz.headers['content-encoding'] === 'gzip' && gz.page === br.page && gz.headers.etag === etag, gz.headers['content-encoding']);
        // The page script as devices get it: Brotli, within its budget (ScriptBudgetKb, which the build checks too).
        const budgetKb = +fs.readFileSync(path.join(__dirname, '../tests/Tests/Program.cs'), 'utf8').match(/ScriptBudgetKb = ([\d.]+)/)[1];
        const version = (br.page.match(/ServerControlInterface\/sci\.js\?v=([^&"]+)/) || [])[1];
        // Any v gets the year-long cache: without the page's own, the check below would pass on the wrong address.
        check('script: the page names it with its version', !!version, br.page.match(/<script[^>]*sci\.js[^>]*>/));
        const script = await getPage({ 'Accept-Encoding': 'gzip, deflate, br, zstd' }, '/ServerControlInterface/sci.js?v=' + version);
        check(`script: Brotli, ${script.raw.length} bytes sent for ${Buffer.byteLength(script.page)}, cached for a year`, script.status === 200
            && script.headers['content-encoding'] === 'br' && script.raw.length <= budgetKb * 1024 && /immutable/.test(script.headers['cache-control'] || '')
            && /Accept-Encoding/i.test(script.headers.vary || ''), `${script.status} ${script.headers['content-encoding']} ${script.headers['cache-control']} ${script.headers.vary}`);
        // Stripped by the build (tools/strip.js, as sci.js is marked Strip="true") and compressed once by the plugin
        // (PageScript), not by Jellyfin: what tools/strip.js makes of the source, the same in gzip.
        const source = fs.readFileSync(path.join(__dirname, '../Jellyfin.Plugin.ServerControlInterface/Web/sci.js'), 'utf8');
        const expected = strip(withoutBom(source));
        let differsAt = 0;
        while (differsAt < expected.length && expected[differsAt] === script.page[differsAt]) {
            differsAt++;
        }
        check(`script: stripped (${Buffer.byteLength(script.page)} of ${Buffer.byteLength(source)} bytes), as tools/strip.js leaves it`,
            script.page === expected, `first difference on stripped line ${expected.slice(0, differsAt).split('\n').length}: served ${JSON.stringify(script.page.slice(differsAt, differsAt + 80))}, `
            + `strip() ${JSON.stringify(expected.slice(differsAt, differsAt + 80))}`);
        const gzScript = await getPage({ 'Accept-Encoding': 'gzip' }, '/ServerControlInterface/sci.js?v=' + version);
        check('script: the same in gzip', gzScript.headers['content-encoding'] === 'gzip' && gzScript.page === script.page, gzScript.headers['content-encoding']);
        browser = await chromium.launch();
        for (const [device, options] of DEVICES) {
            const context = await browser.newContext({ ...options, deviceScaleFactor: 2 });
            const page = await context.newPage();
            const errors = [];
            page.on('pageerror', e => errors.push(e.message));
            await signIn(page);

            // The dashboard's menu lists both pages, in the Server section.
            if (device === 'desktop') {
                await page.goto(BASE + '#/dashboard', { waitUntil: 'networkidle' });
                await page.waitForTimeout(1500);
                const menu = await page.locator('a[href*="configurationpage?name=ServerControl"]').allTextContents();
                check('desktop: the dashboard menu has Sessions and Server health', menu.some(t => /Sessions/.test(t)) && menu.some(t => /Server health/.test(t)), menu.join(' | '));
            }

            await page.goto(BASE + '#/configurationpage?name=ServerControlSessions', { waitUntil: 'networkidle' });
            await page.waitForSelector('#SciSessionsPage #sciLoad > div', { timeout: 15000 });
            if (device === 'desktop') { await page.waitForSelector('#SciSessionsPage [data-session]', { timeout: 15000 }); }
            const tiles = await page.locator('#sciLoad').textContent();
            if (device === 'phone') {
                const idleNow = await page.locator('#SciSessionsPage #sciIdle').textContent();
                check('phone: after it stopped, the test device is signed in, not playing', /Test TV/.test(idleNow) && /Nobody is playing/.test(await page.locator('#sciPlaying').textContent()), idleNow);
                await page.screenshot({ path: path.join(out, `${device}-sessions.png`), fullPage: true });
            } else {
                // An idle server's CPU reads "Under 1%" (sessionsPage.html's percent(), between 0 and 1).
                check(`${device}: Sessions shows the load tiles`, /Playing\s*1/.test(tiles) && /Jellyfin CPU\s*(Under 1|\d+)%/.test(tiles) && /Memory free\s*[\d.]+ (GB|MB)/.test(tiles), tiles);
                const playing = await page.locator('#SciSessionsPage #sciPlaying').textContent();
                check(`${device}: the test device plays the film, directly, and takes commands`, !/Takes no commands/.test(playing) && /Test TV/.test(playing) && /Delta/.test(playing) && /0:\d\d of \d+:\d\d/.test(playing) && /Direct play/.test(playing), playing);
                const idle = await page.locator('#SciSessionsPage #sciIdle').textContent();
                check(`${device}: the browser itself is signed in, not playing`, /admin/.test(idle), idle);
                await page.screenshot({ path: path.join(out, `${device}-sessions.png`), fullPage: true });
            }

            if (device === 'desktop') {
                await page.click('[data-stop]');
                await page.fill('[data-stopmessage]', 'Live check: stopping you');
                await page.screenshot({ path: path.join(out, `${device}-sessions-stop.png`) });
                // The test device is not a real app, so it won't stop by itself: the server's command is what is checked.
                const stop = page.waitForResponse(r => /\/Sessions\/[^/]+\/Stop$/.test(new URL(r.url()).pathname), { timeout: 10000 });
                await page.click('[data-stopform] button[type=submit]');
                const answer = await stop;
                check('desktop: Stop playback answers', answer.status() === 204, answer.status());
                await sleep(1000);
                const words = received.filter(m => m.MessageType === 'GeneralCommand' && m.Data && m.Data.Name === 'DisplayMessage').map(m => m.Data.Arguments.Text);
                check('desktop: the device gets the message, then the stop command', words.includes('Live check: stopping you') &&
                    received.some(m => m.MessageType === 'Playstate' && m.Data && m.Data.Command === 'Stop'), JSON.stringify(received.map(m => m.MessageType)));
                await page.fill('#sciMessageText', 'Live check: hello everyone');
                await page.click('#sciMessageForm button[type=submit]');
                await page.waitForFunction(() => /Sent to \d+ device/.test(document.querySelector('#sciMessageResult').textContent), null, { timeout: 10000 });
                check('desktop: Message everyone reaches the devices', /Sent to \d+ devices?/.test(await page.locator('#sciMessageResult').textContent()), await page.locator('#sciMessageResult').textContent());
                await sleep(1000);
                check('desktop: the test device shows it', received.some(m => m.MessageType === 'GeneralCommand' && m.Data && m.Data.Arguments && m.Data.Arguments.Text === 'Live check: hello everyone'));
                // The device stops as told, so the phone sees it signed in and not playing.
                await api('POST', '/Sessions/Playing/Stopped', { token, body: { ItemId: (await api('GET', '/Sessions', { token })).find(x => x.DeviceId === 'sci-live-TestTV').NowPlayingItem.Id, PositionTicks: 400000000 } });
            }

            await page.goto(BASE + '#/configurationpage?name=ServerControlHealth', { waitUntil: 'networkidle' });
            await page.waitForFunction(() => { const v = document.querySelector('#SciHealthPage #sciVerdict'); return v && v.textContent !== 'Checking…'; }, null, { timeout: 30000 });
            const verdict = await page.locator('#SciHealthPage #sciVerdict').textContent();
            const findings = await page.locator('#SciHealthPage #sciFindings').textContent();
            check(`${device}: Server health reports the removed library folder`, /problem/.test(verdict) && /SCI Gone/.test(findings) && /isn't there/.test(findings), verdict + ' / ' + findings);
            const storage = await page.locator('#SciHealthPage #sciStorage').textContent();
            check(`${device}: storage lists the disks with the server's folders`, /Server data/.test(storage) && /\d+(\.\d)? (GB|TB|MB) of/.test(storage) && /Not there/.test(storage), storage.slice(0, 300));
            const server = await page.locator('#SciHealthPage #sciServer').textContent();
            check(`${device}: server facts: version and ffmpeg`, /12\.\d+\.\d+/.test(server) && /ffmpeg/.test(server), server);
            await page.screenshot({ path: path.join(out, `${device}-health.png`), fullPage: true });

            // The health alerts: the look above set them (the check every 5 minutes sets the same), /Status sends them, and
            // the dashboard's pages show them in the corner card until dismissed on this device.
            if (device === 'desktop') {
                const alerts = (await api('GET', '/ServerControlInterface/Status', { token })).Alerts || [];
                check('alerts: /Status has the removed library folder, a problem', alerts.some(a => a.Problem && /SCI Gone/.test(a.Text) && /^missing:/.test(a.Key)),
                    alerts.map(a => a.Key).join(' | '));
                await page.goto(BASE + '#/dashboard', { waitUntil: 'networkidle' });
                const card = await page.waitForFunction(() => { const c = document.getElementById('sciCard'); return c && /Server health/.test(c.textContent); }, null, { timeout: 15000 })
                    .then(() => page.locator('#sciCard').textContent(), () => '');
                check('alerts: the dashboard\'s card says so', /Server health: \d+ problems?/.test(card) && /SCI Gone/.test(card), card);
                await page.screenshot({ path: path.join(out, 'desktop-alerts.png') });
                await page.click('#sciCard [data-sci="alertsSeen"]');
                // After the reload, the device's own /Status answer is read (the dismissed keys pruned against it) before
                // the card is looked for: a fixed wait could look before it.
                const answered = page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/ServerControlInterface/Status'), { timeout: 20000 });
                await page.reload({ waitUntil: 'domcontentloaded' });
                await answered;
                await page.waitForTimeout(500);
                const seen = await page.evaluate(() => Object.keys(JSON.parse(localStorage.getItem('sci-prefs') || '{}').alertsSeen || {}));
                // Dismiss marks the three shown: a fourth (a low disk on the box that runs this, say) may still be there.
                const shown = await page.locator('#sciCard').count() ? await page.locator('#sciCard').textContent() : '';
                check('alerts: dismissed, not back after a reload, and still kept as dismissed', !/SCI Gone/.test(shown) && seen.some(k => /^missing:/.test(k)),
                    `${shown} / ${seen.join(' | ')}`);
            }

            // Server log: the newest entries of today's log; search and the level filter go to the server; following
            // shows a failed sign-in as it comes in.
            await page.goto(BASE + '#/configurationpage?name=ServerControlLog', { waitUntil: 'networkidle' });
            await page.waitForFunction(() => document.querySelectorAll('#SciLogPage #sciEntries tbody tr').length > 0, null, { timeout: 20000 });
            const file = await page.locator('#SciLogPage #sciFile').inputValue();
            check(`${device}: Server log opens today's log`, /^log_\d{8}\.log$/.test(file) && /^Today/.test(await page.locator('#SciLogPage #sciFile option:checked').textContent()), file);
            // "The newest 200 entries", or all of them in a log shorter than a page (a new day's, a new server's).
            check(`${device}: newest entries, with time and level`, /^(The newest )?\d+ entries/.test(await page.locator('#SciLogPage #sciSummary').textContent()) &&
                /\d\d:\d\d:\d\d/.test(await page.locator('#SciLogPage #sciEntries tbody tr').first().textContent()));
            await page.fill('#SciLogPage #sciSearch', 'Jellyfin version');
            await page.press('#SciLogPage #sciSearch', 'Enter');
            await page.waitForFunction(() => /matching/.test(document.querySelector('#SciLogPage #sciSummary').textContent), null, { timeout: 10000 });
            check(`${device}: search finds the startup line`, /Jellyfin version: "?12\./.test(await page.locator('#SciLogPage #sciEntries').textContent()), await page.locator('#SciLogPage #sciSummary').textContent());
            await page.fill('#SciLogPage #sciSearch', '');
            await page.press('#SciLogPage #sciSearch', 'Enter');
            await page.selectOption('#SciLogPage #sciLevel', 'Warning');
            await page.waitForFunction(() => /warnings and errors/.test(document.querySelector('#SciLogPage #sciSummary').textContent), null, { timeout: 10000 });
            const levels = await page.locator('#SciLogPage #sciEntries tbody tr td:nth-child(2)').allTextContents();
            check(`${device}: Warnings and errors shows only those`, levels.every(l => /Warning|Error|Fatal/.test(l)), levels.slice(0, 5).join(','));
            await page.screenshot({ path: path.join(out, `${device}-log.png`) });
            if (device === 'desktop') {
                await page.selectOption('#SciLogPage #sciLevel', '');
                await page.waitForFunction(() => /^(The newest )?\d+ entries/.test(document.querySelector('#SciLogPage #sciSummary').textContent), null, { timeout: 10000 });
                await page.locator('#SciLogPage label:has(#sciFollow)').click();
                await sleep(2500);
                await fetch(SERVER + '/Users/AuthenticateByName', { method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: auth('Log check') },
                    body: JSON.stringify({ Username: 'sci-nobody', Pw: 'wrong' }) });
                const came = await page.waitForFunction(() => [...document.querySelectorAll('#SciLogPage #sciEntries tbody tr.sciNew')].some(r => /sci-nobody/.test(r.textContent)), null, { timeout: 15000 }).then(() => true, () => false);
                check('desktop: following shows a failed sign-in as it comes in, marked', came, (await page.locator('#SciLogPage #sciEntries tbody tr').first().textContent()).slice(0, 200));
                await page.screenshot({ path: path.join(out, 'desktop-log-follow.png') });
                // The next part of today's log begins (as when a day's file reaches its size limit): each follow answer
                // names the newest log, so following moves on to it at the next follow. Its write time a day ahead keeps
                // it the newest while Jellyfin goes on writing its own file; it is removed straight after.
                const part = file.replace(/\.log$/, '_001.log');
                const partPath = path.join(LIVE_DIR, 'log', part);
                try {
                    fs.writeFileSync(partPath, `[${new Date().toISOString().replace('T', ' ').slice(0, 23)} +00:00] [INF] [1] Main: SCI live check: the next part\n`);
                    const ahead = new Date(Date.now() + 86400000);
                    fs.utimesSync(partPath, ahead, ahead);
                    const movedAt = Date.now();
                    const moved = await page.waitForFunction(p => document.querySelector('#SciLogPage #sciFile').value === p &&
                        /the next part/.test(document.querySelector('#SciLogPage #sciEntries').textContent), part, { timeout: 10000 }).then(() => true, () => false);
                    const took = Date.now() - movedAt;
                    check('desktop: following moves on to the next part of the log within a follow or two (4 s)', moved && took <= 4000 &&
                        await page.locator('#SciLogPage #sciFollow').isChecked(), `${moved} after ${took} ms, shown ${await page.locator('#SciLogPage #sciFile').inputValue()}`);
                } finally {
                    fs.rmSync(partPath, { force: true }); // first: a page that fails below doesn't leave it
                    if (await page.locator('#SciLogPage #sciFollow').isChecked()) { await page.locator('#SciLogPage label:has(#sciFollow)').click(); }
                }
            }
            check(`${device}: no page errors`, errors.length === 0, errors.join(' | '));
            await context.close();
        }
    } finally {
        try {
            await browser?.close();
        } finally {
            await cleanUp(live);
        }
    }
    console.log(failed ? `\n${failed} failed` : '\nall passed');
    process.exit(failed ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
