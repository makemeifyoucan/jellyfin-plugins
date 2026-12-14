// The device suites again, on the scripts as DogEar sends them: without their comments (ClientController.StripComments,
// whose JavaScript copy is strip() in tools/check-served.js; the Harness suite holds the two to the same text).
// tools/check-served.js shows the stripped scripts are the same code; this shows they still behave the same.
'use strict';
const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { strip } = require('../../../tools/check-served');

const WEB = path.join(__dirname, '../../Jellyfin.Plugin.DogEar/Web');
const sent = fs.mkdtempSync(path.join(os.tmpdir(), 'dogear-sent-'));
for (const name of fs.readdirSync(WEB)) {
    const text = fs.readFileSync(path.join(WEB, name), 'utf8');
    // A byte order mark left out first, as the server's StreamReader does.
    fs.writeFileSync(path.join(sent, name), name.endsWith('.js') ? strip(text.replace(/^﻿/, '')) : text);
}

let pass = 0, fail = 0;
for (const suite of ['player.test.js', 'audiobooks.test.js']) {
    const run = spawnSync(process.execPath, [path.join(__dirname, suite)], { env: { ...process.env, DOGEAR_WEB: sent }, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
    const last = (run.stdout || '').trim().split('\n').pop();
    const ok = run.status === 0 && /^\d+ passed, 0 failed$/.test(last);
    for (const line of (run.stdout || '').split('\n').filter(l => l.startsWith('FAIL'))) {
        console.log(`FAIL ${suite} as sent: ${line.slice(5)}`);
    }
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${suite} on the scripts as sent: ${last}${run.status === 0 ? '' : ` (exit ${run.status}${run.error ? ', ' + run.error.message : ''})`}`);
    ok ? pass++ : fail++;
}
fs.rmSync(sent, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exitCode = fail === 0 ? 0 : 1;
