'use strict';
// Restarts the server tools/live-server.sh started, from its real dashboard, the way an administrator would: the
// dashboard's Restart button, the plugin's dialog, Now. Then it watches the corner card through the restart, the
// page's own reload and the report after it, and saves screenshots of the dialog and each stage of the card.
// From the repository root, inside the build lock (CLAUDE.md The lock: live-server.sh starts a server only there):
//   flock -o "$(tools/lock-path.sh)" bash -c \
//     'trap "./tools/live-server.sh stop" EXIT;
//     JELLYFIN_LIVE_PLUGINS=ServerControlInterface ./tools/live-server.sh &&
//     node ServerControlInterface/tools/live-restart.js <out-dir>'
// Uses the Playwright that comes with the cloud container (require('playwright') works from any folder).
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');
const { BASE, DEVICES, check, finish, signIn } = require('./live-common.js');

const out = path.resolve(process.argv[2] || 'live-restart');
(async () => {
    fs.mkdirSync(out, { recursive: true });
    const browser = await chromium.launch();
    for (const [device, options] of DEVICES) {
        const context = await browser.newContext({ ...options, deviceScaleFactor: 2 });
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', e => errors.push(e.message));
        await signIn(page);
        await page.goto(BASE + '#/dashboard', { waitUntil: 'networkidle' });
        const button = page.locator('button:has(svg[data-testid="RestartAltIcon"])');
        await button.waitFor({ timeout: 30000 });
        check(`${device}: the dashboard's Restart button is found by its icon`, await button.count() === 1, await button.count());
        await page.waitForFunction(() => window.ServerControlInterface && window.ServerControlInterface.state().admin === true, null, { timeout: 15000 });
        await button.click();
        const dialog = page.locator('.sciDialog');
        await dialog.waitFor({ timeout: 5000 });
        const jellyfinConfirm = await page.locator('.MuiDialog-root').count();
        check(`${device}: the plugin's dialog opens, not Jellyfin's`, jellyfinConfirm === 0, `${jellyfinConfirm} MUI dialogs`);
        await page.waitForFunction(() => /Nobody is watching|watching:/.test(document.querySelector('.sciDialog').textContent), null, { timeout: 10000 });
        await page.screenshot({ path: path.join(out, `${device}-1-dialog.png`) });
        const go = await dialog.locator('[data-act="go"]').textContent();
        check(`${device}: Now is picked, its button naming no streams, as nobody is watching`, go === 'Restart now', go);

        check(`${device}: Now hides the viewers' message`, !(await dialog.locator('[data-part="messageBox"]').isVisible()));
        if (device === 'desktop') {
            // Asked of another start: refused, naming the one that runs, as the settings pages ask it and as the script does.
            const named = await page.evaluate(async () => {
                const data = JSON.stringify({ Mode: 'now', BootId: 'another' });
                const url = ApiClient.getUrl('ServerControlInterface/Restart');
                const pages = await ApiClient.ajax({ type: 'POST', url, data, contentType: 'application/json' }).then(() => 'taken', async r => r.status + ' ' + (await r.json()).BootId);
                const script = await fetch(url, { method: 'POST', body: data, headers: { Accept: 'application/json', 'Content-Type': 'application/json', Authorization: `MediaBrowser Token="${ApiClient.accessToken()}"` } });
                const ping = await (await fetch(ApiClient.getUrl('ServerControlInterface/Ping'))).json();
                return [pages, script.status + ' ' + (await script.json()).BootId, '412 ' + ping.bootId];
            });
            check('desktop: a restart asked of another start is refused, naming the one that runs', new Set(named).size === 1 && !/undefined/.test(named[0]), named.join(', '));
            // A restart in 30 minutes: it shows in the corner and on the settings page, and Cancel takes it back.
            await dialog.locator('[data-mode="countdown"]').click();
            await dialog.locator('[data-part="minutes"]').fill('30');
            check('desktop: a countdown shows the message box', await dialog.locator('[data-part="messageBox"]').isVisible());
            await dialog.locator('[data-act="go"]').click();
            await page.waitForSelector('#sciCard >> text=Restart scheduled', { timeout: 10000 });
            const plan = await page.locator('#sciCard').textContent();
            check('desktop: the scheduled restart shows in the corner', /In 30 minutes, at/.test(plan) && /Asked by admin/.test(plan), plan);
            await page.screenshot({ path: path.join(out, `${device}-1b-scheduled.png`) });
            await page.goto(BASE + '#/configurationpage?name=' + encodeURIComponent('Server Control Interface'), { waitUntil: 'networkidle' });
            await page.waitForTimeout(1500);
            const settings = await page.locator('#sciPlan:visible').textContent();
            check('desktop: and on the settings page, with Cancel', /After warning viewers, at/.test(settings) && await page.locator('#sciCancel:visible').count() === 1, settings);
            await page.locator('#sciCancel:visible').click();
            await page.waitForFunction(() => /None\./.test([...document.querySelectorAll('#sciPlan')].find(e => e.offsetParent).textContent), null, { timeout: 10000 });
            check('desktop: Cancel takes it back and hides itself', await page.locator('#sciCancel:visible').count() === 0);
            await page.goto(BASE + '#/dashboard', { waitUntil: 'networkidle' });
            // Not an empty corner: a health alert may take the plan's place.
            await page.waitForFunction(() => !/Restart scheduled/.test((document.querySelector('#sciCard') || {}).textContent), null, { timeout: 5000 }).catch(() => null);
            const left = await page.evaluate(() => (document.querySelector('#sciCard') || {}).textContent || '');
            check('desktop: the scheduled restart is gone from the corner', !/Restart scheduled/.test(left), left);
            await button.click();
            await dialog.waitFor({ timeout: 5000 });
            await page.waitForFunction(() => document.querySelector('.sciDialog [data-act="go"]').textContent === 'Restart now', null, { timeout: 10000 });
        }

        // Record every heading the card shows, every 100 ms, across the page's own reload.
        const seen = [];
        const watch = setInterval(async () => {
            try {
                const h = await page.evaluate(() => {
                    const b = document.querySelector('#sciCard b');
                    return b ? b.textContent : null;
                });
                if (h && seen[seen.length - 1] !== h) {
                    seen.push(h);
                    if (/restarting|starting|back/i.test(h)) {
                        page.screenshot({ path: path.join(out, `${device}-2-card-${seen.length}.png`) }).catch(() => null);
                    }
                }
            } catch (e) { /* mid-reload */ }
        }, 100);
        const started = Date.now();
        await dialog.locator('[data-act="go"]').click();
        await page.waitForFunction(() => /Jellyfin is back/.test((document.querySelector('#sciCard b') || {}).textContent || ''), null, { timeout: 120000 });
        await page.waitForFunction(() => /Reloading the page/.test(document.querySelector('#sciCard').textContent), null, { timeout: 10000 });
        const backAfter = (Date.now() - started) / 1000;
        const report = await page.locator('#sciCard').textContent();
        check(`${device}: the card reports the restart`, /Restarted in/.test(report) && /Every plugin loaded/.test(report), report);
        // The page reloads itself, and shows the report again.
        await page.waitForEvent('load', { timeout: 15000 });
        await page.waitForSelector('#sciCard', { timeout: 30000 });
        await page.waitForTimeout(1500);
        clearInterval(watch);
        const after = await page.locator('#sciCard').textContent();
        check(`${device}: after its own reload the report shows again`, /Jellyfin is back/.test(after) && !!(await page.locator('#sciCard [data-sci="done"]').count()), after);
        await page.screenshot({ path: path.join(out, `${device}-3-after-reload.png`) });
        check(`${device}: stages seen in order`, seen[0] === 'Jellyfin is restarting' && seen.includes('Jellyfin is back') &&
            seen.indexOf('Jellyfin is back') > Math.max(seen.indexOf('Jellyfin is restarting'), seen.indexOf('Jellyfin is starting')), seen.join(' → '));
        console.log(`     ${device}: ${seen.join(' → ')} (back ${backAfter.toFixed(1)} s after the click)`);
        check(`${device}: no script errors`, errors.length === 0, errors.join(' | '));
        await context.close();
    }
    await browser.close();
    finish();
})().catch(e => { console.error(e); process.exit(2); });
