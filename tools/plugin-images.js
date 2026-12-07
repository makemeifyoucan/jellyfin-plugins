#!/usr/bin/env node
// Renders tools/plugin-images.html to each plugin's image.png (1280×720), the picture Jellyfin shows for the plugin
// in Dashboard › Plugins and the Catalog (build.yaml's `image`, published as the manifest's imageUrl).
//
//   node tools/plugin-images.js            write each plugin's image.png (DogEar, WebClientFixes, HomeLoadProbe, ServerControlInterface)
//   node tools/plugin-images.js --guides   the same with the band Jellyfin's cards crop away marked (for checking)
//
// Needs Playwright with Chromium (npm i playwright; npx playwright install chromium) and the Inter font for the same
// lettering (any system sans works, the names just set differently).
'use strict';
const path = require('path');
const { chromium } = require('playwright');

const root = path.resolve(__dirname, '..');
const plugins = { dogear: 'DogEar', webclientfixes: 'WebClientFixes', homeloadprobe: 'HomeLoadProbe', servercontrolinterface: 'ServerControlInterface' };
const guides = process.argv.includes('--guides');

(async () => {
    const browser = await chromium.launch();
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 }, deviceScaleFactor: 1 });
    for (const [key, folder] of Object.entries(plugins)) {
        const out = path.join(root, folder, guides ? 'image-guides.png' : 'image.png');
        await page.goto('file://' + path.join(__dirname, 'plugin-images.html') + '?' + key + (guides ? ',guides' : ''));
        await page.evaluate(() => document.fonts.ready);
        await page.locator('#art').screenshot({ path: out });
        console.log(path.relative(root, out));
    }
    await browser.close();
})().catch(e => { console.error(e); process.exit(1); });
