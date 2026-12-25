'use strict';
// The Settings backups page in the real Jellyfin tools/live-server.sh started: a copy when Back up now is pressed, by the
// daily task when a setting changed (and none when nothing did), before a plugin is installed and as Jellyfin restarts,
// each with what changed; a copy downloaded and its files compared with the server's; one deleted; the downloaded one
// uploaded again, and refused when it is there already, damaged or too large; the page on a desktop and a phone. It installs an older Home Load Probe from this repository's published manifest (so it needs GitHub), unless
// one is installed already, and puts the settings and repositories back. Its copies stay, but the one it deletes.
// From the repository root, inside the build lock (CLAUDE.md The lock: live-server.sh starts a server only there):
//   flock -o "$(tools/lock-path.sh)" bash -c \
//     'trap "./tools/live-server.sh stop" EXIT;
//     JELLYFIN_LIVE_PLUGINS=ServerControlInterface ./tools/live-server.sh &&
//     node ServerControlInterface/tools/live-backups.js <out-dir>'
const fs = require('fs');
const http = require('http');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');
const {
    SERVER, LIVE_DIR, DEVICES, auth, check, finish, sleep, apiAs, adminToken, restarted, MANIFEST, PROBE, probes, installOlderProbe, removeProbe, pageErrors, openBackups, signIn
} = require('./live-common.js');

const out = path.resolve(process.argv[2] || 'live-backups');
const { raw, api } = apiAs('Backups check');
const FOLDER = path.join(LIVE_DIR, 'data/data/ServerControlInterface/settings-backups');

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
    for (const [method, url] of [['GET', ''], ['POST', ''], ['GET', '/x/File'], ['DELETE', '/x'], ['POST', '/Upload']]) {
        const r = await raw(method, '/ServerControlInterface/Backups' + url);
        check(`${method} Backups${url} without signing in is refused`, r.status === 401, r.status);
    }
    await change('encoding', s => { s.EncodingThreadCount = 3; });
    let status = await runTask();
    let list = await copies();
    check('the daily task: a copy, as Transcoding changed', status === 'Completed' && list[0].Kind === 'daily' && list[0].Changed.join() === 'Transcoding', status + ' ' + told(list[0]));
    const was = list[0].Id; // not their number: an old one goes as a new one comes
    status = await runTask();
    check('the daily task again, nothing changed: no copy', status === 'Completed' && (await copies())[0].Id === was, status);

    if (!there) {
        await change('encoding', s => { s.EncodingThreadCount = 2; });
        const { version } = await installOlderProbe(api, token);
        list = await copies();
        check('before a plugin is installed, whoever asks: a copy that names it', list[0].Id !== was && list[0].Kind === 'install' && list[0].What === `${PROBE} ${version}` && list[0].Changed.join() === 'Transcoding', told(list[0]));
    }

    await change('', s => { s.QuickConnectAvailable = !s.QuickConnectAvailable; });
    const back = await restarted(api, token);
    list = await copies();
    check('as Jellyfin restarts: a copy, General changed', back && list[0].Kind === 'stop' && list[0].Changed.join() === 'General', told(list[0]));
    check('only Jellyfin\'s own account can read the copies', (fs.statSync(FOLDER).mode & 0o77) === 0 && fs.readdirSync(FOLDER).every(f => (fs.statSync(path.join(FOLDER, f)).mode & 0o77) === 0));
}

// The answer to a body of so many bytes sent to Upload, its length given or not: its status, and why it wasn't taken.
function uploaded(bytes, length) {
    return new Promise((resolve, reject) => {
        const headers = { Authorization: auth('Backups check', token), 'Content-Type': 'application/zip', ...(length ? { 'Content-Length': bytes } : {}) };
        const sent = http.request(SERVER + '/ServerControlInterface/Backups/Upload', { method: 'POST', headers }, async r => {
            let text = '';
            for await (const part of r) { text += part; }
            resolve(r.statusCode + ' ' + text);
        });
        sent.on('error', reject);
        sent.on('socket', s => s.on('error', () => {})); // answered before it had it all, the server hangs up on the rest
        for (let left = bytes; left > 0; left -= 1e6) { sent.write('A'.repeat(Math.min(left, 1e6))); }
        sent.end();
    });
}

async function largeChecks() {
    const before = (await copies()).length;
    for (const [megabytes, length] of [[29, true], [29, false], [31, true], [31, false]]) { // Jellyfin's web server takes 30
        const said = await uploaded(megabytes * 1e6, length).catch(e => 'no answer: ' + e.message);
        check(`${megabytes} MB uploaded, ${length ? 'its' : 'no'} length given: too large`, /^413 .*"Why":"large"/.test(said), said);
    }
    check('none of them kept', (await copies()).length === before);
}

// What a zip holds, each file's text by its name.
function unzip(file) {
    return JSON.parse(execFileSync('python3', ['-I', '-c', 'import json,sys,zipfile\nz=zipfile.ZipFile(sys.argv[1])\nprint(json.dumps({n:z.read(n).decode("utf-8-sig") for n in z.namelist()}))', file], { maxBuffer: 1 << 26 }));
}

async function pageChecks(page, device, there) {
    await openBackups(page);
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

    await first.locator('[data-delete]').click();
    await page.screenshot({ path: path.join(out, 'desktop-backups-delete.png'), fullPage: true });
    await page.click('[data-deleteform] button[type=submit]');
    await page.waitForFunction(n => document.querySelectorAll('#sciCopies [data-delete]').length === n, before, { timeout: 15000 });
    check('desktop: Delete copy deletes it, and says so', /^Deleted the copy made/.test(await result.textContent()), await result.textContent());
    await uploadChecks(page, file, before);
    fs.unlinkSync(file); // it may hold settings that are nobody else's business
}

// The copy downloaded, and deleted since, uploaded through the browser's file picker.
async function uploadChecks(page, file, before) {
    const result = page.locator('#SciBackupsPage #sciResult'), first = page.locator('#sciCopies tbody tr').first();
    const upload = async chosen => {
        const [picker] = await Promise.all([page.waitForEvent('filechooser'), page.click('#sciUpload')]);
        await picker.setFiles(chosen);
        await page.waitForFunction(() => !document.querySelector('#sciUpload').disabled && document.querySelector('#sciResult').textContent, null, { timeout: 15000 });
        return result.textContent();
    };
    let said = await upload({ name: 'cut.zip', mimeType: 'application/zip', buffer: fs.readFileSync(file).subarray(0, 3000) });
    check('desktop: Upload of a copy cut short: not taken, and why', /^That isn't a settings copy/.test(said) && await page.locator('[data-delete]').count() === before, said);
    said = await upload(file);
    const line = await first.textContent();
    check('desktop: Upload a copy: at the top, by admin, not compared', /^Uploaded/.test(said) && /Uploaded by admin/.test(line) && /Put back… shows what differs/.test(line) && await page.locator('[data-delete]').count() === before + 1, said + ' ' + line);
    await page.screenshot({ path: path.join(out, 'desktop-backups-upload.png'), fullPage: true });
    said = await upload(file);
    check('desktop: the same copy again: here already', /^That copy is already here: the one made /.test(said) && await page.locator('[data-delete]').count() === before + 1, said);
    await first.locator('[data-putback]').click();
    const form = await page.locator('[data-putbackform]').textContent();
    check('desktop: Put back… of it lists its parts', /^Put back from the copy made/.test(form) && /General/.test(form) && /Same as now/.test(form), form);
    await page.click('[data-putbackform] [data-keep]');
    await first.locator('[data-delete]').click();
    await page.click('[data-deleteform] button[type=submit]');
    await page.waitForFunction(n => document.querySelectorAll('#sciCopies [data-delete]').length === n, before, { timeout: 15000 });
}

(async () => {
    fs.mkdirSync(out, { recursive: true });
    token = await adminToken(api);
    const [repositories, encoding, system] = await Promise.all(['/Repositories', '/System/Configuration/encoding', '/System/Configuration'].map(url => api('GET', url, { token })));
    const there = (await probes(api, token)).length > 0;
    if (there) { console.log(`${PROBE} is installed already: the copy before an install isn't checked`); }
    let browser;
    try {
        await api('POST', '/Repositories', { token, body: [{ Name: 'Test repository', Url: MANIFEST, Enabled: true }] });
        await api('POST', '/ServerControlInterface/Backups', { token }); // what the next ones are compared with
        await serverChecks(there);
        await largeChecks();
        browser = await chromium.launch();
        for (const [device, options] of DEVICES) {
            const context = await browser.newContext({ ...options, deviceScaleFactor: 2 });
            const page = await context.newPage();
            const errors = pageErrors(page);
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
        if (!there) { await removeProbe(api, token); }
    }
    finish();
})();
