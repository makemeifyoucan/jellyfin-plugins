'use strict';
// The dashboard's Shut down button in the server tools/live-server.sh started, the way an administrator would use it.
// The phone first: the plugin's shut-down form opens instead of Jellyfin's "Are you sure?", Cancel leaves the server
// up, and Restart instead opens the Restart dialog, whose Now restarts it (the card reaches Back). Then the desktop
// shuts it down: the card says Jellyfin has stopped, and the server's process ends. A server can shut down only once
// per start, so the second part, --after, runs once live-server.sh has started it again: the settings page's Recent
// restarts lists the shutdown, asked by admin. From the repository root, inside the build lock (CLAUDE.md The lock):
//   flock -o "$(tools/lock-path.sh)" bash -c \
//     'trap "./tools/live-server.sh stop" EXIT; export JELLYFIN_LIVE_PLUGINS=ServerControlInterface;
//     ./tools/live-server.sh && node ServerControlInterface/tools/live-shutdown.js <out-dir> &&
//     ./tools/live-server.sh && node ServerControlInterface/tools/live-shutdown.js <out-dir> --after'
// The cloud container isn't a container to the plugin (no /.dockerenv), so the form says Jellyfin stays stopped
// unless a service manager starts it; the container's words are tests/js/sci.test.js's and a device's to check.
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { BASE, SERVER, DEVICES, check, finish, signIn, sleep } = require('./live-common.js');

const out = path.resolve(process.argv[2] || 'live-shutdown');
const after = process.argv.includes('--after');

// The dashboard with the plugin's script ready, signed in as the administrator, and its Shut down button.
async function dashboard(page) {
    await signIn(page);
    await page.goto(BASE + '#/dashboard', { waitUntil: 'networkidle' });
    const button = page.locator('button:has(svg[data-testid="PowerSettingsNewIcon"])');
    await button.waitFor({ timeout: 30000 });
    await page.waitForFunction(() => window.ServerControlInterface && window.ServerControlInterface.state().admin === true, null, { timeout: 15000 });
    return button;
}

// Opens the form from the button: the plugin's, not Jellyfin's confirm, once the server has said what is happening.
async function openForm(page, device, button) {
    await button.click();
    const dialog = page.locator('.sciDialog');
    await dialog.waitFor({ timeout: 5000 });
    const jellyfinConfirm = await page.locator('.MuiDialog-root').count();
    check(`${device}: the Shut down button opens the plugin's form, not Jellyfin's confirm`,
        jellyfinConfirm === 0 && await dialog.locator('#sciDialogTitle').textContent() === 'Shut down Jellyfin', `${jellyfinConfirm} MUI dialogs`);
    await page.waitForFunction(() => /service manager|Docker/.test(document.querySelector('.sciDialog').textContent), null, { timeout: 10000 });
    return dialog;
}

async function phone(browser, options) {
    const context = await browser.newContext({ ...options, deviceScaleFactor: 2 });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const button = await dashboard(page);
    let dialog = await openForm(page, 'phone', button);
    await page.screenshot({ path: path.join(out, 'phone-1-form.png') });
    const text = await dialog.textContent();
    check('phone: says what follows, outside a container', /Unless a service manager starts it again, it stays stopped/.test(text), text);
    check('phone: Cancel has the focus', await page.evaluate(() => document.activeElement && document.activeElement.getAttribute('data-act') === 'cancel'));
    await dialog.locator('[data-act="cancel"]').click();
    await sleep(1500);
    const up = await fetch(SERVER + '/System/Info/Public').then(r => r.ok, () => false);
    check('phone: Cancel closes it, and the server stays up', await page.locator('.sciDialog').count() === 0 && up);

    dialog = await openForm(page, 'phone', button);
    await dialog.locator('[data-act="restart"]').click();
    await page.waitForFunction(() => /Restart Jellyfin/.test((document.querySelector('#sciDialogTitle') || {}).textContent || ''), null, { timeout: 5000 });
    await page.waitForFunction(() => document.querySelector('.sciDialog [data-act="go"]').textContent === 'Restart now', null, { timeout: 10000 });
    check('phone: Restart instead opens the Restart dialog', true);
    await page.locator('.sciDialog [data-act="go"]').click();
    await page.waitForFunction(() => /Jellyfin is back/.test((document.querySelector('#sciCard b') || {}).textContent || ''), null, { timeout: 120000 });
    check('phone: ...whose Now restarts the server, and the card says it is back', true);
    await page.screenshot({ path: path.join(out, 'phone-2-back.png') });
    check('phone: no script errors', errors.length === 0, errors.join(' | '));
    await context.close();
}

async function desktop(browser, options) {
    const context = await browser.newContext({ ...options, deviceScaleFactor: 2 });
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const button = await dashboard(page);
    const dialog = await openForm(page, 'desktop', button);
    await page.screenshot({ path: path.join(out, 'desktop-1-form.png') });
    await dialog.locator('[data-act="go"]').click();
    await page.waitForFunction(() => /Jellyfin has stopped/.test((document.querySelector('#sciCard b') || {}).textContent || ''), null, { timeout: 60000 });
    const card = await page.locator('#sciCard').textContent();
    check('desktop: Shut down stops the server, and the card says so', /Jellyfin has stopped/.test(card) && /Watching in case it starts again/.test(card), card);
    await page.screenshot({ path: path.join(out, 'desktop-2-stopped.png') });
    check('desktop: no script errors', errors.length === 0, errors.join(' | '));
    await context.close();
    let gone = false;
    for (let i = 0; i < 30 && !gone; i++) {
        gone = !(await fetch(SERVER + '/System/Info/Public').then(r => r.ok, () => false));
        await sleep(1000);
    }
    check('desktop: the server is gone', gone);
}

// After the server was started again: the settings page's Recent restarts names the shutdown and who asked.
async function history(browser, options) {
    const context = await browser.newContext({ ...options, deviceScaleFactor: 2 });
    const page = await context.newPage();
    await signIn(page);
    await page.goto(BASE + '#/configurationpage?name=' + encodeURIComponent('Server Control Interface'), { waitUntil: 'networkidle' });
    // The history is filled from the plugin's Status once the page has loaded; wait for its newest row, this start's.
    const asked = () => {
        const tr = [...document.querySelectorAll('#sciHistory tbody tr')].find(r => r.offsetParent);
        return !!tr && /Shut down, then started again/.test(tr.textContent) && /Asked byadmin/.test(tr.textContent);
    };
    const found = await page.waitForFunction(asked, null, { timeout: 30000 }).then(() => true, () => false);
    const shown = await page.evaluate(() => [...document.querySelectorAll('#sciHistory')].map(e => e.textContent).join(' | '));
    check('after: Recent restarts\' newest row is the shutdown, asked by admin', found, shown.slice(0, 400));
    await page.locator('#sciHistory:visible').scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(out, 'desktop-3-history.png') });
    await context.close();
}

(async () => {
    fs.mkdirSync(out, { recursive: true });
    const browser = await chromium.launch();
    const devices = Object.fromEntries(DEVICES);
    if (after) {
        await history(browser, devices.desktop);
    } else {
        await phone(browser, devices.phone);
        await desktop(browser, devices.desktop);
    }
    await browser.close();
    finish();
})().catch(e => { console.error(e); process.exit(2); });
