// Shared by every plugin's jsdom suites (from DogEar's, where it began); its own tests: tools/tests/virtual-clock.test.js.
// A virtual clock for jsdom test suites. Required first, before jsdom, it takes over Node's setTimeout, setInterval and
// their clears (the globals and the timers module's), Date.now and performance.now, once for the whole process. jsdom's
// windows look these up at each call (jsdom's Window.js, the window's setTimeout; Performance-impl.js, now()), so every
// window's timers, jsdom's own events, fakes' timers, libraries that look the globals up when they set a timer, and the
// suite's own waits all run on it unchanged, however many windows are open at once. Time moves only when the process is
// idle: a real setImmediate runs the next timer, by due time and then in the order they were set, so microtasks and
// MutationObservers settle between two timers as they do on real time, and a suite that slept for minutes runs in
// seconds, the same way each time. As Node's: timers due together run one after another from ticks, ahead of any
// immediate, and the immediates queued meanwhile, and those they queue in turn, run before time moves on to a later
// timer (up to 100 in a row, counted in links, not time: a longer chain gives way, as one that never ends would on real
// time within a few milliseconds).
// That is Node's order but in two cases: timers of two delays due at once, which Node runs by whose delay's list is
// older (lib/internal/timers.js, compareTimersLists; VCLOCK_FLIP gives those the other order), and an unref'd
// immediate, which time can move on before (process.getActiveResourcesInfo, where the clock looks, lists only ref'd
// immediates).
//
// Kept real: setImmediate, queueMicrotask, process.nextTick, new Date() and timers/promises (its timers are real work,
// which stops the run). An iframe's window (jsdom makes it itself) keeps a real Date.now; its timers run on the clock.
// require('./virtual-clock').progress(), from a suite's check(): a run stops once 60 minutes of page time pass without
// it, taken as a test waiting for something that never comes (with no call, 60 minutes from the start). Real work
// pending (a socket, a file read) while any timer is set, an unref'd one too, stops the run, as the clock would race
// past it. Stdio counts as idle: stdin alone doesn't hold the process for an unref'd timer, which then never runs.
// require('./virtual-clock').installed says whether it is on; VCLOCK_OFF=1 leaves real time in place. Switches that
// shake the schedule, so a test that passes only at the clock's exact times shows up (run new timing tests under each):
//   VCLOCK_FLIP=1       timers due at the same time with different delays run in the opposite order (shorter first)
//   VCLOCK_LATE=<ms>    every timer fires that much late
//   VCLOCK_JITTER=<ms>  each timer fires 0 to that much late (seeded; in order within one delay, as Node keeps it)
//   VCLOCK_CPU=<ms>     each timer's run takes 0 to that much (seeded): time passes while a timer runs
//   VCLOCK_SEED=<n>     the seed for the two above (1 if not set)
// Each takes a whole number, 0 or more (VCLOCK_JITTER and VCLOCK_CPU at most 32767, the seeded numbers' range):
// anything else stops the run, and so does a VCLOCK_ name not listed here, as a switch left unread (VCLOCK_OFF=true,
// VCLOCK_FLIP=yes, VCLOCK_JITER=3) would run checks that check nothing.
// It writes nothing on stdout (a build may read a suite's last line) and one summary line on stderr at exit.
'use strict';
const SWITCHES = ['VCLOCK_OFF', 'VCLOCK_FLIP', 'VCLOCK_LATE', 'VCLOCK_JITTER', 'VCLOCK_CPU', 'VCLOCK_SEED'];
const unknown = Object.keys(process.env).filter(k => k.startsWith('VCLOCK_') && !SWITCHES.includes(k));
if (unknown.length) {
    throw new Error(`virtual-clock: no switch ${unknown.join(', ')} (there are ${SWITCHES.join(', ')})`);
}
module.exports = { installed: !(env('VCLOCK_OFF') > 0), progress() {} };
if (module.exports.installed) {
    install();
}

// A switch's value, 0 when not set; a whole number, as a fraction in a due time would make Date.now a fraction.
function env(name, max = Infinity) {
    const value = process.env[name];
    if (value === undefined || value === '') {
        return 0;
    }
    if (!/^[0-9]+$/.test(value) || Number(value) > max) {
        const most = max < Infinity ? ` (at most ${max})` : '';
        throw new Error(`virtual-clock: ${name} takes a whole number, 0 or more${most}, not '${value}'`);
    }
    return Number(value);
}

function install() {
    const timers = require('timers');
    const util = require('util');
    const jsdom = require('jsdom');
    const realSetImmediate = setImmediate;
    const epoch = Date.now(), perfBase = Math.floor(performance.now()), started = process.hrtime.bigint();
    const FLIP = env('VCLOCK_FLIP') > 0, LATE = env('VCLOCK_LATE'), JITTER = env('VCLOCK_JITTER', 32767);
    const CPU = env('VCLOCK_CPU', 32767);
    // Page time with no progress() after which a test is taken to wait for something that never comes: with a window's
    // timers still running, the clock would otherwise move on for ever. Counted from the last progress, not from the
    // start, so a suite's waits can add up past it.
    const CAP = 60 * 60000;
    // What a process waiting only on the clock holds: stdio, the pump and other immediates. Anything else (a socket, a
    // DNS lookup, a file read, a real timer) would finish on real time while the clock races ahead of it.
    const IDLE = new Set(['PipeWrap', 'TTYWrap', 'WriteWrap', 'Immediate']);
    let seed = process.env.VCLOCK_SEED ? env('VCLOCK_SEED') : 1, now = 0, mark = 0, seq = 0, ids = 0, armed = false;
    let runs = 0, yields = 0;
    const set = new Map(); // id -> Timeout
    const lastDue = new Map(); // delay -> the latest due time given to it, so the switches keep one delay's order
    // 0 to max, seeded: C's rand, in 32-bit integers (in doubles the product lost its low bits, and every number after
    // the first came out 0), from its bits 16 to 30 (its low bits only count round: bits 0 and 1 go 0, 1, 2, 3).
    const random = max => {
        seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
        return max ? (seed >>> 16) % (max + 1) : 0;
    };
    // Node's delay: outside 1..2^31-1, 1 ms (lib/internal/timers.js, Timeout), and a fraction dropped (insert:
    // MathTrunc), so a 16.7 ms timer joins the 16 ms timers' list and runs with them, in the order set.
    const delayOf = ms => {
        ms = Number(ms);
        return ms >= 1 && ms <= 2147483647 ? Math.floor(ms) : 1;
    };

    // Node's Timeout, as far as tests use it: a numeric id (clearTimeout(+t) works), refresh, and the ref calls (an
    // unref'd timer runs while something else holds the process, and holds nothing itself).
    class Timeout {
        constructor(fn, ms, args, repeat) {
            if (typeof fn !== 'function') {
                throw new TypeError('The "callback" argument must be of type function');
            }
            Object.assign(this, { _id: ++ids, _fn: fn, _args: args, _ms: delayOf(ms), _repeat: repeat, _ref: true });
            this._where = new Error('set here'); // its stack is read only when the cap is hit
            this.refresh();
        }
        refresh() {
            if (!this._cleared) {
                schedule(this, now); // a cleared timer stays cleared, as Node's (a fired one is set again)
            }
            return this;
        }
        ref() { this._ref = true; arm(); return this; }
        unref() { this._ref = false; return this; }
        hasRef() { return this._ref; }
        close() { clear(this); return this; }
        [Symbol.toPrimitive]() { this._known = true; return this._id; }
    }
    // By its id (a number or a string, as Node's takes), a timer is cleared only once the id has been taken from it
    // (+timer), as Node keeps knownTimersById: a number from elsewhere (a window's own handle, say) clears nothing, and
    // so does anything else.
    function clear(t) {
        // a string as a key of knownTimersById: only the id as Node writes it (not ' 5', '5.0' or '0x5')
        const id = typeof t === 'number' ? t : typeof t === 'string' && String(Number(t)) === t ? Number(t) : undefined;
        const timer = t instanceof Timeout ? t : set.get(id);
        if (timer && (timer === t || timer._known)) {
            timer._cleared = true;
            set.delete(timer._id);
        }
    }
    // Sets a timer due its delay after from, with the switches' lateness, and never before its delay's latest so far.
    function schedule(t, from) {
        const due = Math.max(from + t._ms + LATE + random(JITTER), lastDue.get(t._ms) || 0);
        lastDue.set(t._ms, due);
        Object.assign(t, { _due: due, _seq: ++seq });
        set.set(t._id, t);
        arm();
    }
    function arm() {
        if (!armed && set.size) {
            armed = true;
            realSetImmediate(step);
        }
    }
    // Which of two timers runs first: the one due first; at the same time, the one set first. VCLOCK_FLIP: at the same
    // time, the shorter delay first, which is the one set last unless VCLOCK_JITTER moved them. By delay, so the order
    // holds whatever the jitter (by the order set alone, three timers of two delays could each come before the next).
    function first(a, b) {
        if (a._due !== b._due) {
            return a._due < b._due ? a : b;
        }
        if (FLIP && a._ms !== b._ms) {
            return a._ms < b._ms ? a : b;
        }
        return a._seq < b._seq ? a : b;
    }
    // Runs the next timer. phase: the time of the timer run just before, when another was due with it (below). armed
    // says the pump is queued, so only the pump's own step clears it: a pump schedule() queued during a run of timers
    // due together still waits behind the ticks, and a second one would take the first for an immediate pending.
    function step(phase) {
        if (phase === undefined) {
            armed = false;
        }
        const active = process.getActiveResourcesInfo();
        const busy = active.filter(r => !IDLE.has(r));
        // Nothing set (a timer cleared before its turn), or only unref'd timers and nothing else holding the process
        // (no real work, no other immediate; the pump's own isn't listed while it runs): it may end, as Node's would.
        const held = busy.length || active.includes('Immediate') || [...set.values()].some(t => t._ref);
        if (!set.size || (phase === undefined && !held)) {
            return;
        }
        if (busy.length) {
            throw new Error(`virtual-clock: real work pending (${busy.join(', ')}), which the clock would race past: ` +
                'fake it, or run this suite with VCLOCK_OFF=1');
        }
        let next = null;
        for (const t of set.values()) {
            next = next ? first(next, t) : t;
        }
        // the timer due with the last one was cleared: the immediates run before time moves on, as Node's
        if (phase !== undefined && next._due > phase) {
            arm();
            return;
        }
        // Immediates queued in the last timer's turn (by it, or by a microtask after it) run before time moves on, as
        // Node's check phase comes before its next timer, and so do those they queue: the pump goes behind them, up to
        // 100 times in a row, so an endless chain of immediates can't hold time still.
        if (next._due > now && active.includes('Immediate') && yields < 100) {
            yields++;
            arm();
            return;
        }
        yields = 0;
        now = Math.max(now, next._due);
        const start = now;
        if (now - mark > CAP) {
            runaway();
        }
        runs++;
        if (!next._repeat) {
            set.delete(next._id);
        }
        try {
            next._fn(...next._args);
        } finally {
            now += random(CPU);
            if (next._repeat && set.has(next._id)) {
                // an interval is set again after its run, from when its run started, as Node's (listOnTimeout)
                schedule(next, start);
            }
            // the time the run of timers due together began: Node's processTimers keeps it while VCLOCK_CPU moves now
            const at = phase === undefined ? start : phase;
            if ([...set.values()].some(t => t._due <= at)) {
                // Another was due with it: Node runs every due timer before any immediate (lib/internal/timers.js,
                // processTimers, then the check phase), with microtasks and ticks settled between them (runNextTicks).
                // A tick queued from a microtask runs once the microtasks are all done, ahead of the immediates.
                queueMicrotask(() => process.nextTick(step, at));
            } else {
                arm();
            }
        }
    }
    function runaway() {
        // Where a timer was set: the first frame outside this file, Node's own and the packages, or else the first
        // package's. A window's setInterval is a chain of timeouts that jsdom sets again from its own code, so where it
        // was first set is gone: jsdom's frame at least says whose timer it is.
        const frame = e => {
            const outside = e.stack.split('\n').slice(1).map(l => l.trim())
                .filter(l => !l.includes(__filename) && !/\(node:|^at node:/.test(l));
            return outside.find(l => !l.includes('node_modules')) || outside[0] || '?';
        };
        const left = [...set.values()].slice(0, 10)
            .map(t => `\n  ${t._repeat ? 'every' : 'in'} ${t._ms} ms, set ${frame(t._where)}`);
        throw new Error(`virtual-clock: page time passed ${CAP / 60000} min since the last progress (a passing ` +
            'check), so a test waits for something that never comes (or left a window open); timers still set:' +
            left.join(''));
    }

    const setTimeoutV = (fn, ms, ...args) => new Timeout(fn, ms, args, false);
    const setIntervalV = (fn, ms, ...args) => new Timeout(fn, ms, args, true);
    // util.promisify(setTimeout), as Node's setTimeout gives it
    setTimeoutV[util.promisify.custom] = (ms, value) => new Promise(resolve => setTimeoutV(resolve, ms, value));
    globalThis.setTimeout = timers.setTimeout = setTimeoutV;
    globalThis.setInterval = timers.setInterval = setIntervalV;
    globalThis.clearTimeout = globalThis.clearInterval = timers.clearTimeout = timers.clearInterval = clear;
    Date.now = () => epoch + now;
    performance.now = () => perfBase + now;
    module.exports.progress = () => {
        mark = now;
    };

    // Each window's wall clock is the virtual one too (its Date is its own realm's), set before any script or test
    // reads it. A window whose timers or performance.now don't reach the clock (no time passes while it is made) stops
    // the run: a jsdom that kept its own would leave the tests sleeping on real time against a virtual Date.now.
    const { JSDOM } = jsdom;
    const withClock = (options = {}) => Object.assign({}, options, {
        beforeParse(window) {
            onClock(window);
            if (options.beforeParse) {
                options.beforeParse(window);
            }
        }
    });
    jsdom.JSDOM = class extends JSDOM {
        constructor(html, options) {
            super(html, withClock(options));
        }
        // jsdom's fromFile and fromURL make their window with jsdom's own class, not this one (jsdom's lib/api.js)
        static fromFile(filename, options) {
            return JSDOM.fromFile(filename, withClock(options));
        }
        static fromURL(url, options) {
            return JSDOM.fromURL(url, withClock(options));
        }
    };
    function onClock(window) {
        window.Date.now = Date.now;
        const before = ids;
        window.clearTimeout(window.setTimeout(() => {}, 0));
        if (ids !== before + 1 || window.performance.now() !== 0) {
            throw new Error('virtual-clock: a window\'s timers or clock are not on the virtual clock');
        }
    }

    process.on('exit', () => {
        const real = Number(process.hrtime.bigint() - started) / 1e9;
        process.stderr.write(`virtual-clock: ${(now / 1000).toFixed(1)} s of page time in ${real.toFixed(1)} s, ` +
            `${runs} timers run\n`);
    });
}
