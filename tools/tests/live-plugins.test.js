// JELLYFIN_LIVE_PLUGINS, as tools/live-server.sh reads it: plugin folders, or "none" for Jellyfin with none of this
// repository's plugins. A name that is neither, or a plugin to install whose zip is missing, stops it before it reaches
// a server (a typo would otherwise leave that plugin out unnoticed). What a start installs and removes is checked live:
// these runs never get that far. Then the pages tools/live-pages.js checks: those of the plugins the server lists.
// The tools run as copies in a made-up repository (three plugin folders, their zips, a hidden folder that isn't one),
// with a stand-in curl, so nothing here can reach a download or port 8096.
// Run: node tools/tests/live-plugins.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
// The copies run without the repository's lock (no git there), whatever the caller's environment names.
delete process.env.JELLYFIN_PLUGINS_BUILD_LOCK;

const TOOLS = path.join(__dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'live-plugins-test-'));
process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));

let pass = 0, fail = 0;
function check(name, ok, detail) {
    if (ok) { pass++; } else { fail++; console.log('FAIL', name, detail === undefined ? '' : JSON.stringify(detail)); }
}
const write = (file, text, mode) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode: mode || 0o644 });
};

// The made-up repository.
const repo = path.join(scratch, 'repo');
for (const tool of ['live-server.sh', 'live-pages.js', 'live-start.js', 'build-lock.sh']) {
    write(path.join(repo, 'tools', tool), fs.readFileSync(path.join(TOOLS, tool), 'utf8'), 0o755);
}
for (const d of ['Alpha', 'Beta', 'Gamma']) {
    write(path.join(repo, d, 'build.yaml'), `name: "${d} Plugin"\nversion: "1.0.0.0"\n`);
    write(path.join(repo, 'artifacts', `${d.toLowerCase()}_1.0.0.0.zip`), '');
}
write(path.join(repo, '.hidden', 'build.yaml'), 'name: "Hidden"\nversion: "1.0.0.0"\n');

// A stand-in curl that logs its call and fails. live-server.sh is run for JELLYFIN_VERSION=unstable, whose first step
// after the plugin checks is one listing lookup: a value that passes gets there (one curl call, then "no unstable build
// listed").
const bin = path.join(scratch, 'bin');
const calls = path.join(scratch, 'curl.log');
write(path.join(bin, 'curl'), `#!/bin/bash\necho "$*" >> "${calls}"\nexit 22\n`, 0o755);
// And no server to stop, should a change ever bring stop() ahead of that lookup: a live server stays up.
write(path.join(bin, 'pgrep'), '#!/bin/bash\nexit 1\n', 0o755);
let runs = 0;
function server(plugins) {
    fs.rmSync(calls, { force: true });
    const r = spawnSync('bash', [path.join(repo, 'tools', 'live-server.sh')], { encoding: 'utf8', env: {
        ...process.env, PATH: bin + ':' + process.env.PATH, JELLYFIN_VERSION: 'unstable',
        JELLYFIN_LIVE_DIR: path.join(scratch, 'live-' + runs++), JELLYFIN_LIVE_PLUGINS: plugins } });
    const curled = fs.existsSync(calls) ? fs.readFileSync(calls, 'utf8').trim().split('\n').length : 0;
    return { status: r.status, out: r.stdout + r.stderr, err: r.stderr, curled };
}

// ---- live-server.sh ----

let r = server('Bogus');
check('server, an unknown name: stops before any download, naming it and the folders on stderr', r.status === 1 &&
    r.err.includes('"Bogus"') && r.err.includes('Alpha Beta Gamma') && r.curled === 0, r);
r = server('Alpha alphax');
check('server, one known and one unknown name: stops on the unknown one', r.status === 1 &&
    r.out.includes('"alphax"') && r.curled === 0, r);
r = server('Alpha\nBogus');
check('server, an unknown name on a second line: stops on it too', r.status === 1 && r.out.includes('"Bogus"') &&
    r.curled === 0, r);
r = server('none Alpha');
check('server, "none" with a folder beside it: stops on "none"', r.status === 1 &&
    r.out.includes('"none" isn\'t a plugin folder') && r.curled === 0, r);
r = server('.hidden');
check('server, a hidden folder with a build.yaml: no plugin folder', r.status === 1 &&
    r.err.includes('".hidden" isn\'t a plugin folder') && r.curled === 0, r);
r = server('Alpha\r');
check('server, a carriage return after a name: stops (a pasted CRLF value)', r.status === 1 &&
    r.err.includes('"Alpha\r" isn\'t a plugin folder') && r.curled === 0, r);
r = server('/');
check('server, a name that is only a slash: stops', r.status === 1 && r.err.includes('""') && r.curled === 0, r);
r = server('none');
check('server, "none": passes the checks', r.curled === 1 && r.out.includes('no unstable build listed'), r);
r = server(' Alpha  ');
check('server, a folder with spaces around it: passes the checks', r.curled === 1, r);
r = server('Alpha/');
check('server, a folder with a trailing slash (shell completion): passes the checks', r.curled === 1, r);
r = server('   ');
check('server, only spaces: passes the checks', r.curled === 1, r);

// A plugin to install whose zip is missing (another plugin's, after ./build.sh --plugin): stops before a running
// server is stopped, not in the middle of the start.
fs.renameSync(path.join(repo, 'artifacts', 'beta_1.0.0.0.zip'), path.join(scratch, 'beta.zip'));
r = server('');
check('server, every plugin and one zip missing: stops before any download, naming it', r.status === 1 &&
    r.err.includes('beta_1.0.0.0.zip') && r.curled === 0, r);
r = server('Alpha');
check('server, a plugin whose zip is there, another\'s missing: passes the checks', r.curled === 1, r);
r = server('none');
check('server, "none" with a zip missing: passes the checks', r.curled === 1, r);
fs.renameSync(path.join(scratch, 'beta.zip'), path.join(repo, 'artifacts', 'beta_1.0.0.0.zip'));

// ---- live-server.sh, a whole start with "none" ----

// A stand-in server: a stable build whose tarball holds a jellyfin that only says it started, and a curl that serves
// that tarball and answers the few calls a start makes (signed in, no plugin loaded). It gets past the install step,
// where "none" removes every plugin in the data folder, this repository's or not, and keeps their settings.
const fake = path.join(scratch, 'fake');
write(path.join(fake, 'tree', 'jellyfin', 'jellyfin'), '#!/bin/bash\necho "Startup complete"\n', 0o755);
const tarball = path.join(fake, 'jellyfin.tar.gz');
spawnSync('tar', ['-czf', tarball, '-C', path.join(fake, 'tree'), 'jellyfin']);
const fakeBin = path.join(fake, 'bin');
write(path.join(fakeBin, 'pgrep'), '#!/bin/bash\nexit 1\n', 0o755);
write(path.join(fakeBin, 'curl'), `#!/bin/bash
out=; url=; for a; do [ "$prev" = -o ] && out=$a; case $a in http*) url=$a ;; esac; prev=$a; done
case $url in
    *.tar.gz) cp "${tarball}" "$out" ;;
    */Users/AuthenticateByName) echo '{"AccessToken":"t"}' ;;
    */Plugins) echo '[]' ;;
    *) [ -n "$out" ] || echo '{"StartupWizardCompleted":true,"Version":"12.4.0"}' ;;
esac
`, 0o755);
const live = path.join(scratch, 'live-whole');
const plugins = path.join(live, 'data', 'plugins');
write(path.join(plugins, 'configurations', 'Jellyfin.Plugin.Other.xml'), '<x/>');
write(path.join(plugins, 'Other Plugin_1.2.0.0', 'meta.json'), '{}');
write(path.join(plugins, 'alpha_0.9.0.0', 'meta.json'), '{}');
write(path.join(scratch, 'elsewhere', 'meta.json'), '{}');
fs.symlinkSync(path.join(scratch, 'elsewhere'), path.join(plugins, 'linked_1.0.0.0'));
r = spawnSync('bash', [path.join(repo, 'tools', 'live-server.sh')], { encoding: 'utf8', timeout: 60000, env: {
    ...process.env, PATH: fakeBin + ':' + process.env.PATH, JELLYFIN_VERSION: '12.4', JELLYFIN_LIVE_DIR: live,
    JELLYFIN_LIVE_PLUGINS: 'none' } });
r = { status: r.status, out: r.stdout + r.stderr, left: fs.readdirSync(plugins).sort() };
check('server, a whole start with "none": up, every plugin folder gone (another source\'s, a link), settings kept',
    r.status === 0 && r.out.includes('Jellyfin 12.4 at') && r.out.includes('removed Other Plugin_1.2.0.0') &&
    JSON.stringify(r.left) === '["configurations"]' &&
    fs.existsSync(path.join(plugins, 'configurations', 'Jellyfin.Plugin.Other.xml')) &&
    fs.existsSync(path.join(scratch, 'elsewhere', 'meta.json')), r);

// ---- live-pages.js: the plugins the server lists ----

// live-start.js's helpers, loaded from the copy: its plugins are the made-up ones. live-pages.js runs nothing when
// loaded, and loads no Playwright.
const { pluginsToCheck, ourPlugins } = require(path.join(repo, 'tools', 'live-start.js'));
require(path.join(repo, 'tools', 'live-pages.js'));
const ours = ourPlugins();
check('pages, our plugins: the names in the plugin folders\' build.yaml, no hidden folder',
    JSON.stringify(ours) === '["Alpha Plugin","Beta Plugin","Gamma Plugin"]', ours);
const listed = (...entries) => entries.map(([Name, Status]) => ({ Name, Status }));
const jellyfins = [['TMDb', 'Active'], ['Studio Images', 'Active']];
let p = pluginsToCheck(listed(...jellyfins), ours);
check('pages, none of ours listed (a start with "none"): no page, no finding, each one absent', JSON.stringify(p) ===
    '{"active":[],"inactive":[],"absent":["Alpha Plugin","Beta Plugin","Gamma Plugin"]}', p);
p = pluginsToCheck(listed(...jellyfins, ['Beta Plugin', 'Active']), ours);
check('pages, one of ours listed: its page alone, Jellyfin\'s own left out', JSON.stringify(p) ===
    '{"active":["Beta Plugin"],"inactive":[],"absent":["Alpha Plugin","Gamma Plugin"]}', p);
p = pluginsToCheck(listed(['Gamma Plugin', 'Active'], ['Alpha Plugin', 'Active'], ['Beta Plugin', 'Active']), ours);
check('pages, every one listed: every page, in folder order', JSON.stringify(p.active) ===
    '["Alpha Plugin","Beta Plugin","Gamma Plugin"]' && !p.inactive.length && !p.absent.length, p);
p = pluginsToCheck(listed(['Alpha Plugin', 'Superseded'], ['Alpha Plugin', 'Active']), ours);
check('pages, two versions of one, one of them active: its page, no finding', JSON.stringify(p) ===
    '{"active":["Alpha Plugin"],"inactive":[],"absent":["Beta Plugin","Gamma Plugin"]}', p);
p = pluginsToCheck(listed(['Alpha Plugin', 'Active'], ['Beta Plugin', 'Malfunctioned'], ['Gamma Plugin', 'Superseded'],
    ['Gamma Plugin', 'Restart']), ours);
check('pages, listed but not active: a finding with each status, its page left out', JSON.stringify(p) ===
    '{"active":["Alpha Plugin"],"inactive":["Beta Plugin (Malfunctioned)","Gamma Plugin (Superseded, Restart)"],' +
    '"absent":[]}', p);
p = pluginsToCheck(listed(['Hidden', 'Active'], ['alpha plugin', 'Active']), ours);
check('pages, names that are no plugin of ours (a hidden folder\'s, another case): left out', JSON.stringify(p) ===
    '{"active":[],"inactive":[],"absent":["Alpha Plugin","Beta Plugin","Gamma Plugin"]}', p);
check('pages, loading the tool: no Playwright', !Object.keys(require.cache).some(f => f.includes('playwright')));

console.log(`live-plugins: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
