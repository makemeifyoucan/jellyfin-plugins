// JELLYFIN_LIVE_PLUGINS, as tools/live-server.sh and tools/live-pages.js read it: plugin folders, or "none" for
// Jellyfin with none of this repository's plugins. A name that is neither stops both tools before they reach a server
// (a typo would otherwise leave that plugin out unnoticed). What a start installs and removes is checked live: these
// runs never get that far. Run: node tools/tests/live-plugins.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'live-plugins-test-'));
process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));

let pass = 0, fail = 0;
function check(name, ok, detail) {
    if (ok) { pass++; } else { fail++; console.log('FAIL', name, detail === undefined ? '' : JSON.stringify(detail)); }
}

// A stand-in curl that logs its call and fails. live-server.sh is run for JELLYFIN_VERSION=unstable, whose first step
// after the plugin names is one listing lookup: a name that passes gets there (one curl call, then "no unstable build
// listed"), and nothing ever reaches a download, a running server or port 8096.
const bin = path.join(scratch, 'bin');
const calls = path.join(scratch, 'curl.log');
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'curl'), `#!/bin/bash\necho "$*" >> "${calls}"\nexit 22\n`, { mode: 0o755 });
let runs = 0;
function server(plugins) {
    fs.rmSync(calls, { force: true });
    const dir = path.join(scratch, 'live-' + runs++);
    const r = spawnSync('bash', [path.join(ROOT, 'tools', 'live-server.sh')], { encoding: 'utf8', env: { ...process.env,
        PATH: bin + ':' + process.env.PATH, JELLYFIN_VERSION: 'unstable', JELLYFIN_LIVE_DIR: dir,
        JELLYFIN_LIVE_PLUGINS: plugins } });
    const curled = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').length : 0;
    return { status: r.status, out: r.stdout + r.stderr, err: r.stderr, curled };
}
const folders = fs.readdirSync(ROOT).filter((d) => fs.existsSync(path.join(ROOT, d, 'build.yaml')));
const one = folders[0];

// ---- live-server.sh ----

let r = server('Bogus');
check('server, an unknown name: stops before any download, naming it and the folders on stderr', r.status === 1 &&
    r.err.includes('"Bogus"') && r.err.includes(one) && r.curled === 0, r);
r = server(`${one}\nBogus`);
check('server, an unknown name on a second line: stops on it too', r.status === 1 && r.out.includes('"Bogus"') &&
    r.curled === 0, r);
r = server(`${one} ${one.toLowerCase()}x`);
check('server, one known and one unknown name: stops on the unknown one', r.status === 1 &&
    r.out.includes(`"${one.toLowerCase()}x"`) && r.curled === 0, r);
r = server(`none ${one}`);
check('server, "none" with a folder beside it: stops on "none"', r.status === 1 &&
    r.out.includes('"none" isn\'t a plugin folder') && r.curled === 0, r);
r = server('none');
check('server, "none": passes the name check', r.curled === 1 && r.out.includes('no unstable build listed'), r);
r = server(` ${one}  `);
check('server, a folder with spaces around it: passes the name check', r.curled === 1, r);
r = server(`${one}/`);
check('server, a folder with a trailing slash (shell completion): passes the name check', r.curled === 1, r);
r = server('   ');
check('server, only spaces: passes the name check', r.curled === 1, r);
r = server('/');
check('server, a name that is only a slash: stops', r.status === 1 && r.err.includes('""') && r.curled === 0, r);

// ---- live-pages.js: checked before it starts a browser ----

function pages(plugins) {
    const r = spawnSync('node', [path.join(ROOT, 'tools', 'live-pages.js'), path.join(scratch, 'pages')],
        { encoding: 'utf8', timeout: 60000, env: { ...process.env, JELLYFIN_LIVE_PLUGINS: plugins } });
    return { status: r.status, out: r.stdout + r.stderr };
}
r = pages('none');
check('pages, "none": no settings page to check, exit 0', r.status === 0 && /no plugin/.test(r.out), r);
r = pages('Bogus');
check('pages, an unknown name: exit 1, naming it', r.status === 1 && r.out.includes('"Bogus"'), r);
r = pages(`none ${one}`);
check('pages, "none" with a folder beside it: exit 1, on "none"', r.status === 1 &&
    r.out.includes('"none" isn\'t a plugin folder'), r);
r = pages('Bogus/');
check('pages, a name with a trailing slash: read without it', r.status === 1 && r.out.includes('"Bogus"'), r);
r = pages(`${one} /`);
check('pages, a name that is only a slash: exit 1, as live-server.sh', r.status === 1 && r.out.includes('""'), r);

console.log(`live-plugins: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
