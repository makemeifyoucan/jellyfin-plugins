'use strict';
// Putting settings back in the real Jellyfin tools/live-server.sh started: a Jellyfin setting, another plugin's (TMDb,
// which comes with Jellyfin) and a library's are changed after a copy, then put back from the Settings backups page and
// Restart… there (Jellyfin's own restart, in the same process). They are changed again and asked back once more; the
// second part, --after, runs once live-server.sh has stopped the server with SIGTERM, as docker stop does, and started it
// again. Each part reads the settings through Jellyfin's own API. The settings end as they were, a failed run's too (one
// cut short before it could, by the next run); the copies stay. From the repository root, inside
// the build lock (CLAUDE.md The lock):
//   flock -o "$(tools/lock-path.sh)" bash -c \
//     'trap "./tools/live-server.sh stop" EXIT; export JELLYFIN_LIVE_PLUGINS=ServerControlInterface;
//     ./tools/live-server.sh && node ServerControlInterface/tools/live-putback.js <out-dir> &&
//     ./tools/live-server.sh && node ServerControlInterface/tools/live-putback.js <out-dir> --after'
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { LIVE_DIR, DEVICES, check, failures, finish, apiAs, adminToken, restarted, pageErrors, openBackups, liveMovies, signIn, sleep } = require('./live-common.js');

const out = path.resolve(process.argv[2] || 'live-putback');
const after = process.argv.includes('--after');
const { raw, api } = apiAs('Putting back check');
const TMDB = 'b8715ed1-6c47-4528-9ad3-f72deb539cd4';
const LIBRARY = 'Movies';
const PARTS = ['General', 'Library ' + LIBRARY, 'TMDb'];
const [WAS, SINCE] = ['as copied', 'changed since'];

let token;
const library = async () => (await api('GET', '/Library/VirtualFolders', { token })).find(l => l.Name === LIBRARY);

// The three settings, read and written as the dashboard does: words of the check's own in fields that hold text.
async function read() {
    const [system, tmdb, movies] = await Promise.all([api('GET', '/System/Configuration', { token }), api('GET', `/Plugins/${TMDB}/Configuration`, { token }), library()]);
    return { name: system.ServerName, tmdb: tmdb.TmdbApiKey, library: movies.LibraryOptions.SeasonZeroDisplayName };
}
async function write(to) {
    const system = await api('GET', '/System/Configuration', { token });
    await api('POST', '/System/Configuration', { token, body: { ...system, ServerName: to.name } });
    const tmdb = await api('GET', `/Plugins/${TMDB}/Configuration`, { token });
    await api('POST', `/Plugins/${TMDB}/Configuration`, { token, body: { ...tmdb, TmdbApiKey: to.tmdb } });
    const movies = await library();
    await api('POST', '/Library/VirtualFolders/LibraryOptions', { token, body: { Id: movies.ItemId, LibraryOptions: { ...movies.LibraryOptions, SeasonZeroDisplayName: to.library } } });
}
// The settings as they were, beside the data they belong to, until they are so again; and nothing left waiting.
const KEPT = path.join(LIVE_DIR, 'data', 'sci-putback.json');
async function restore() {
    await forget();
    if (fs.existsSync(KEPT)) {
        await write(JSON.parse(fs.readFileSync(KEPT, 'utf8')));
        fs.unlinkSync(KEPT);
    }
}
const all = words => ({ name: words, tmdb: words, library: words });
const report = () => api('GET', '/ServerControlInterface/Backups', { token });
async function forget() {
    const p = (await report()).PutBack;
    if (p) { await api('DELETE', `/ServerControlInterface/Backups/PutBack/${p.Id}?done=${!!p.DoneUtc}`, { token }); }
}
const told = p => (p ? `${p.DoneUtc ? 'done' : p.Missed ? 'missed' : 'waits'}: ${p.Files.map(f => `${f.Part} ${f.State} ${f.Why || ''}`).join(', ')}` : 'none');

// Asks for the three parts of a copy, without the page.
async function ask(id) {
    const { Parts } = await api('GET', `/ServerControlInterface/Backups/${id}/Parts`, { token });
    await api('POST', `/ServerControlInterface/Backups/${id}/PutBack`, { token, body: Parts.filter(p => PARTS.includes(p.Name)).flatMap(p => p.Files) });
}

async function checkBack(how) {
    const now = await read();
    // Once the plugin has looked whether they are still so: nothing of Jellyfin's own writes over them as it starts.
    for (let i = 0; i < 40 && !((await report()).PutBack || {}).Checked; i++) { await sleep(250); }
    const { Copies, PutBack } = await report();
    check(`${how}: Jellyfin runs with the settings put back: its own, a plugin's and a library's`, Object.values(now).every(v => v === WAS), JSON.stringify(now));
    check(`${how}: all three reported as back, looked at since the start`, PutBack && PutBack.DoneUtc && PutBack.Checked && PutBack.Files.length === 3 && PutBack.Files.every(f => f.State === 'back'), told(PutBack));
    check(`${how}: a copy of the settings as they were was made first`, Copies[0].Kind === 'putback', Copies[0].Kind);
}

// The form on a phone, looked at alone; then the whole way on a desktop.
async function throughThePage(browser) {
    for (const [device, options] of [...DEVICES].reverse()) {
        const context = await browser.newContext({ ...options, deviceScaleFactor: 2 });
        const page = await context.newPage();
        const errors = pageErrors(page);
        await signIn(page);
        await openBackups(page);
        await page.locator('[data-putback]').first().click();
        const form = page.locator('[data-putbackform]');
        await form.waitFor({ timeout: 15000 });
        const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        check(`${device}: the form fits the screen, nothing ticked`, wide <= 0 && await form.locator('input:checked').count() === 0, wide);
        await page.screenshot({ path: path.join(out, `${device}-putback-form.png`), fullPage: true });
        if (device === 'desktop') { await restartFromThePage(page, form); }
        check(`${device}: no page errors`, errors.length === 0, errors.join(' | '));
        await context.close();
    }
}

async function restartFromThePage(page, form) {
    const text = await form.textContent();
    const changed = await form.locator('.checkboxContainer', { hasText: 'Changed since' }).locator('label').allTextContents();
    check('desktop: the three parts changed are marked so, no other; the database engine\'s can\'t be put back', changed.map(t => t.trim()).join() === PARTS.join() && /Can't be put back: Database engine/.test(text), changed.join() + ' / ' + text);
    for (const part of PARTS) { await form.locator('label', { hasText: part }).click(); }
    await form.locator('button[type=submit]').click();
    await page.waitForSelector('#sciWaiting:not(.hide)', { timeout: 15000 });
    const now = await read();
    check('desktop: asked for, it waits and says so, and nothing has changed yet', /^Waiting for a restart: General, Library Movies, TMDb, from the copy/.test(await page.textContent('#sciWaitingText')) && Object.values(now).every(v => v === SINCE), JSON.stringify(now));
    await page.screenshot({ path: path.join(out, 'desktop-putback-waiting.png'), fullPage: true });
    await page.click('#sciRestart');
    await page.locator('.sciDialog').waitFor({ timeout: 5000 });
    check('desktop: Restart… and Restart now in the dialog: Jellyfin is back within a minute', await restarted(api, token, () => page.locator('.sciDialog [data-act="go"]').click()));
    await checkBack('Jellyfin\'s own restart');
    // The page reloads itself once Jellyfin is back (the plugin's setting, on by default).
    const said = await page.waitForFunction(() => /^Put back .*: General, Library Movies, TMDb, from the copy/.test((document.querySelector('#sciWaitingText') || {}).textContent), null, { timeout: 30000, polling: 250 }).then(() => true, () => false);
    check('desktop: the page, open all along, says what was put back', said, await page.textContent('#sciWaitingText'));
    await page.screenshot({ path: path.join(out, 'desktop-putback-done.png'), fullPage: true });
}

async function first() {
    for (const [method, url] of [['GET', '/x/Parts'], ['POST', '/x/PutBack'], ['DELETE', '/PutBack/x?done=true']]) {
        const r = await raw(method, '/ServerControlInterface/Backups' + url);
        check(`${method} Backups${url} without signing in is refused`, r.status === 401, r.status);
    }
    liveMovies();
    await restore(); // what an earlier run left
    fs.writeFileSync(KEPT, JSON.stringify(await read()));
    await write(all(WAS));
    const id = (await api('POST', '/ServerControlInterface/Backups', { token })).Copies[0].Id;
    await write(all(SINCE));
    const browser = await chromium.launch();
    try {
        await throughThePage(browser);
    } finally {
        await browser.close();
    }
    await write(all(SINCE));
    await ask(id);
    check('asked again, for the next stop', !(await report()).PutBack.DoneUtc);
}

(async () => {
    fs.mkdirSync(out, { recursive: true });
    token = await adminToken(api);
    try {
        if (after) {
            await checkBack('SIGTERM');
        } else {
            await first();
        }
    } catch (e) {
        check('ran to its end', false, e.stack);
    }
    if (after || failures()) { // a failure: no second part follows
        await restore().catch(e => check('the settings put back as they were', false, e.message));
    }
    finish();
})();
