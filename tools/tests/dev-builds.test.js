// Development builds: tools/live-server.sh finding a release candidate or an unstable build on repo.jellyfin.org (a
// stand-in curl serves the listings, and its download makes a tarball tar refuses, so the script stops before it
// starts a server; a stand-in pgrep finds none to stop, so a live server running beside the tests is left alone), and
// tools/dev-check.sh's own steps around stand-ins for live-server.sh and the live tools. The real run is live:
// ./tools/dev-check.sh unstable. Run: node tools/tests/dev-builds.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { onlyScratchGit } = require('../scratch-git');

const TOOLS = path.join(__dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'dev-builds-test-'));
process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));
onlyScratchGit(scratch);

let pass = 0, fail = 0;
function check(name, ok, detail) {
    if (ok) { pass++; } else { fail++; console.log('FAIL', name, detail === undefined ? '' : JSON.stringify(detail)); }
}
const write = (file, text, mode) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode: mode || 0o644 });
};

// ---- live-server.sh: finding the build ----

// The stand-in curl: a listing is <site>/<path>index.html (a missing one is a 404, as curl -f fails), and a download
// (-o) is logged and gets a file that isn't a tarball.
const site = path.join(scratch, 'site');
const bin = path.join(scratch, 'bin');
const downloads = path.join(scratch, 'downloads.log');
write(path.join(bin, 'curl'), `#!/bin/bash
out=
while [ $# -gt 0 ]; do case $1 in -o) out=$2; shift 2 ;; *) url=$1; shift ;; esac; done
rel=\${url#https://repo.jellyfin.org/files/server/linux/}
if [ -n "$out" ]; then echo "$rel" >> "${downloads}"; echo "not a tarball" > "$out"; exit 0; fi
[ -f "${site}/\${rel}index.html" ] || exit 22
cat "${site}/\${rel}index.html"
`, 0o755);
write(path.join(bin, 'pgrep'), '#!/bin/bash\nexit 1\n', 0o755);
// A process with a live server's command line, which stop would end: it must outlive the tests.
const sentinel = spawnSync('perl', ['-v']).status === 0 && require('child_process').spawn('perl', ['-e',
    `$0 = "${scratch}/sentinel/server/jellyfin/jellyfin --datadir ${scratch}/sentinel/data"; sleep 120`], { stdio: 'ignore' });
process.on('exit', () => sentinel && sentinel.kill('SIGKILL'));
function listing(rel, names) {
    write(path.join(site, rel, 'index.html'), names.map((n) => `<a href="${n}">${n}</a>`).join('\n') + '\n');
}
let runs = 0;
const lock = path.join(scratch, 'build.lock');
function liveServer(version, dir) {
    fs.rmSync(downloads, { force: true });
    dir = dir || path.join(scratch, 'live-' + runs++);
    // No plugin, whatever the caller's environment names: these runs check versions, and a plugin to install needs its
    // zip in artifacts/ before live-server.sh gets that far (one built with ./build.sh --plugin may be all there is).
    // Under a lock of its own, as a start must be (tools/build-lock.sh): not the repository's, which build.sh holds.
    const r = spawnSync('flock', ['-o', lock, 'bash', path.join(TOOLS, 'live-server.sh')], { encoding: 'utf8',
        env: { ...process.env, PATH: bin + ':' + process.env.PATH, JELLYFIN_VERSION: version, JELLYFIN_LIVE_DIR: dir,
            JELLYFIN_LIVE_PLUGINS: 'none', JELLYFIN_PLUGINS_BUILD_LOCK: lock } });
    const got = fs.existsSync(downloads) ? fs.readFileSync(downloads, 'utf8').trim().split('\n') : [];
    return { status: r.status, out: r.stdout + r.stderr, downloads: got };
}

// An RC is found by its whole name: 13.0-rc1 isn't 13.0-rc10 or 113.0-rc1, whichever the listing puts first.
listing('preview/', ['v13.0-rc10/', 'v113.0-rc1/', 'v13.0-rc1/', 'v13.0-rc11/']);
for (const folder of ['v13.0-rc10/', 'v113.0-rc1/', 'v13.0-rc1/', 'v13.0-rc11/']) {
    listing(`preview/${folder}amd64/`, [`jellyfin_${folder.slice(1, -1)}-amd64.tar.gz`]);
}
let r = liveServer('13.0-rc1');
check('an RC: the folder of that name, not one that contains it', JSON.stringify(r.downloads) ===
    JSON.stringify(['preview/v13.0-rc1/amd64/jellyfin_13.0-rc1-amd64.tar.gz']), r);
r = liveServer('13.0-rc10');
check('an RC whose name another contains: its own folder', JSON.stringify(r.downloads) ===
    JSON.stringify(['preview/v13.0-rc10/amd64/jellyfin_13.0-rc10-amd64.tar.gz']), r);

// One not listed says so, and what preview/ holds, rather than ending in silence.
r = liveServer('13.0-rc2');
check('an RC not listed: says so, with what preview/ lists, exit 1', r.status === 1 && r.downloads.length === 0 &&
    r.out.includes('no 13.0-rc2 build under') && r.out.includes('v13.0-rc1/'), r);
listing('preview/', []);
r = liveServer('13.0-rc1');
check('an empty preview/: "it lists: nothing", exit 1', r.status === 1 && r.out.includes('(it lists: nothing'), r);
fs.rmSync(path.join(site, 'preview'), { recursive: true });
r = liveServer('13.0-rc1');
check('preview/ not readable: the same message, exit 1', r.status === 1 && r.out.includes('no 13.0-rc1 build under'), r);

// unstable: the latest dated folder.
listing('unstable/', ['2026113016/', '2026120716/', 'latest-docs/']);
r = liveServer('unstable');
check('unstable: the latest weekly build', JSON.stringify(r.downloads) ===
    JSON.stringify(['unstable/2026120716/amd64/jellyfin_2026120716-amd64.tar.gz']), r);
listing('unstable/', ['latest-docs/']);
r = liveServer('unstable');
check('unstable with none listed: says so, exit 1', r.status === 1 && r.out.includes('no unstable build listed'), r);
listing('unstable/', ['2026120716/']);
r = liveServer('unstable-2026120717');
check('an unstable build not listed: says so, exit 1, no download', r.status === 1 && r.downloads.length === 0 &&
    r.out.includes('no unstable-2026120717 build under'), r);
r = liveServer('unstable-2026120716');
check('a listed unstable build: downloaded', JSON.stringify(r.downloads) ===
    JSON.stringify(['unstable/2026120716/amd64/jellyfin_2026120716-amd64.tar.gz']), r);

listing('unstable/', ['2026120716/']);
listing('preview/', ['v13.0-rc1/', 'v13.0-rc10/']);
for (const rc of ['13.0-rc1', '13.0-rc10']) listing(`preview/v${rc}/amd64/`, [`jellyfin_${rc}-amd64.tar.gz`]);

// A folder holding another build's data: a development build's database, migrated by it, isn't started on by another
// build, nor the stable data by a development build. Stable to stable (12.3 to 12.4) is Jellyfin's own upgrade.
function used(version) {
    const dir = path.join(scratch, 'live-' + runs++);
    write(path.join(dir, 'server', '.version'), version + '\n');
    fs.mkdirSync(path.join(dir, 'data'));
    return dir;
}
for (const [was, now] of [['13.0-rc1', '12.4'], ['12.4', '13.0-rc1'], ['unstable-2026113016', 'unstable'],
    ['13.0-rc1', '13.0-rc10']]) {
    r = liveServer(now, used(was));
    check(`${now} in ${was}'s folder: refused, saying why, exit 1`, r.status === 1 && r.downloads.length === 0 &&
        r.out.includes(`holds ${was}'s data`), r);
}
r = liveServer('13.0-rc1', used('13.0-rc1'));
check('the same build in its own folder: goes on', r.downloads.length === 1, r);
r = liveServer('12.4', used('12.3'));
check('a newer stable version in a stable folder: goes on', r.downloads.length === 1, r);

// ---- check-stream-change.js: the order DogEar's player rests on ----

// 12.4's own lines as its bundle has them (minified), then what a new version might make of them.
const MINIFIED = 'function(e,t,n,r){var i=U(t);i.isChangingStream=!0,i.streamInfo&&n?e.stopActiveEncodings(n).then((function(){I(0,t,r)})):I(0,t,r)}'
    + 'function I(e,t,n){var r=U(t);r.isChangingStream=!1}function be(e){if(!U(n).isChangingStream){me(n)}}';
const SOURCE = `playerData.isChangingStream = true;

            if (playerData.streamInfo && playSessionId) {
                apiClient.stopActiveEncodings(playSessionId).then(function () {});
            }
            playerData.isChangingStream = false;`;
function streamChange(text) {
    const dir = path.join(scratch, 'web-' + runs++);
    write(path.join(dir, 'chunks', 'main.bundle.js'), text);
    write(path.join(dir, 'other.js'), 'x;');
    const r = spawnSync('node', [path.join(TOOLS, 'check-stream-change.js'), dir], { encoding: 'utf8' });
    return { status: r.status, out: r.stdout + r.stderr };
}
for (const [what, text, status] of [
    ['12.4\'s bundle', MINIFIED, 0],
    ['12.4\'s source', SOURCE, 0],
    ['a second write of true', MINIFIED + 'q.isChangingStream=!0;', 1],
    ['a write of something else', MINIFIED + 'q.isChangingStream=z;', 1],
    ['a second write, by its name in brackets', MINIFIED + 'q["isChangingStream"]=!0;', 1],
    ['a second write, in an object', MINIFIED + 'Object.assign(q,{isChangingStream:!0});', 1],
    ['a second write, only where it isn\'t set', MINIFIED + 'q.isChangingStream||=!0;', 1],
    ['another use of streamInfo before the request', MINIFIED.replace('i.streamInfo&&n?', 'i.streamInfo&&g(i),n?'), 1],
    ['a second look at streamInfo before the request', MINIFIED.replace('i.streamInfo&&n?', 'i.streamInfo&&n||i.streamInfo?'), 1],
    ['a call between the write and the look', MINIFIED.replace('=!0,', '=!0,f(i),'), 1],
    ['the look before the write', 'var s=i.streamInfo&&n;i.isChangingStream=!0,s?e.stopActiveEncodings(n):I()', 1],
    ['another player\'s streamInfo', MINIFIED.replace('i.streamInfo', 'o.streamInfo'), 1],
    ['another player\'s streamInfo, its name the end of the first one\'s', MINIFIED.replace('i.isChangingStream=!0', 'ai.isChangingStream=!0'), 1],
    ['no look at streamInfo', MINIFIED.replace('i.streamInfo&&n', 'n'), 1],
    ['no isChangingStream at all', 'x;', 1]
]) {
    r = streamChange(text);
    check(`check-stream-change: ${what}: exit ${status}`, r.status === status && (status === 0 || r.out.includes("DogEar's player rests on that order")), r);
}
r = spawnSync('node', [path.join(TOOLS, 'check-stream-change.js'), path.join(scratch, 'nowhere')], { encoding: 'utf8' });
check('check-stream-change: no such folder: exit 2', r.status === 2 && r.stdout.includes('no folder'), r.stdout);

// ---- dev-check.sh ----

// A copy of the repository's tools with stand-ins for live-server.sh (it logs what it was given, and prints its last
// line as the real one does), live-media.py and live-pages.js; not a git repository, so the worktree can't be made.
const root = path.join(scratch, 'root');
const given = path.join(scratch, 'given.log');
write(path.join(root, 'tools', 'dev-check.sh'), fs.readFileSync(path.join(TOOLS, 'dev-check.sh'), 'utf8'), 0o755);
write(path.join(root, 'tools', 'build-lock.sh'), fs.readFileSync(path.join(TOOLS, 'build-lock.sh'), 'utf8'));
write(path.join(root, 'tools', 'live-server.sh'), `#!/bin/bash
[ "\${1:-}" = stop ] && exit 0
echo "version=$JELLYFIN_VERSION dir=\${JELLYFIN_LIVE_DIR:-unset}" >> "${given}"
d=\${JELLYFIN_LIVE_DIR:-${scratch}/dev-$JELLYFIN_VERSION}
mkdir -p "$d/server/jellyfin" && echo "$JELLYFIN_VERSION" > "$d/server/.version"
echo "Jellyfin $JELLYFIN_VERSION at http://127.0.0.1:8096/web/ (admin / live-test); log: $d/server.log"
`, 0o755);
write(path.join(root, 'tools', 'live-media.py'), '#!/bin/bash\nexit 0\n', 0o755);
write(path.join(root, 'tools', 'live-pages.js'), '');
write(path.join(root, 'tools', 'check-stream-change.js'), `console.log('reads ' + process.argv[2]); process.exit(/rc3/.test(process.argv[2]) ? 1 : 0);`);
function devCheck(args, env) {
    fs.rmSync(given, { force: true });
    const r = spawnSync('bash', [path.join(root, 'tools', 'dev-check.sh'), ...args], { encoding: 'utf8', cwd: root,
        env: { ...process.env, JELLYFIN_LIVE_PASSWORD: 'not-the-live-one', ...env } });
    return { status: r.status, out: r.stdout + r.stderr, given: fs.existsSync(given) ? fs.readFileSync(given, 'utf8').trim() : '' };
}

// A JELLYFIN_LIVE_DIR left exported (README's way for a plugin's own checks) doesn't put this build over its data.
r = devCheck(['13.0-rc2'], { JELLYFIN_LIVE_DIR: path.join(scratch, 'someone-elses') });
check('dev-check: the build runs in its own folder, whatever JELLYFIN_LIVE_DIR says',
    r.given === 'version=13.0-rc2 dir=unset', r);
// A worktree it can't make is named as the failure, rather than a compile of a project that isn't there.
check('dev-check: a worktree it can\'t make fails as that', /FAIL a worktree of HEAD/.test(r.out) &&
    !/compiles against/.test(r.out), r.out);
check('dev-check: ends naming the build and its folder', r.out.includes(`Jellyfin 13.0-rc2 (in ${scratch}/dev-13.0-rc2)`), r.out);
// The build's own jellyfin-web is read, and a changed order is a failed check.
check('dev-check: the build\'s jellyfin-web read for the order of a change of stream', r.out.includes(`reads ${scratch}/dev-13.0-rc2/server/jellyfin/jellyfin-web`)
    && /ok {3}jellyfin-web changes a stream in the order/.test(r.out), r.out);
r = devCheck(['13.0-rc3']);
check('dev-check: that order changed: a failed check, exit 1', r.status === 1 && /FAIL jellyfin-web changes a stream in the order/.test(r.out), r.out);
// The names live-server.sh takes as a development build, and no other.
r = devCheck(['12.4']);
check('dev-check: a stable version is refused, exit 2', r.status === 2 && r.given === '', r);
r = devCheck([]);
check('dev-check: no build named is refused, exit 2', r.status === 2 && r.given === '', r);
for (const name of ['unstablee', 'unstable2026120716']) {
    r = devCheck([name]);
    check(`dev-check: ${name} isn't a build name, exit 2`, r.status === 2 && r.given === '', r);
}
r = devCheck(['13.0-rc.1']);
check('dev-check: an RC spelled 13.0-rc.1 goes to live-server.sh', r.given === 'version=13.0-rc.1 dir=unset', r);

// The compile, in a git repository of two plugins, with a stand-in dotnet: Directory.Build.targets' warning (a DLL the
// build lacks) is shown whether the compile passes or fails, and a failure's errors with it.
const repo = path.join(scratch, 'repo');
fs.cpSync(root, repo, { recursive: true });
write(path.join(repo, 'Good', 'Jellyfin.Plugin.Good', 'Jellyfin.Plugin.Good.csproj'), '<Project />\n');
write(path.join(repo, 'Bad', 'Jellyfin.Plugin.Bad', 'Jellyfin.Plugin.Bad.csproj'), '<Project />\n');
const fakeDotnet = path.join(scratch, 'dotnet-bin');
write(path.join(fakeDotnet, 'dotnet'), `#!/bin/bash
echo "/x/Directory.Build.targets(70,5): warning : JellyfinRefDir: /dlls has no Jellyfin.Extensions.dll, compiling without it [$2]"
case $2 in *Bad*) echo "/x/Bad.cs(1,1): error CS0246: The type or namespace name 'Extensions' could not be found"; exit 1 ;; esac
`, 0o755);
for (const g of [['init', '-q'], ['add', '-A'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'two plugins']]) {
    spawnSync('git', g, { cwd: repo });
}
r = spawnSync('bash', [path.join(repo, 'tools', 'dev-check.sh'), '13.0-rc2'], { encoding: 'utf8', cwd: repo,
    env: { ...process.env, PATH: `${fakeDotnet}:${process.env.PATH}`, JELLYFIN_LIVE_PASSWORD: 'not-the-live-one' } });
const compiled = r.stdout + r.stderr;
const warned = (name) => new RegExp(`JellyfinRefDir: /dlls has no Jellyfin\\.Extensions\\.dll[^\\n]*${name}[^\\n]*\\n(?:  .*\\n)*(?:ok  |FAIL) ${name} compiles`).test(compiled);
check('dev-check: a compile that passes shows the warning of a DLL the build lacks', warned('Good') && /ok {3}Good compiles against 13\.0-rc2/.test(compiled), compiled);
check('dev-check: a compile that fails shows that warning and its errors', warned('Bad') && /error CS0246/.test(compiled)
    && /FAIL Bad compiles against 13\.0-rc2/.test(compiled), compiled);

// (Its state from /proc: the tests never yield to node's event loop, so a killed child is a zombie, not an exit.)
const state = (pid) => { try { return fs.readFileSync(`/proc/${pid}/stat`, 'utf8').replace(/^.*\) /, '')[0]; } catch { return 'gone'; } };
if (sentinel) check('a live server running beside the tests is still running', 'RS'.includes(state(sentinel.pid)), state(sentinel.pid));

console.log(`dev-builds: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
