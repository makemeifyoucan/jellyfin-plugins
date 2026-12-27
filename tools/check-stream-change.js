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
// Every write but those of false (!1).
const WRITE = /\.isChangingStream\s*=(?!\s*(?:=|!1\b|false\b))/g;
const IN_ORDER = /(?<![\w$.])([\w$]+)\.isChangingStream\s*=\s*(?:!0|true)\s*[,;]\s*(?:if\s*\(\s*)?\1\.streamInfo\s*&&[^;{}]{0,40}?[?){\s]+[\w$]+\.stopActiveEncodings\(/g;

let writes = 0, inOrder = 0;
for (const file of fs.readdirSync(folder, { recursive: true })) {
    if (!file.endsWith('.js')) continue;
    const text = fs.readFileSync(path.join(folder, file), 'utf8');
    if (!text.includes('isChangingStream')) continue;
    for (const { index } of text.matchAll(WRITE)) {
        writes++;
        console.log(`${file}: ${text.slice(Math.max(0, index - 20), index + 110).replace(/\s+/g, ' ')}`);
    }
    inOrder += (text.match(IN_ORDER) || []).length;
}
if (writes === 1 && inOrder === 1) process.exit(0);
console.log(`isChangingStream is set in ${writes} place(s), ${inOrder} of them followed by the look at streamInfo before stopActiveEncodings; 12.4 has one, followed by it.`);
console.log("DogEar's player rests on that order: see isChangingStream and streamInfo in its Web/player.js.");
process.exit(1);
