// tools/live-two-copies.sh takes the build lock itself (the root's CLAUDE.md, The lock), as build.sh does: run bare, it
// waits with a message while another conversation holds the lock, then goes on; under an outer `flock -o` it doesn't
// wait for itself. Either way tools/live-server.sh then starts under the lock instead of refusing. And a CDPATH naming a
// folder with its own ServerControlInterface/tools (a decoy one in scratch) doesn't move the script out of its checkout.
// Copies of the scripts run in a made-up git repository, with a stand-in pgrep (no live server is stopped) and curl
// (nothing is downloaded), and no zip in artifacts/, so live-server.sh stops at "missing" once it is past the lock; the
// lock they take is that repository's, never this one's, and the live folder is a scratch one.
// Linux only, as tools/build-lock.sh (flock(1) and /proc): without flock nothing is locked, and this suite has nothing to
// check.
// Run: node ServerControlInterface/tests/js/two-copies.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { checks } = require('../../../tools/checks');
const { onlyScratchGit } = require('../../../tools/scratch-git');

if (spawnSync('flock', ['--version']).error) {
    console.log('no flock(1) here: tools/build-lock.sh locks nothing, so there is nothing to check');
    console.log('0 passed, 0 failed');
    process.exit(0);
}

const ROOT = path.join(__dirname, '..', '..', '..');
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sci-two-copies-test-')));
const holders = [];
process.on('exit', () => {
    for (const h of holders) h.kill('SIGKILL');
    fs.rmSync(scratch, { recursive: true, force: true });
});

const { check, run } = checks();
const write = (file, text, mode) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode: mode || 0o644 });
};
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// As a git hook's environment does, this names a folder of another repository: git init below must not make it.
const hookObjects = path.join(scratch, 'hook-objects');
process.env.GIT_OBJECT_DIRECTORY = hookObjects;
// The environment: git finds only the made-up repository, no lock is named from outside, the live folder is scratch.
onlyScratchGit(scratch);
const env = { ...process.env, JELLYFIN_LIVE_DIR: path.join(scratch, 'live') };
delete env.JELLYFIN_LIVE_PLUGINS;
delete env.CDPATH; // the caller's shell's: the CDPATH case below sets its own
const bin = path.join(scratch, 'bin');
write(path.join(bin, 'pgrep'), '#!/bin/bash\nexit 1\n', 0o755);
write(path.join(bin, 'curl'), '#!/bin/bash\nexit 22\n', 0o755);
env.PATH = bin + ':' + env.PATH;

// The made-up repository: the scripts as they are now and the plugin's build.yaml, nothing built.
const repo = path.join(scratch, 'repo');
const SCRIPT = 'ServerControlInterface/tools/live-two-copies.sh';
for (const f of ['tools/build-lock.sh', 'tools/live-server.sh', SCRIPT, 'ServerControlInterface/build.yaml']) {
    write(path.join(repo, f), fs.readFileSync(path.join(ROOT, f), 'utf8'), 0o755);
}
spawnSync('git', ['init', '-q'], { cwd: repo, env });
const LOCK = path.join(repo, '.git', 'build.lock');

function runIn(args) {
    const start = Date.now();
    const r = spawnSync(args[0], args.slice(1), { cwd: repo, encoding: 'utf8', env, timeout: 20000 });
    return { status: r.status, out: r.stdout, err: r.stderr, ms: Date.now() - start };
}
// Another conversation holding the lock for ms, from a process that isn't the caller's parent.
function holdFor(ms) {
    const h = spawn('flock', ['-o', LOCK, 'sleep', String(ms / 1000)], { stdio: 'ignore' });
    holders.push(h);
    for (let i = 0; i < 200 && spawnSync('flock', ['-n', LOCK, 'true']).status === 0; i++) sleepMs(10);
    return h;
}
const isHeld = () => spawnSync('flock', ['-n', LOCK, 'true']).status !== 0;
const waited = (r) => /waiting for the build lock \(.*build\.lock\), held by pid \d+ in .*: flock -o .*sleep/.test(r.err);
// Past the lock: live-server.sh went on to look for the plugin's zip, instead of refusing to start outside the lock.
const started = (r) => /missing .*servercontrolinterface_.*\.zip/.test(r.err) && !r.err.includes('only under the build lock');

run(async () => {
    check('run from a git hook: git makes nothing in the repository the hook names', !fs.existsSync(hookObjects));
    let r = runIn(['bash', SCRIPT]);
    check('bare, with the lock free: takes it and starts the server under it', r.status === 1 && !waited(r) && started(r), r);
    holdFor(1500);
    // A holder that hasn't taken the lock yet (a loaded machine) would fail the next check against the script instead.
    check('setup: another process holds the lock', isHeld());
    r = runIn(['bash', SCRIPT]);
    check('bare, with the lock held: says who holds it, waits, then starts under it', r.status === 1 && waited(r) &&
        r.ms >= 1000 && started(r), r);
    r = runIn(['flock', '-o', LOCK, 'bash', SCRIPT]);
    check('under an outer flock -o: doesn\'t wait for itself', r.status === 1 && !waited(r) && r.ms < 10000 && started(r), r);
    r = runIn(['flock', '-o', LOCK, 'bash', '-c', `bash ${SCRIPT}`]);
    check('under an outer flock -o bash -c: doesn\'t wait for itself', r.status === 1 && !waited(r) && r.ms < 10000 &&
        started(r), r);
    // A CDPATH holding a folder that also has ServerControlInterface/tools (another checkout, say): cd from the script's
    // relative path must not go there (live-two-copies.sh cds with CDPATH=, build-lock.sh unsets it). Under the outer
    // flock -o, as the cases above.
    const decoy = path.join(scratch, 'decoy');
    fs.mkdirSync(path.join(decoy, 'ServerControlInterface', 'tools'), { recursive: true });
    env.CDPATH = decoy;
    r = runIn(['flock', '-o', LOCK, 'bash', SCRIPT]);
    delete env.CDPATH;
    check('with a CDPATH that has its own ServerControlInterface/tools: works in its own checkout', r.status === 1 &&
        started(r), r);
    // The newer copy still building when the run ends (the server's start failed): the trap stops the build and goes on
    // to stop the server and clean up, the run ending with the start's status. A stand-in dotnet that builds for 10 s,
    // and a stand-in rm that notes what the trap removes.
    const slow = path.join(scratch, 'slow-bin');
    const removed = path.join(scratch, 'removed');
    write(path.join(slow, 'dotnet'), '#!/bin/bash\nsleep 10\n', 0o755);
    write(path.join(slow, 'rm'), `#!/bin/bash\necho "$*" >> '${removed}'\nexec /bin/rm "$@"\n`, 0o755);
    const path0 = env.PATH;
    env.PATH = slow + ':' + path0;
    r = runIn(['flock', '-o', LOCK, 'bash', SCRIPT]);
    env.PATH = path0;
    const cleaned = fs.existsSync(removed) ? fs.readFileSync(removed, 'utf8') : '';
    check('the run ending while the newer copy builds: the build stopped, then the server and the files cleaned up, the start\'s status kept',
        r.status === 1 && started(r) && r.ms < 8000 && /-rf .*servercontrolinterface_/.test(cleaned), { status: r.status, ms: r.ms, cleaned });
});
