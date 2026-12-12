'use strict';
// Signs in to the server tools/live-server.sh started and screenshots every plugin's settings page in Jellyfin's real
// dashboard, on a desktop and a phone, and reports script errors on the way.
//   node tools/live-pages.js <out-dir>     (JELLYFIN_LIVE_PASSWORD and JELLYFIN_LIVE_PLUGINS as for live-server.sh:
//                                          only the plugins installed there; "none" has no page to check)
// Uses the Playwright that comes with the cloud container (require('playwright') works from any folder).
const fs = require('fs');
const path = require('path');

const out = path.resolve(process.argv[2] || 'live-pages');
const BASE = 'http://127.0.0.1:8096/web/';
const PASSWORD = process.env.JELLYFIN_LIVE_PASSWORD || 'live-test';
const ROOT = path.join(__dirname, '..');
// Split on space, tab and newline, as bash's read in live-server.sh: a stray carriage return stays in its name, and
// both tools refuse it.
const ONLY = (process.env.JELLYFIN_LIVE_PLUGINS || '').split(/[ \t\n]+/).filter(Boolean).map(d => d.replace(/\/$/, ''));
// The plugin folders as live-server.sh's "$ROOT"/*/build.yaml finds them: no hidden folder.
const FOLDERS = fs.readdirSync(ROOT).filter(d => !d.startsWith('.') && fs.existsSync(path.join(ROOT, d, 'build.yaml')));
if (ONLY.join(' ') === 'none') {
    console.log('JELLYFIN_LIVE_PLUGINS=none: no plugin is installed, so no settings page to check');
    process.exit(0);
}
// As live-server.sh: a name that is no plugin folder stops it, rather than checking fewer pages than asked for.
const unknown = ONLY.find(d => !FOLDERS.includes(d));
if (unknown !== undefined) {
    console.error(`JELLYFIN_LIVE_PLUGINS: "${unknown}" isn't a plugin folder (${FOLDERS.join(' ')}), or "none" alone`);
    process.exit(1);
}
// Each plugin's page is named after the plugin: the name in its build.yaml.
const PAGES = FOLDERS.filter(d => !ONLY.length || ONLY.includes(d))
    .map(d => fs.readFileSync(path.join(ROOT, d, 'build.yaml'), 'utf8').match(/^name: *"(.*)"/m)[1]);
// Loaded once there are pages to check: the checks above exit without a browser.
const { chromium } = require('playwright');
const DEVICES = [
    ['desktop', { viewport: { width: 1440, height: 1000 } }],
    ['phone', { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true }]
];

(async () => {
    fs.mkdirSync(out, { recursive: true });
    const browser = await chromium.launch();
    let failed = 0;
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
        for (const name of PAGES) {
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
})().catch(e => { console.error(e); process.exit(2); });
