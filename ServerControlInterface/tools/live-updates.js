'use strict';
// The Updates page and the sidebar in the real Jellyfin tools/live-server.sh started, on desktop and phone: SCI's pages
// beneath Dashboard, opened from there, placed again when the window crosses a phone's width; then an update installed
// from the page. For that it installs an older Home Load Probe from this repository's own published manifest (so it
// needs GitHub and repo.jellyfin.org), beside a repository that doesn't exist, and updates it with Update…, a restart
// pending until the end. Last, an install that takes its time, from a repository of its own on this machine: the page,
// opened again meanwhile, still says it is installing. It puts the repositories back and removes the plugin. With a Home
// Load Probe installed already (every plugin installed, before a release), the update is left out: an older one over it
// would load both at the next start, and removing it afterwards would remove the one that was there.
// From the repository root, inside the build lock (CLAUDE.md The lock: live-server.sh starts a server only there):
//   flock -o "$(tools/lock-path.sh)" bash -c \
//     'trap "./tools/live-server.sh stop" EXIT;
//     JELLYFIN_LIVE_PLUGINS=ServerControlInterface ./tools/live-server.sh &&
//     node ServerControlInterface/tools/live-updates.js <out-dir>'
const fs = require('fs');
const http = require('http');
const path = require('path');
const { chromium } = require('playwright');
const { BASE, PASSWORD, DEVICES, check, finish, apiAs, signIn } = require('./live-common.js');

const out = path.resolve(process.argv[2] || 'live-updates');
const { api } = apiAs('Updates check');
const MANIFEST = 'https://raw.githubusercontent.com/makemeifyoucan/jellyfin-plugins/main/manifest.json';
const GONE = 'https://raw.githubusercontent.com/makemeifyoucan/jellyfin-plugins/main/no-such-manifest.json';
const PROBE = 'Home Load Probe';
const OWN = ['Sessions', 'Server health', 'Server log', 'Updates', 'Settings backups'];
const FAILED = /unexpected null reference/i; // jellyfin-web's own Scroller, leaving the home page

// What the sidebar shows, section by section, and which of it is selected.
function sidebar() {
    const shown = links => [...document.querySelectorAll(links)].filter(a => a.offsetParent).map(a => a.querySelector('.MuiListItemText-root').textContent);
    return { server: shown('ul[aria-labelledby="server-subheader"] a'), plugins: shown('ul[aria-labelledby="plugins-subheader"] a'), selected: shown('.MuiDrawer-root a.Mui-selected') };
}

async function placed(page) {
    await page.waitForFunction(() => document.querySelectorAll('#sciMenu a').length === 5, null, { timeout: 15000 }).catch(() => null);
    return page.evaluate(sidebar);
}

function beneath(menu) {
    return menu.server.slice(0, OWN.length + 2).join() === ['Dashboard', ...OWN, 'General'].join() && !menu.plugins.some(t => OWN.includes(t)) && menu.plugins.includes('Server Control Interface');
}

async function checked(page) {
    await page.waitForFunction(() => { const v = document.querySelector('#SciUpdatesPage #sciVerdict'); return v && v.textContent !== 'Checking…'; }, null, { timeout: 30000 });
}

async function openUpdates(page) {
    await page.goto(BASE + '#/configurationpage?name=ServerControlUpdates', { waitUntil: 'networkidle' });
    await checked(page);
}

async function sidebarChecks(page, device) {
    await page.goto(BASE + '#/dashboard', { waitUntil: 'networkidle' });
    const opener = page.locator('.dashboard-appBar button').first();
    if (device === 'phone') { await placed(page); await opener.click(); await page.waitForTimeout(500); }
    let menu = await placed(page);
    check(`${device}: SCI's pages beneath Dashboard, its settings under Plugins`, beneath(menu), JSON.stringify(menu));
    await page.screenshot({ path: path.join(out, `${device}-sidebar.png`) });
    await page.locator('#sciMenu a', { hasText: 'Server health' }).click();
    await page.waitForSelector('#SciHealthPage #sciVerdict', { timeout: 15000 });
    check(`${device}: Server health opens from there`, /ServerControlHealth/.test(page.url()), page.url());
    if (device === 'phone') {
        await page.waitForTimeout(500);
        check('phone: opening a page closes the sidebar', !(await page.locator('#sciMenu').isVisible()));
        return;
    }
    menu = await page.evaluate(sidebar);
    check('desktop: the open page is the one selected', menu.selected.join() === 'Server health', menu.selected.join());
    const size = page.viewportSize();
    await page.setViewportSize({ width: 500, height: 800 });
    await page.waitForTimeout(500);
    await page.setViewportSize(size);
    await page.waitForTimeout(500);
    menu = await placed(page);
    check('desktop: narrowed to a phone\'s width and back, still there', beneath(menu), JSON.stringify(menu));
}

async function updateChecks(page, device) {
    await openUpdates(page);
    const facts = await page.locator('#sciJellyfin').textContent();
    check(`${device}: Jellyfin's version and the newest`, /Running12\.\d/.test(facts) && /Newest\d+\.\d+/.test(facts), facts);
    const findings = await page.locator('#SciUpdatesPage #sciFindings').textContent();
    check(`${device}: the repository that doesn't exist is named`, /"No such repository" couldn't be read/.test(findings), findings);
    const row = page.locator('#sciPlugins tbody tr', { hasText: PROBE }).first();
    if (device === 'phone') {
        check('phone: the plugin updated waits for a restart', /Waiting for a restart/.test(await row.textContent()), await row.textContent());
        const wide = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
        check('phone: the page fits the screen', wide <= 0, wide);
        await page.screenshot({ path: path.join(out, 'phone-updates.png'), fullPage: true });
        return;
    }
    check('desktop: the older plugin has an update, from its repository', /From Will/.test(await row.textContent()), await row.textContent());
    await row.locator('summary').click();
    await page.screenshot({ path: path.join(out, 'desktop-updates.png'), fullPage: true });
    await row.locator('[data-update]').click();
    await page.screenshot({ path: path.join(out, 'desktop-updates-form.png'), fullPage: true });
    await page.click('[data-updateform] button[type=submit]');
    await page.waitForFunction(() => !/^Installing/.test(document.querySelector('#sciResult').textContent), null, { timeout: 60000 });
    const result = await page.locator('#sciResult').textContent();
    check('desktop: Install update installs it, and says so', /^Home Load Probe [\d.]+ is installed\. It takes effect/.test(result), result);
    await page.screenshot({ path: path.join(out, 'desktop-updates-installed.png'), fullPage: true });
    await page.click('#sciRestart');
    await page.waitForSelector('.sciDialog', { timeout: 10000 });
    // It opens at once, and lists the plugins once the server has answered.
    await page.waitForFunction(name => document.querySelector('.sciDialog').textContent.includes(name), PROBE, { timeout: 10000 }).catch(() => {});
    const dialog = await page.locator('.sciDialog').textContent();
    check('desktop: Restart… opens the dialog, which lists the plugin just updated', dialog.includes(PROBE), dialog);
    await page.keyboard.press('Escape');
}

// A version whose download waits until it is let go, and is then no zip: installing until Jellyfin gives up on it.
async function slowChecks(page, token, probe) {
    let letGo, asked, own;
    const held = new Promise(r => { letGo = r; });
    const downloading = new Promise(r => { asked = r; });
    const server = http.createServer(async (req, res) => {
        if (/zip$/.test(req.url)) { asked(); await held; res.end('not a zip'); return; }
        const slow = { version: '99.0.0.0', changelog: 'Slow', targetAbi: '12.0.0.0', sourceUrl: own + '/slow.zip', checksum: '0'.repeat(32), timestamp: '2026-12-22T00:00:00Z' };
        res.setHeader('Content-Type', 'application/json');
        res.end(JSON.stringify([{ ...probe, versions: [slow] }]));
    });
    await new Promise(r => { server.listen(0, '127.0.0.1', r); });
    own = 'http://127.0.0.1:' + server.address().port;
    try {
        await api('POST', '/Repositories', { token, body: [{ Name: 'Slow', Url: own + '/manifest.json', Enabled: true }] });
        const button = page.locator('#sciPlugins tbody tr', { hasText: PROBE }).first().locator('[data-update]');
        await page.click('#sciCheck');
        await checked(page);
        await button.click();
        await page.click('[data-updateform] button[type=submit]');
        await Promise.race([downloading, page.waitForTimeout(20000)]);
        await page.reload({ waitUntil: 'domcontentloaded' });
        await checked(page);
        check('desktop: opened again while Jellyfin installs, the page still says so', await button.textContent() === 'Installing…' && await button.isDisabled(), await button.textContent());
        letGo();
        await page.waitForTimeout(1500);
        await page.click('#sciCheck');
        await checked(page);
        check('desktop: the install failed, it can be tried again', await button.textContent() === 'Update…' && await button.isEnabled(), await button.textContent());
    } finally {
        letGo();
        server.close();
    }
}

(async () => {
    fs.mkdirSync(out, { recursive: true });
    const token = (await api('POST', '/Users/AuthenticateByName', { body: { Username: 'admin', Pw: PASSWORD } })).AccessToken;
    const before = await api('GET', '/Repositories', { token });
    const there = (await api('GET', '/Plugins', { token })).some(p => p.Name === PROBE);
    if (there) { console.log(`${PROBE} is installed already: the update isn't checked`); }
    let browser;
    try {
        await api('POST', '/Repositories', { token, body: [{ Name: 'Will', Url: MANIFEST, Enabled: true }, { Name: 'No such repository', Url: GONE, Enabled: true }] });
        const probe = (await api('GET', '/Packages', { token })).find(p => p.name === PROBE);
        if (!there) { await api('POST', `/Packages/Installed/${encodeURIComponent(PROBE)}?version=${probe.versions[1].version}`, { token }); }
        browser = await chromium.launch();
        for (const [device, options] of DEVICES) {
            const context = await browser.newContext({ ...options, deviceScaleFactor: 2 });
            const page = await context.newPage();
            const errors = [];
            page.on('pageerror', e => { if (!FAILED.test(e.message)) { errors.push(e.message); } });
            await signIn(page);
            await sidebarChecks(page, device);
            if (!there) { await updateChecks(page, device); }
            check(`${device}: no page errors`, errors.length === 0, errors.join(' | '));
            await context.close();
        }
        const page = await (await browser.newContext(DEVICES[0][1])).newPage();
        await signIn(page);
        await openUpdates(page);
        await slowChecks(page, token, probe);
    } catch (e) {
        check('ran to its end', false, e.stack);
    } finally {
        if (browser) { await browser.close(); }
        await api('POST', '/Repositories', { token, body: before }).catch(e => check('repositories put back', false, e.message));
        for (const p of (await api('GET', '/Plugins', { token })).filter(x => !there && x.Name === PROBE)) {
            await api('DELETE', `/Plugins/${p.Id}/${p.Version}`, { token }).catch(e => check('Home Load Probe removed', false, e.message));
        }
    }
    finish();
})();
