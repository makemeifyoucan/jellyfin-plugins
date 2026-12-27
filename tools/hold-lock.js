'use strict';
// For a test of a script that takes the build lock (tools/build-lock.sh): holds a scratch repository's lock as another
// conversation would, and runs the script behind it.
//   const { lockHolder } = require('../hold-lock');
//   const { run, underLock, runBehind, waited } = lockHolder({ lock, cwd, env });
//   lock, cwd, env            the scratch lock, and the folder and environment commands run in
//   run(args, opts)           runs a command: { status, out, err }. opts: cwd, env (added to the one above), seconds
//                             (20): after them its whole process group is killed, and status is null
//   underLock(args, opts)     run, under an outer `flock -o` of the lock
//   runBehind(args, opts, h)  run (60 seconds), for a command that should wait for the holder h (a new holdLock()).
//                             Also gives `waiting` (it did wait) and `holder` (h's pid)
//   waited(r)                 whether r.err has the waiting message, naming a holdLock()
//   holdLock()                another conversation holding the lock, returned once it holds it
//   hold(cmd, args, opts)     the same with a holder of the test's own (opts: spawn's)
//   release(h)                ends a holder, and returns once the lock is free
//   lockFree(), until(ok)     whether the lock is free; waits up to 10 s for ok() to be true, and returns it
// Every holder still there is ended when the test exits. Needs flock(1), timeout(1) and /proc, as the lock does.
const { spawn, spawnSync } = require('child_process');

const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const until = (ok) => { for (let i = 0; i < 1000 && !ok(); i++) sleepMs(10); return ok(); };
const waited = (r) => /waiting for the build lock \(.*build\.lock\), held by pid \d+ in .*: flock -o .*sleep/.test(r.err);

// Ends a holder, with its whole process group.
function end(h) {
    try { process.kill(-h.pid, 'SIGKILL'); } catch { /* gone already */ }
}

function lockHolder({ lock, cwd, env }) {
    const holders = [];
    process.on('exit', () => holders.forEach(end));
    const lockFree = () => spawnSync('flock', ['-n', lock, 'true']).status === 0;

    // By timeout(1), not spawnSync's own time limit, which ends only the process it started: a script that waits for
    // itself would stay behind, in line for the lock ahead of the next run. spawnSync's own comes 2 s later, for a process
    // timeout(1) can't end (one a script left behind when it ended, or in a group of its own): spawnSync would wait for
    // it for as long as it keeps the output open. `r.error`: that limit, or too much output, whatever status the script
    // had ended with. Either way it sends SIGTERM, which timeout(1) passes on to its group (it couldn't a SIGKILL).
    function run(args, opts = {}) {
        const seconds = opts.seconds || 20;
        const r = spawnSync('timeout', ['-s', 'KILL', String(seconds), ...args], { cwd: opts.cwd || cwd,
            encoding: 'utf8', env: { ...env, ...opts.env }, timeout: (seconds + 2) * 1000 });
        return { status: r.error ? null : r.status, out: r.stdout, err: r.stderr };
    }
    const underLock = (args, opts) => run(['flock', '-o', lock, ...args], opts);

    // From a process that isn't the caller's parent, in a process group of its own. It holds the lock until release(),
    // never for a set time: beside other suites, a script can take seconds to get as far as the lock (holdLock's 60 s
    // only end one that a killed test left behind).
    function hold(cmd, args, opts) {
        const h = spawn(cmd, args, { stdio: 'ignore', detached: true, ...opts });
        holders.push(h);
        if (!until(() => !lockFree())) throw new Error('the holder never took the lock');
        return h;
    }
    const holdLock = () => hold('flock', ['-o', lock, 'sleep', '60']);
    // Once the lock is free, the next holder taken is the one a check expects.
    function release(h) {
        end(h);
        if (!until(lockFree)) throw new Error('the lock is still held');
    }

    // The holder lets go once the command waits: once its process, by then the flock(1) build_lock_take ends in, its
    // messages said, is listed in /proc/locks as blocked by a lock ("->": this one, the only one held here). Or once it
    // has ended, or after 15 s. The waiting shell's own errors are dropped, so `err` has only the command's.
    function runBehind(args, opts = {}, h = holdLock()) {
        const r = run(['bash', '-c', `"$@" & pid=$!
            exec 2> /dev/null
            for ((i = 0; i < 1500; i++)); do
                ! grep -q -- "-> FLOCK .* $pid " /proc/locks || { echo WAITING; break; }
                read -r _ < /proc/$pid/comm || break
                sleep 0.01
            done
            kill -KILL -- -${h.pid}
            wait $pid`, 'bash', ...args], { seconds: 60, ...opts });
        release(h);
        return { status: r.status, out: r.out.replace(/^WAITING\n/, ''), err: r.err,
            waiting: r.out.startsWith('WAITING\n'), holder: h.pid };
    }

    return { run, underLock, runBehind, waited, holdLock, hold, release, lockFree, until };
}

module.exports = { lockHolder };
