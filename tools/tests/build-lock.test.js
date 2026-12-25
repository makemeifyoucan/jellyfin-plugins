// The build lock (tools/build-lock.sh): build.sh and tools/dev-check.sh take <git folder>/build.lock themselves, wait
// with a message while another conversation holds it, and don't wait for themselves under an outer
// `flock -o <lock> bash -c '...'`; tools/live-server.sh starts a server only under it, and its stop takes it.
// Copies of the scripts run in a made-up git repository, with a stand-in pgrep (no live server is stopped) and curl
// (nothing is downloaded); the lock they take is that repository's, never this one's.
// Run: node tools/tests/build-lock.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { onlyScratchGit } = require('../scratch-git');

const ROOT = path.join(__dirname, '..', '..');
const scratch = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'build-lock-test-')));
const holders = [];
process.on('exit', () => {
    for (const h of holders) end(h);
    fs.rmSync(scratch, { recursive: true, force: true });
});

let pass = 0, fail = 0;
function check(name, ok, detail) {
    if (ok) { pass++; } else { fail++; console.log('FAIL', name, detail === undefined ? '' : JSON.stringify(detail)); }
}
const write = (file, text, mode) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode: mode || 0o644 });
};
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

// The environment: git finds only the made-up repository, and no lock is named from outside.
onlyScratchGit(scratch);
const env = { ...process.env };
const bin = path.join(scratch, 'bin');
const pgrepLog = path.join(scratch, 'pgrep.log');
write(path.join(bin, 'pgrep'), `#!/bin/bash\necho pgrep >> "${pgrepLog}"\nexit 1\n`, 0o755);
write(path.join(bin, 'curl'), '#!/bin/bash\nexit 22\n', 0o755);
env.PATH = bin + ':' + env.PATH;

// The made-up repository: the scripts as they are now, one plugin, one commit (so a worktree can be made).
const repo = path.join(scratch, 'repo');
for (const f of ['build.sh', 'tools/build-lock.sh', 'tools/lock-path.sh', 'tools/live-server.sh', 'tools/dev-check.sh']) {
    write(path.join(repo, f), fs.readFileSync(path.join(ROOT, f), 'utf8'), 0o755);
}
write(path.join(repo, 'Alpha', 'build.yaml'), 'name: "Alpha"\nversion: "1.0.0.0"\n');
const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args],
    { cwd: repo, env, encoding: 'utf8' });
git('init', '-q');
git('add', '.');
git('commit', '-qm', 'scripts');
const LOCK = path.join(repo, '.git', 'build.lock');

const helper = path.join(repo, 'tools', 'build-lock.sh');
// The helper's functions, under the shell options of the scripts that source it.
const sourced = (script) => ['-c', `set -euo pipefail; . "${helper}"; ${script}`];
function bash(script, opts = {}) {
    const r = spawnSync('bash', sourced(script), { cwd: opts.cwd || repo, encoding: 'utf8',
        env: { ...env, ...opts.env }, timeout: 20000 });
    return { status: r.status, out: (r.stdout || '').trim(), err: r.stderr || '' };
}
function run(args, opts = {}) {
    const r = spawnSync(args[0], args.slice(1), { cwd: opts.cwd || repo, encoding: 'utf8', env: { ...env, ...opts.env },
        timeout: opts.timeout || 20000 });
    return { status: r.status, out: r.stdout, err: r.stderr };
}
// A command run as another conversation would, through an outer flock of the lock.
const underLock = (args, opts) => run(['flock', '-o', LOCK, ...args], opts);
// Another conversation holding the lock, from a process that isn't the caller's parent, in a process group of its own:
// returned once it holds it. It holds it until release(), never for a set time: beside other suites, a script can take
// seconds to get as far as the lock (the 60 s only end one this test left behind).
const lockFree = () => spawnSync('flock', ['-n', LOCK, 'true']).status === 0;
function hold(cmd, args, opts) {
    const h = spawn(cmd, args, { stdio: 'ignore', detached: true, ...opts });
    holders.push(h);
    for (let i = 0; i < 1000 && lockFree(); i++) sleepMs(10);
    return h;
}
const holdLock = () => hold('flock', ['-o', LOCK, 'sleep', '60']);
// Ends a process this test started, with its whole group.
function end(h) {
    try { process.kill(-h.pid, 'SIGKILL'); } catch { /* gone already */ }
}
// Ends a holder, and returns once the lock is free, so that the next holder taken is the one a check expects.
function release(h) {
    end(h);
    for (let i = 0; i < 1000 && !lockFree(); i++) sleepMs(10);
}
// Runs a command that should wait for a holder: the holder lets go only once the command has said that it waits (or has
// ended, or after 15 s), and a little later. `waiting`: the command still ran then. The rest as run() gives it.
function runBehind(args, opts = {}) {
    const h = holdLock();
    const err = path.join(scratch, 'behind.err');
    const r = run(['bash', '-c', `"$@" 2> "${err}" & pid=$!
        for ((i = 0; i < 1500; i++)); do
            grep -q '^waiting for the build lock' "${err}" || ! kill -0 $pid 2> /dev/null && break
            sleep 0.01
        done
        sleep 0.2
        kill -0 $pid 2> /dev/null && echo STILL-WAITING
        kill -KILL -- -${h.pid}
        wait $pid`, 'bash', ...args], { ...opts, timeout: 60000 });
    release(h);
    const waiting = r.out.startsWith('STILL-WAITING\n');
    return { status: r.status, out: r.out.replace(/^STILL-WAITING\n/, ''), err: fs.readFileSync(err, 'utf8'), waiting,
        holder: h.pid };
}
// Runs a command that shouldn't wait, while another holds the lock. `held`: the lock was still held when it ended.
function runBeside(args, opts) {
    const h = holdLock();
    const r = run(args, opts);
    r.held = !lockFree();
    release(h);
    return r;
}
// How many holders the waiting message names.
const namedCount = (r) => (r.err.match(/held by pid/g) || []).length;
const waited = (r) => /waiting for the build lock \(.*build\.lock\), held by pid \d+ in .*: flock -o .*sleep/.test(r.err);

// ---- where the lock is ----

let r = bash('build_lock_path .');
check('path: the repository\'s git folder', r.out === LOCK, r);
git('worktree', 'add', '-q', path.join(scratch, 'wt'));
r = bash('build_lock_path .', { cwd: path.join(scratch, 'wt') });
check('path: a worktree shares the main checkout\'s lock', r.out === LOCK, r);
fs.mkdirSync(path.join(scratch, 'nogit'));
r = bash('build_lock_path .', { cwd: path.join(scratch, 'nogit') });
check('path: none outside a git repository', r.status === 0 && r.out === '', r);
r = bash('build_lock_path .', { env: { JELLYFIN_PLUGINS_BUILD_LOCK: '/x/y.lock' } });
check('path: JELLYFIN_PLUGINS_BUILD_LOCK names another', r.out === '/x/y.lock', r);

// Under a CDPATH (a user's CDPATH=~, say, with dotfiles kept in ~/.git): cd searches it for a relative folder that
// doesn't start with ./ or ../ (git's .git, from the repository's root) and prints the folder it found, so the path
// must not move to the decoy's .git or take in the printed line.
const decoy = path.join(scratch, 'decoy');
fs.mkdirSync(path.join(decoy, '.git'), { recursive: true });
fs.mkdirSync(path.join(decoy, 'tools'), { recursive: true });
r = bash('build_lock_path .', { env: { CDPATH: decoy } });
check('path: a CDPATH with another .git changes nothing', r.status === 0 && r.out === LOCK && r.err === '', r);
r = bash('build_lock_path .', { env: { CDPATH: '/tmp:.' } });
check('path: a CDPATH that cd prints from changes nothing', r.status === 0 && r.out === LOCK && r.err === '', r);
// tools/lock-path.sh: the path as a command, for the docs' `flock -o "$(tools/lock-path.sh)"`. The lock of the
// repository the script is in, wherever it is run from and under a CDPATH; nothing, and exit 1, where there is none.
const lockPath = (opts) => run(['bash', '-c', 'tools/lock-path.sh'], opts);
r = lockPath();
check('lock-path.sh: prints the lock', r.status === 0 && r.out === LOCK + '\n' && r.err === '', r);
r = lockPath({ env: { CDPATH: decoy } });
check('lock-path.sh: under a CDPATH with another .git and tools/, the same lock', r.status === 0 && r.out === LOCK + '\n', r);
r = run([path.join(repo, 'tools', 'lock-path.sh')], { cwd: path.join(scratch, 'nogit') });
check('lock-path.sh: run from outside the repository, its repository\'s lock', r.status === 0 && r.out === LOCK + '\n', r);
r = lockPath({ cwd: path.join(scratch, 'wt') });
check('lock-path.sh: a worktree\'s copy names the main checkout\'s lock', r.status === 0 && r.out === LOCK + '\n', r);
fs.mkdirSync(path.join(scratch, 'loose', 'tools'), { recursive: true });
for (const f of ['build-lock.sh', 'lock-path.sh']) {
    fs.copyFileSync(path.join(repo, 'tools', f), path.join(scratch, 'loose', 'tools', f));
}
r = run(['bash', 'tools/lock-path.sh'], { cwd: path.join(scratch, 'loose') });
check('lock-path.sh: outside a git repository, nothing and exit 1', r.status === 1 && r.out === '', r);
// The form the docs give for flock -o (CLAUDE.md, README), run at the repository's root: this lock, under a CDPATH.
for (const doc of ['CLAUDE.md', 'README.md']) {
    const text = fs.readFileSync(path.join(ROOT, doc), 'utf8');
    const forms = text.match(/flock -o "[^"]*"/g) || [];
    check(`path: ${doc} gives flock -o one form, tools/lock-path.sh`, forms.length > 0
        && forms.every(f => f === 'flock -o "$(tools/lock-path.sh)"'), forms);
}

// ---- who holds it ----

r = bash(`build_lock_held "${LOCK}" && echo held || echo free`);
check('held: free when nobody holds it', r.out === 'free', r);
r = underLock(['bash', '-c', `. "${helper}"; build_lock_held "${LOCK}" && echo held || echo free`]);
check('held: under an outer flock -o', r.out.trim() === 'held', r);
r = underLock(['bash', '-c', `bash -c '. "${helper}"; build_lock_held "${LOCK}" && echo held || echo free'`]);
check('held: two processes below the holder', r.out.trim() === 'held', r);
let h = holdLock();
r = bash(`build_lock_held "${LOCK}" && echo held || echo free`);
check('held: not by a process this one doesn\'t run under', r.out === 'free', r);
release(h);
// A shell that took it through a descriptor: /proc/locks names the flock(1) that took it, long gone.
r = run(['bash', '-c', `exec 9>>"${LOCK}"; flock 9; bash -c '. "${helper}"; build_lock_held "${LOCK}" && echo held || echo free'`]);
check('held: by a parent shell that took it through a descriptor', r.out.trim() === 'held', r);
// A parent with the file open that doesn't hold it: unlocked, or refused by flock -n while another holds it.
r = run(['bash', '-c', `exec 9>>"${LOCK}"; flock 9; flock -u 9; flock -o "${LOCK}" sleep 1 & sleep 0.3; bash -c '. "${helper}"; build_lock_held "${LOCK}" && echo held || echo free'; wait`]);
check('held: not by a parent that has the file open but unlocked it', r.out.trim() === 'free', r);
h = holdLock();
r = run(['bash', '-c', `exec 9>>"${LOCK}"; flock -n 9; bash -c '. "${helper}"; build_lock_held "${LOCK}" && echo held || echo free'`]);
check('held: not by a parent whose flock -n was refused', r.out.trim() === 'free', r);
release(h);
// The waiting message names the holder: flock(1), under flock -o.
// By its path alone: no /proc/locks key to fall back on.
r = runBehind(['bash', ...sourced(`build_lock_key() { return 1; }; build_lock_take "${LOCK}" true`)]);
check('take: names the holder by its path, flock(1) under flock -o',
    waited(r) && r.err.includes(`held by pid ${r.holder} in `), r);
// With no holder to name (another user's, say): it says it waits, without one. A stand-in flock -n finds the lock taken
// (exec runs the real one, on a lock that is free).
const taken = 'flock() { return 1; }; ';
r = bash(`${taken}build_lock_holders() { :; }; build_lock_take "${LOCK}" true`);
check('take, no holder found: says it waits, without one', r.err === `waiting for the build lock (${LOCK})\n`, r);
// A shell that took it through a descriptor (/proc/locks names the flock(1) that took it, long gone), with a second
// descriptor of it and children that share both: the shell alone is named, once, with its folder and command. It ends
// with wait, so bash stays their parent (it would exec a last sleep). It holds the lock well past the check, however
// slow the start: the waiter is stopped once it has said who holds it, then the holder's whole group.
h = hold('bash', ['-c', `exec 9>>"${LOCK}"; flock 9; exec 3>&9; sleep 20 & sleep 20 & wait`],
    { cwd: scratch });
// Its children, from each process's PPid (no pgrep needed).
const ppid = (pid) => {
    try { return /^PPid:\s+(\d+)/m.exec(fs.readFileSync(`/proc/${pid}/status`, 'utf8'))[1]; } catch { return ''; }
};
const children = () => fs.readdirSync('/proc').filter((p) => /^\d+$/.test(p) && ppid(p) === String(h.pid)).length;
for (let i = 0; i < 200 && children() < 2; i++) sleepMs(10);
const shared = children() >= 2;
// The waiter runs on its own, its messages to a file, and is stopped once it has said who holds it: when it has become
// the flock(1) that waits (or after 10 s).
const errFile = path.join(scratch, 'waiter.err');
const errFd = fs.openSync(errFile, 'w');
const w = spawn('bash', sourced(`build_lock_take "${LOCK}" true`),
    { cwd: repo, env, stdio: ['ignore', 'ignore', errFd], detached: true });
fs.closeSync(errFd);
holders.push(w);
const comm = () => { try { return fs.readFileSync(`/proc/${w.pid}/comm`, 'utf8').trim(); } catch { return ''; } };
for (let i = 0; i < 1000 && comm() !== 'flock'; i++) sleepMs(10);
r = { err: fs.readFileSync(errFile, 'utf8') };
w.kill('SIGKILL');
release(h);
check('take, held by a shell\'s two descriptors: names the shell alone, once, with its folder and command',
    shared && namedCount(r) === 1 && r.err.includes(`held by pid ${h.pid} in ${scratch}: bash -c exec 9>>`) &&
    !r.err.includes('No such file'), { shared, ...r });
// When the path finds none (another user's holder, root's under sudo, a find without -printf: a stand-in find), the
// holder is found through /proc/locks, where its device matches stat's (not on btrfs subvolumes or overlayfs).
// Where this folder is on one of those, /proc/locks names nobody either, and the bare waiting line is expected.
const key = bash(`build_lock_key "${LOCK}"`).out;
h = holdLock();
const keyed = fs.readFileSync('/proc/locks', 'utf8').split('\n').some((l) => l.trim().split(/\s+/)[5] === key);
release(h);
r = runBehind(['bash', ...sourced(`find() { :; }; build_lock_take "${LOCK}" true`)]);
check('take, none found by path: names the holder /proc/locks names', keyed
    ? waited(r) && r.err.includes(`held by pid ${r.holder} in `) : r.err === `waiting for the build lock (${LOCK})\n`,
{ keyed, ...r });
// Another user's holder (root's under sudo, say) is named with its command, without the folder this user can't read:
// a stand-in readlink can't read it either.
r = bash(`${taken}build_lock_held() { return 1; }; build_lock_holders() { echo ${process.pid}; }; ` +
    `readlink() { return 1; }; build_lock_take "${LOCK}" true`);
check('take, a holder whose folder can\'t be read: named with its command', r.err.startsWith(
    `waiting for the build lock (${LOCK}), held by pid ${process.pid}: ${process.argv0}`), r);
// A holder gone between the lookup and the message is left out, and with nobody left, nobody is named.
r = bash(`${taken}build_lock_holders() { echo 999999999; }; build_lock_take "${LOCK}" true`);
check('take, a holder gone since: not named', r.err === `waiting for the build lock (${LOCK})\n`, r);

// ---- build.sh ----

// --plugin with no such folder: refused (exit 2) right after the lock, so a run shows whether it waited.
r = run(['bash', 'build.sh', '--plugin', 'Missing']);
check('build.sh: takes a free lock and goes on', r.status === 2 && r.err.includes('no plugin folder Missing') &&
    !waited(r), r);
r = runBehind(['bash', 'build.sh', '--plugin', 'Missing']);
check('build.sh: waits for another holder, saying who, then goes on', r.status === 2 && waited(r) && r.waiting &&
    r.err.includes('no plugin folder Missing'), r);
r = runBeside(['bash', 'build.sh', '--plugin', 'Missing'], { env: { JELLYFIN_PLUGINS_BUILD_LOCK: path.join(scratch, 'other.lock') } });
check('build.sh: JELLYFIN_PLUGINS_BUILD_LOCK\'s lock instead', r.status === 2 && !waited(r) && r.held, r);
r = underLock(['bash', 'build.sh', '--plugin', 'Missing']);
check('build.sh: under an outer flock -o, doesn\'t wait for itself', r.status === 2 && !waited(r) &&
    r.err.includes('no plugin folder Missing'), r);
// From another folder, by a relative path: run again through flock, it still finds itself.
r = run(['bash', '../repo/build.sh', '--plugin', 'Missing'], { cwd: path.join(scratch, 'nogit') });
check('build.sh: run by a relative path from elsewhere', r.status === 2 && r.err.includes('no plugin folder Missing'), r);

// ---- dev-check.sh ----

// For "unstable", it starts the server first: the made-up repository's live-server.sh finds no zip for Alpha (exit 1).
r = runBeside(['bash', 'tools/dev-check.sh', '13.0']);
check('dev-check.sh: a wrong argument gets its usage at once, without waiting', r.status === 2 && !waited(r) &&
    r.held && r.out.includes('usage:'), r);
r = runBehind(['bash', 'tools/dev-check.sh', 'unstable']);
check('dev-check.sh: waits for another holder, then goes on', r.status === 1 && waited(r) && r.waiting &&
    r.out.includes('FAIL the server starts') && r.out.includes('missing'), r);
r = underLock(['bash', 'tools/dev-check.sh', 'unstable']);
check('dev-check.sh: under an outer flock -o, doesn\'t wait for itself', r.status === 1 && !waited(r) &&
    r.out.includes('FAIL the server starts'), r);

// ---- live-server.sh ----

// JELLYFIN_LIVE_PLUGINS=Bogus: a start that passes the lock stops at once on the name, before any download.
r = run(['bash', 'tools/live-server.sh'], { env: { JELLYFIN_LIVE_PLUGINS: 'Bogus' } });
check('live-server.sh: a start without the lock is refused, naming the command', r.status === 1 &&
    r.err.includes(`flock -o ${LOCK} bash -c 'trap "./tools/live-server.sh stop" EXIT`) && !r.err.includes('Bogus'), r);
// Called by a relative path under a CDPATH with a tools/ folder elsewhere: its root is still this repository.
r = run(['bash', 'tools/live-server.sh'], { env: { JELLYFIN_LIVE_PLUGINS: 'Bogus', CDPATH: decoy } });
check('live-server.sh: under a CDPATH, the same refusal, naming this lock', r.status === 1 &&
    r.err.includes(`flock -o ${LOCK} bash -c`), r);
// The other scripts called by a relative path under that CDPATH: each still works from this repository, and prints no
// folder cd found there. check-moves.sh stops on an unknown option; npm-install.sh offline finds the packages current.
r = run(['bash', 'tools/check-moves.sh', '--bogus'], { cwd: ROOT, env: { CDPATH: decoy } });
check('check-moves.sh: under a CDPATH, from this repository, printing no folder', r.status === 2 && r.out === ''
    && r.err === 'unknown option: --bogus\n', r);
r = run(['bash', 'tools/npm-install.sh', 'offline'], { cwd: ROOT, env: { CDPATH: decoy } });
check('npm-install.sh: under a CDPATH, from this repository, printing no folder', r.status === 0 && r.out === '', r);
// The command it gives is pasted as it is: a lock's path with a space in it is quoted.
const spaced = path.join(scratch, 'with space');
for (const f of ['tools/build-lock.sh', 'tools/live-server.sh']) {
    write(path.join(spaced, f), fs.readFileSync(path.join(ROOT, f), 'utf8'), 0o755);
}
spawnSync('git', ['init', '-q'], { cwd: spaced, env });
r = run(['bash', 'tools/live-server.sh'], { cwd: spaced, env: { JELLYFIN_LIVE_PLUGINS: 'Bogus' } });
const quoted = path.join(spaced, '.git', 'build.lock').replace(/ /g, '\\ ');
check('live-server.sh: a lock\'s path with a space is quoted in the command it gives', r.status === 1 &&
    r.err.includes(`flock -o ${quoted} bash -c`), { quoted, r });
r = underLock(['bash', 'tools/live-server.sh'], { env: { JELLYFIN_LIVE_PLUGINS: 'Bogus' } });
check('live-server.sh: a start under the lock goes on', r.status === 1 && r.err.includes('"Bogus" isn\'t a plugin folder') &&
    !r.err.includes('build lock'), r);
fs.rmSync(pgrepLog, { force: true });
r = runBehind(['bash', 'tools/live-server.sh', 'stop']);
check('live-server.sh: stop waits for another holder, then stops', r.status === 0 && waited(r) && r.waiting &&
    fs.existsSync(pgrepLog), r);
fs.rmSync(pgrepLog, { force: true });
r = underLock(['bash', 'tools/live-server.sh', 'stop']);
check('live-server.sh: stop under the lock (a check\'s trap) stops at once', r.status === 0 && !waited(r) &&
    fs.existsSync(pgrepLog), r);

console.log(`build-lock: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
