'use strict';
// The Settings backups page in the real Jellyfin tools/live-server.sh started: a copy when Back up now is pressed, by the
// daily task when a setting changed (and none when nothing did), before a plugin is installed and as Jellyfin restarts,
// each with what changed; a copy downloaded and its files compared with the server's; one deleted; the page on a desktop
// and a phone. It installs an older Home Load Probe from this repository's published manifest (so it needs GitHub), unless
// one is installed already, and puts the settings and repositories back. Its copies stay, but the one it deletes.
// From the repository root, inside the build lock (CLAUDE.md The lock: live-server.sh starts a server only there):
//   flock -o "$(tools/lock-path.sh)" bash -c \
//     'trap "./tools/live-server.sh stop" EXIT;
//     JELLYFIN_LIVE_PLUGINS=ServerControlInterface ./tools/live-server.sh &&
//     node ServerControlInterface/tools/live-backups.js <out-dir>'
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');
const { BASE, PASSWORD, LIVE_DIR, DEVICES, check, finish, sleep, apiAs, signIn } = require('./live-common.js');

const out = path.resolve(process.argv[2] || 'live-backups');
const { raw, api } = apiAs('Backups check');
const MANIFEST = 'https://raw.githubusercontent.com/makemeifyoucan/jellyfin-plugins/main/manifest.json';
const PROBE = 'Home Load Probe';
const FOLDER = path.join(LIVE_DIR, 'data/data/ServerControlInterface/settings-backups');
const FAILED = /unexpected null reference/i; // jellyfin-web's own Scroller, leaving the home page

let token;
const copies = async () => (await api('GET', '/ServerControlInterface/Backups', { token })).Copies;
const told = c => `${c.Kind} ${c.What || ''} [${c.Changed}] ${c.Versions.map(v => v.Name)}`;

// A setting changed and saved as the dashboard does: Jellyfin's quick-connect switch, or a number of threads.
async function change(name, edit) {
    const url = '/System/Configuration' + (name ? '/' + name : '');
    const settings = await api('GET', url, { token });
    edit(settings);
    await api('POST', url, { token, body: settings });
}

async function runTask() {
    const task = (await api('GET', '/ScheduledTasks', { token })).find(t => t.Key === 'ServerControlSettingsBackup');
    if (!task) { throw new Error('no settings backup task'); }
    await api('POST', '/ScheduledTasks/Running/' + task.Id, { token });
    for (let i = 0; i < 60; i++) {
        await sleep(250);
        const now = await api('GET', '/ScheduledTasks/' + task.Id, { token });
        if (now.State === 'Idle' && now.LastExecutionResult) { return now.LastExecutionResult.Status; }
    }
    return 'still running';
}

async function serverChecks(there) {
    for (const [method, url] of [['GET', ''], ['POST', ''], ['GET', '/x/File'], ['DELETE', '/x']]) {
        const r = await raw(method, '/ServerControlInterface/Backups' + url);
        check(`${method} Backups${url} without signing in is refused`, r.status === 401, r.status);
    }
    await change('encoding', s => { s.EncodingThreadCount = 3; });
    let status = await runTask();
    let list = await copies();
    check('the daily task: a copy, as Transcoding changed', status === 'Completed' && list[0].Kind === 'daily' && list[0].Changed.join() === 'Transcoding', status + ' ' + told(list[0]));
    const was = list.length;
    status = await runTask();
    check('the daily task again, nothing changed: no copy', status === 'Completed' && (await copies()).length === was, status);

    if (!there) {
        await change('encoding', s => { s.EncodingThreadCount = 2; });
        const probe = (await api('GET', '/Packages', { token })).find(p => p.name === PROBE);
        const version = probe.versions[1].version;
        await api('POST', `/Packages/Installed/${encodeURIComponent(PROBE)}?version=${version}`, { token });
        list = await copies();
        check('before a plugin is installed, whoever asks: a copy that names it', list.length === was + 1 && list[0].Kind === 'install' && list[0].What === `${PROBE} ${version}` && list[0].Changed.join() === 'Transcoding', told(list[0]));
    }

    await change('', s => { s.QuickConnectAvailable = !s.QuickConnectAvailable; });
    const boot = (await api('GET', '/ServerControlInterface/Status', { token })).BootId;
    await api('POST', '/System/Restart', { token });
    for (let i = 0; i < 120; i++) {
        await sleep(500);
        const s = await api('GET', '/ServerControlInterface/Status', { token }).catch(() => null);
        if (s && s.BootId !== boot) { break; }
    }
    list = await copies();
    check('as Jellyfin restarts: a copy, General changed', list[0].Kind === 'stop' && list[0].Changed.join() === 'General', told(list[0]));
    check('only Jellyfin\'s own account can read the copies', (fs.statSync(FOLDER).mode & 0o77) === 0 && fs.readdirSync(FOLDER).every(f => (fs.statSync(path.join(FOLDER, f)).mode & 0o77) === 0));
}

// What a zip holds, each file's text by its name.
function unzip(file) {
    return JSON.parse(execFileSync('python3', ['-I', '-c', 'import json,sys,zipfile\nz=zipfile.ZipFile(sys.argv[1])\nprint(json.dumps({n:z.read(n).decode("utf-8-sig") for n in z.namelist()}))', file], { maxBuffer: 1 << 26 }));
}

async function pageChecks(page, device, there) {
    await page.goto(BASE + '#/configurationpage?name=ServerControlBackups', { waitUntil: 'networkidle' });
    await page.waitForSelector('#sciCopies table', { timeout: 15000 });
    const result = page.locator('#SciBackupsPage #sciResult');
    if (device === 'phone') {
        const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        check('phone: the page fits the screen', wide <= 0, wide);
        await page.screenshot({ path: path.join(out, 'phone-backups.png'), fullPage: true });
        await page.locator('[data-delete]').first().click();
        await page.screenshot({ path: path.join(out, 'phone-backups-delete.png') });
        return;
    }
    const before = await page.locator('[data-delete]').count();
    await page.click('#sciMake');
    await page.waitForFunction(n => document.querySelectorAll('#sciCopies [data-delete]').length === n + 1, before, { timeout: 15000 });
    const first = page.locator('#sciCopies tbody tr').first();
    const changed = there ? /Nothing/ : /Home Load Probe [\d.]+ is new/; // the restart loaded it
    check('desktop: Back up now: a copy at the top, by admin, with what changed since the one before', /By admin/.test(await first.textContent()) && changed.test(await first.textContent()) && /^Copied/.test(await result.textContent()), await first.textContent());
    await page.screenshot({ path: path.join(out, 'desktop-backups.png'), fullPage: true });

    const [download] = await Promise.all([page.waitForEvent('download', { timeout: 15000 }), first.locator('[data-download]').click()]);
    const file = path.join(out, 'copy.zip');
    await download.saveAs(file);
    const files = unzip(file);
    const onDisk = name => fs.readFileSync(path.join(LIVE_DIR, 'data', name), 'utf8').replace(/^\uFEFF/, '');
    const names = Object.keys(files).filter(n => n !== 'settings-backup.json');
    check('desktop: Download saves the zip, with Jellyfin\'s settings as they are on the server', /^settings-.*-hand\.zip$/.test(download.suggestedFilename()) && names.includes('config/system.xml') && names.includes('config/encoding.xml') && names.every(n => files[n] === onDisk(n)), names.join(' '));
    fs.unlinkSync(file); // it may hold settings that are nobody else's business

    await first.locator('[data-delete]').click();
    await page.screenshot({ path: path.join(out, 'desktop-backups-delete.png'), fullPage: true });
    await page.click('[data-deleteform] button[type=submit]');
    await page.waitForFunction(n => document.querySelectorAll('#sciCopies [data-delete]').length === n, before, { timeout: 15000 });
    check('desktop: Delete copy deletes it, and says so', /^Deleted the copy made/.test(await result.textContent()), await result.textContent());
}

(async () => {
    fs.mkdirSync(out, { recursive: true });
    token = (await api('POST', '/Users/AuthenticateByName', { body: { Username: 'admin', Pw: PASSWORD } })).AccessToken;
    const [repositories, encoding, system, plugins] = await Promise.all(['/Repositories', '/System/Configuration/encoding', '/System/Configuration', '/Plugins'].map(url => api('GET', url, { token })));
    const there = plugins.some(p => p.Name === PROBE);
    if (there) { console.log(`${PROBE} is installed already: the copy before an install isn't checked`); }
    let browser;
    try {
        await api('POST', '/Repositories', { token, body: [{ Name: 'Will', Url: MANIFEST, Enabled: true }] });
        await api('POST', '/ServerControlInterface/Backups', { token }); // what the next ones are compared with
        await serverChecks(there);
        browser = await chromium.launch();
        for (const [device, options] of DEVICES) {
            const context = await browser.newContext({ ...options, deviceScaleFactor: 2 });
            const page = await context.newPage();
            const errors = [];
            page.on('pageerror', e => { if (!FAILED.test(e.message)) { errors.push(e.message); } });
            await signIn(page);
            await pageChecks(page, device, there);
            check(`${device}: no page errors`, errors.length === 0, errors.join(' | '));
            await context.close();
        }
    } catch (e) {
        check('ran to its end', false, e.stack);
    } finally {
        if (browser) { await browser.close(); }
        for (const [url, body] of [['/Repositories', repositories], ['/System/Configuration/encoding', encoding], ['/System/Configuration', system]]) {
            await api('POST', url, { token, body }).catch(e => check(url + ' put back', false, e.message));
        }
        for (const p of (await api('GET', '/Plugins', { token })).filter(x => !there && x.Name === PROBE)) {
            await api('DELETE', `/Plugins/${p.Id}/${p.Version}`, { token }).catch(e => check('Home Load Probe removed', false, e.message));
        }
    }
    finish();
})();
