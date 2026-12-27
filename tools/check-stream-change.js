'use strict';
// Whether a build's jellyfin-web still changes a stream in the order DogEar's player rests on (its isChangingStream and
// streamInfo accessors, Web/player.js): `isChangingStream = true` is written in one place, and the next thing done is
// the look at the same player's streamInfo that decides on stopActiveEncodings (changeStreamToUrl, playbackmanager.js
// v12.4 lines 1788-1791). The tests' fake Jellyfin only copies that order, so they pass whatever a new version does.
//   node tools/check-stream-change.js <jellyfin-web folder>
// Reads the bundles a build serves (minified, true as !0). tools/dev-check.sh runs it on Jellyfin's next version.
const fs = require('fs');
const path = require('path');

const folder = process.argv[2];
if (!folder || !fs.existsSync(folder)) {
    console.log(`usage: node tools/check-stream-change.js <jellyfin-web folder>${folder ? ` (no folder ${folder})` : ''}`);
    process.exit(2);
}
// The one write of true, with what follows it; and what else 12.4 does with the flag: writes of false, and reads that
// end a condition. Any other mention fails the check, for someone to read: it may be harmless.
const IN_ORDER = /(?<![\w$.])([\w$]+)\.isChangingStream\s*=\s*(?:!0|true)\s*[,;]\s*(?:if\s*\(\s*)?\1\.streamInfo\s*&&\s*([\w$]+)\s*(?:\?|\)\s*\{)\s*[\w$]+\.stopActiveEncodings\(\2\)/g;
const HARMLESS = /\.isChangingStream\s*(?:=\s*(?:!1|false)\b|\))/g;

let inOrder = 0, unknown = 0;
for (const file of fs.readdirSync(folder, { recursive: true })) {
    if (!file.endsWith('.js')) continue;
    const text = fs.readFileSync(path.join(folder, file), 'utf8');
    if (!text.includes('isChangingStream')) continue;
    const rest = text.replace(IN_ORDER, () => { inOrder++; return ''; }).replace(HARMLESS, '');
    for (const { index } of rest.matchAll(/isChangingStream/g)) {
        unknown++;
        console.log(`${file}: ${rest.slice(Math.max(0, index - 20), index + 110).replace(/\s+/g, ' ')}`);
    }
}
if (inOrder === 1 && unknown === 0) process.exit(0);
console.log(`isChangingStream = true, then the look at streamInfo before stopActiveEncodings: found ${inOrder} time(s), once in 12.4. Other uses 12.4 doesn't have: ${unknown}.`);
console.log("DogEar's player rests on that order: see isChangingStream and streamInfo in its Web/player.js.");
process.exit(1);
