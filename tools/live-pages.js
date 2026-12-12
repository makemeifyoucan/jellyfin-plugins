'use strict';
// Signs in to the server tools/live-server.sh started and screenshots every plugin's settings page in Jellyfin's real
// dashboard, on a desktop and a phone, and reports script errors on the way.
//   node tools/live-pages.js <out-dir>     (JELLYFIN_LIVE_PASSWORD as for live-server.sh)
// The pages are those of this repository's plugins the running server lists (GET /Plugins), so JELLYFIN_LIVE_PLUGINS
// is read once, by live-server.sh; one of them listed but not active fails, and none listed has no page to check.
// Uses the Playwright that comes with the cloud container (require('playwright') works from any folder).
const fs = require('fs');
const path = require('path');

const out = path.resolve(process.argv[2] || 'live-pages');
const BASE = 'http://127.0.0.1:8096/web/';
const PASSWORD = process.env.JELLYFIN_LIVE_PASSWORD || 'live-test';
const ROOT = path.join(__dirname, '..');
const { installedPlugins, nameFromBuildYaml } = require('./live-start.js');

// This repository's plugins in the server's list (the others, Jellyfin's own TMDb and the like, don't count): the names
// of those active, whose pages are checked, and of the rest with their status (Disabled, Malfunctioned, NotSupported,
// Restart; one listed in several versions counts as active when one of them is, as live-start.js's splitPlugins).
// ours: the names in the plugin folders' build.yaml files, as live-server.sh's "$ROOT"/*/build.yaml finds them.
function pluginsToCheck(plugins, ours) {
    const listed = ours.filter(n => plugins.some(p => p.Name === n));
    const active = listed.filter(n => plugins.some(p => p.Name === n && p.Status === 'Active'));
    const inactive = listed.filter(n => !active.includes(n))
        .map(n => `${n} (${plugins.filter(p => p.Name === n).map(p => p.Status).join(', ')})`);
    return { active, inactive };
}

function ourPlugins() {
    return fs.readdirSync(ROOT).filter(d => !d.startsWith('.') && fs.existsSync(path.join(ROOT, d, 'build.yaml')))
        .map(d => nameFromBuildYaml(fs.readFileSync(path.join(ROOT, d, 'build.yaml'), 'utf8'), path.join(d, 'build.yaml')));
}

const DEVICES = [
    ['desktop', { viewport: { width: 1440, height: 1000 } }],
    ['phone', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }]
];

async function main() {
    // Each plugin's page is named after the plugin: the name in its build.yaml, which Jellyfin lists.
    const { active: pages, inactive } = pluginsToCheck(await installedPlugins(), ourPlugins());
    let failed = 0;
    if (inactive.length) {
        failed += inactive.length;
        console.log(`FAIL installed but not active: ${inactive.join(', ')}`);
    }
    if (!pages.length) {
        console.log('none of this repository\'s plugins is active on the live server, so no settings page to check');
        process.exit(failed ? 1 : 0);
    }
    // Loaded once there are pages to check: the checks above end without a browser.
    const { chromium } = require('playwright');
    fs.mkdirSync(out, { recursive: true });
    const browser = await chromium.launch();
    for (const [device, options] of DEVICES) {
        const context = await browser.newContext({ ...options, deviceScaleFactor: 2 });
        const page = await context.newPage();
        const errors = [];
        page.on('pageerror', e => errors.push(e.message));
        await page.goto(BASE + '#/login', { waitUntil: 'networkidle' });
        await page.waitForSelector('#txtManualName, .btnManual', { timeout: 30000 });
        if (!(await page.isVisible('#txtManualName'))) {
            await page.click('.btnManual');
        }
        await page.fill('#txtManualName', 'admin');
        await page.fill('#txtManualPassword', PASSWORD);
        // The home screen loads the user's libraries once for jellyfin-web's toolbar and its older library menu
        // together. Leaving it while that request runs cancels it, and the menu, which doesn't catch, reports
        // "Uncaught CancelledError" (jellyfin-web's own, with or without plugins): so the request is let finish first.
        const libraries = page.waitForResponse(r => new URL(r.url()).pathname.endsWith('/UserViews'), { timeout: 30000 })
            .then(r => r.finished()).catch(() => null);
        await page.click('.manualLoginForm button[type=submit]');
        await page.waitForURL(/#\/home/, { timeout: 30000 });
        await libraries;
        await page.waitForTimeout(500);
        for (const name of pages) {
            await page.goto(BASE + '#/configurationpage?name=' + encodeURIComponent(name), { waitUntil: 'networkidle' });
            await page.waitForTimeout(2000);
            const title = await page.evaluate(() => {
                const h = [...document.querySelectorAll('h2.sectionTitle')].find(e => e.offsetParent);
                return h ? h.textContent.trim() : null;
            });
            const file = path.join(out, `${device}-${name.replace(/\W+/g, '')}.png`);
            await page.screenshot({ path: file, fullPage: true });
            const ok = title === name;
            failed += ok ? 0 : 1;
            console.log(`${ok ? 'ok  ' : 'FAIL'} ${device} ${name}${ok ? '' : ` (page title: ${title})`} → ${path.relative(process.cwd(), file)}`);
        }
        if (errors.length) {
            failed += errors.length;
            console.log(`FAIL ${device}: script errors: ${errors.join(' | ')}`);
        }
        await context.close();
    }
    await browser.close();
    process.exit(failed ? 1 : 0);
}

if (require.main === module) {
    main().catch(e => { console.error(e.message || e); process.exit(2); });
}

module.exports = { pluginsToCheck, ourPlugins };
