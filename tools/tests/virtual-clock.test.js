'use strict';
// The virtual clock for jsdom suites (tools/virtual-clock.js) on its own: Node's order of timers, the windows' clocks,
// its guards and its switches. The guards and switches run in child processes, each a few lines on the clock.
// npm ci (once, at the repository root), then: node tools/tests/virtual-clock.test.js
const path = require('path');
const { spawnSync } = require('child_process');
// The checks expect the clock as it is with no switch: run under one (a loop over every suite, say), the test runs
// again without them, and its children with it.
const switches = Object.keys(process.env).filter(k => k.startsWith('VCLOCK_'));
if (switches.length) {
    const env = Object.assign({}, process.env);
    switches.forEach(k => delete env[k]);
    process.exit(spawnSync(process.execPath, [__filename], { env, stdio: 'inherit' }).status ?? 1);
}
const clock = require('../virtual-clock');
const { JSDOM } = require('jsdom');

let pass = 0, fail = 0, lastCheck = 'none yet';
function check(name, ok, detail) {
    lastCheck = name;
    if (ok) { pass++; } else { fail++; console.log('FAIL ' + name + (detail !== undefined ? ' ' + JSON.stringify(detail) : '')); }
}
// A promise rejected with nothing to catch it is a failed check, and the run goes on.
process.on('unhandledRejection', e => check(`a promise rejected with nothing to catch it, after "${lastCheck}"`, false, (e && e.stack) || e));
// A run that stops before its end would end with exit code 0 and no summary line.
process.on('beforeExit', () => {
    check(`the run reaches its end (it stopped after "${lastCheck}")`, false);
    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(1);
});
const wait = ms => new Promise(r => setTimeout(r, ms));
// A script run in a child process with the clock required first, from the clock's folder (its require("./virtual-clock")
// is the same clock): its exit code, stdout and stderr.
const child = (code, env) => {
    const r = spawnSync(process.execPath, ['-e', `require(${JSON.stringify(require.resolve('../virtual-clock'))});\n${code}`],
        { cwd: path.join(__dirname, '..'), env: Object.assign({}, process.env, env), encoding: 'utf8', timeout: 60000 });
    return { status: r.status, out: r.stdout, err: r.stderr };
};

(async () => {
    check('installed: it says so', clock.installed === true);
    {
        const timers = require('timers');
        check('the timers module\'s functions are the clock\'s (for code that sets its timers through it)', timers.setTimeout === setTimeout &&
            timers.setInterval === setInterval && timers.clearTimeout === clearTimeout && timers.clearInterval === clearInterval);
    }

    // ---- Node's order
    {
        const ran = [];
        const iv = setInterval(() => {
            ran.push('iv');
            setTimeout(() => ran.push('inner'), 10);
            if (ran.filter(x => x === 'iv').length === 2) { clearInterval(iv); }
        }, 10);
        setTimeout(() => ran.push('a300'), 300);
        setTimeout(() => ran.push('b100'), 100);
        setTimeout(() => ran.push('f1'), 50);
        setTimeout(() => ran.push('f2'), 50);
        setTimeout(() => ran.push('zero'), 0);
        await wait(400);
        check('order: by due time; the same delay in the order set; an interval set again after its run, as Node does',
            ran.join() === 'zero,iv,inner,iv,inner,f1,f2,b100,a300', ran.join());
    }
    {
        const ran = [];
        [0, -5, NaN, 2 ** 31, 'x'].forEach((ms, i) => setTimeout(() => ran.push(i), ms));
        setTimeout(() => ran.push('one'), 1);
        await wait(5);
        check('delays outside 1 ms to 2^31-1 ms are 1 ms, as Node\'s', ran.join() === '0,1,2,3,4,one', ran.join());
    }
    {
        // Node runs every due timer before the immediates (lib/internal/timers.js, processTimers; then the check phase),
        // with ticks and microtasks settled between them: an immediate a timer queues waits for the others due with it,
        // unless they are cleared.
        const ran = [], gone = [];
        setTimeout(() => {
            ran.push('t1');
            setImmediate(() => ran.push('imm'));
            Promise.resolve().then(() => ran.push('m1')).then(() => ran.push('m2'));
            process.nextTick(() => ran.push('tick'));
        }, 10);
        setTimeout(() => ran.push('t2'), 10);
        setTimeout(() => ran.push('t3'), 10);
        setTimeout(() => ran.push('t4'), 11);
        let t2;
        // cleared from a microtask, after the run has chosen to go on with it
        setTimeout(() => { gone.push('t1'); Promise.resolve().then(() => clearTimeout(t2)); setImmediate(() => gone.push('imm')); }, 10);
        t2 = setTimeout(() => gone.push('t2'), 10);
        setTimeout(() => gone.push('t3'), 11);
        await wait(20);
        check('an immediate a timer queues runs after the other timers due with it, as Node\'s', ran.join() === 't1,tick,m1,m2,t2,t3,imm,t4', ran.join());
        check('... and before time moves on when the timer due with it was cleared, as Node\'s', gone.join() === 't1,imm,t3', gone.join());
    }
    {
        // Immediates queued in a timer's turn run before time moves on to a later timer (Node's check phase comes before
        // its next timer): one queued after the timer sets another, and one a microtask queues after the run.
        const ran = [];
        setTimeout(() => { ran.push('t1'); setTimeout(() => ran.push('x15'), 5); setImmediate(() => ran.push('imm1')); }, 10);
        setTimeout(() => { ran.push('t2'); Promise.resolve().then(() => setImmediate(() => ran.push('imm2'))); }, 20);
        setTimeout(() => ran.push('y21'), 21);
        await wait(30);
        check('immediates queued in a timer\'s turn run before time moves on to a later timer, as Node\'s', ran.join() === 't1,imm1,x15,t2,imm2,y21', ran.join());
        // and so do those they queue in turn, as on real time a short chain ends within the 5 ms
        const chain = [];
        setTimeout(() => {
            chain.push('t1'); setTimeout(() => chain.push('x15'), 5);
            setImmediate(() => { chain.push('imm1'); setImmediate(() => { chain.push('imm2'); setImmediate(() => chain.push('imm3')); }); });
        }, 10);
        await wait(30);
        check('a chain of immediates a timer starts runs before time moves on, as Node\'s', chain.join() === 't1,imm1,imm2,imm3,x15', chain.join());
        // but a chain that never ends gives way after 100 in a row, as on real time it would after a few milliseconds
        let spins = 0, fired = false;
        const spin = () => { if (!fired && ++spins < 100000) { setImmediate(spin); } };
        setTimeout(() => { fired = true; }, 10);
        setImmediate(spin);
        await wait(20);
        check('a chain of immediates that never ends doesn\'t hold time still', fired && spins <= 102, spins);
    }
    {
        // A run of timers due together whose first sets a timer (its pump queued behind the ticks) leaves one pump, not
        // two that take each other for immediates: an immediate a microtask queues after y50 still runs before z51, and
        // an unref'd interval holds nothing once x40 has run.
        const two = 'setTimeout(() => { ran.push("a10"); setTimeout(() => ran.push("x40"), 30); }, 10); setTimeout(() => ran.push("b10"), 10); ';
        const order = child('const ran = []; ' + two + 'setTimeout(() => { ran.push("y50"); Promise.resolve().then(() => setImmediate(() => ran.push("imm"))); }, 50); ' +
            'setTimeout(() => ran.push("z51"), 51); setTimeout(() => console.log(ran.join()), 100);');
        check('after timers due together, an immediate queued after a timer\'s run still runs before time moves on, as Node\'s', order.out === 'a10,b10,x40,y50,imm,z51\n', order);
        const held = child('const ran = []; let n = 0; ' + two + 'setInterval(() => { n++; }, 100).unref(); process.on("exit", () => console.log(ran.join(), n));');
        check('after timers due together, an unref\'d interval still holds nothing, as Node\'s', held.status === 0 && held.out === 'a10,b10,x40 0\n', held);
    }
    {
        // Node drops a delay's fraction (lib/internal/timers.js, insert: MathTrunc): a 16.7 ms timer is in the 16 ms list,
        // so it runs at 16 with those timers, in the order set, and before a 17 ms one set ahead of it.
        const t0 = Date.now(), at = [], ran = [];
        [1.5, 1000 / 60].forEach(ms => setTimeout(() => at.push(Date.now() - t0), ms));
        [17, 1000 / 60, 16, 1.9, 1].forEach(ms => setTimeout(() => ran.push(+ms.toFixed(1)), ms));
        await wait(20);
        check('a delay with a fraction runs at its whole milliseconds, as Node\'s (jsdom\'s animation frames: 16.7 ms)', at.join() === '1,16', at.join());
        check('a delay with a fraction runs with its whole delay\'s timers, in the order set, as Node\'s', ran.join() === '1.9,1,16.7,16,17', ran.join());
    }
    {
        const t0 = Date.now();
        let got;
        try { got = await require('util').promisify(setTimeout)(50, 'v'); } catch (e) { got = e.message; }
        check('util.promisify(setTimeout) waits on the clock, as Node\'s gives it', got === 'v' && Date.now() - t0 === 50, got);
    }
    {
        const ran = [];
        const t = setTimeout(() => ran.push('numeric'), 5);
        clearTimeout(+t);
        const r = setTimeout(() => ran.push('at ' + (Date.now() - t0)), 200);
        const t0 = Date.now();
        setTimeout(() => r.refresh(), 150);
        await wait(400);
        check('clearTimeout with the numeric id clears it; refresh sets it again from now', ran.join() === 'at 350', ran.join());
        const fired = [];
        const cleared = setTimeout(() => fired.push('cleared'), 5);
        clearTimeout(cleared);
        cleared.refresh();
        const once = setTimeout(() => fired.push('fired'), 5);
        await wait(10);
        once.refresh();
        await wait(10);
        check('refresh sets a fired timer again, not a cleared one, as Node\'s', fired.join() === 'fired,fired', fired.join());
        // Node's clearTimeout takes a timer, or its id as a number or a string; anything else clears nothing.
        const byString = [];
        const s = setTimeout(() => byString.push('ran'), 5);
        let threw = '';
        try { [String(+s), Symbol('x'), Object.create(null), {}].forEach(v => clearTimeout(v)); } catch (e) { threw = e.message; }
        await wait(10);
        check('clearTimeout takes an id as a string too; anything else clears nothing and doesn\'t throw, as Node\'s', threw === '' && byString.length === 0, [threw, byString]);
        // a string is a key of Node's knownTimersById: the id as Node writes it, and nothing else that reads as a number
        const odd = [];
        const o = setTimeout(() => odd.push('ran'), 5);
        [' ' + +o, +o + '.0', '0x' + (+o).toString(16)].forEach(v => clearTimeout(v));
        await wait(10);
        check('clearTimeout with a string other than the id as Node writes it (\' 5\', \'5.0\', \'0x5\') clears nothing, as Node\'s', odd.join() === 'ran', odd);
        check('a timer has ref, unref, hasRef and close', t.unref() === t && t.hasRef() === false && t.ref() === t && t.hasRef() === true && t.close() === t);
    }
    {
        const t0 = Date.now(), p0 = performance.now();
        const seen = [];
        setTimeout(() => { seen.push(Date.now() - t0, performance.now() - p0); }, 1000);
        await wait(1000);
        check('Date.now and performance.now move with the timers, and stand still between them', seen.join() === '1000,1000' && Date.now() - t0 === 1000, seen);
    }
    {
        const ran = [];
        setTimeout(() => { Promise.resolve().then(() => ran.push('microtask')).then(() => ran.push('and its next')); }, 10);
        setTimeout(() => ran.push('next timer'), 10);
        await wait(20);
        check('a timer\'s promises settle before the next timer runs', ran.join() === 'microtask,and its next,next timer', ran.join());
    }

    // ---- windows
    {
        const a = new JSDOM('<p>a</p>', { runScripts: 'outside-only' }).window;
        check('a window made: its performance.now at 0, its Date.now the clock\'s', a.performance.now() === 0 && a.Date.now === Date.now);
        let parsed = null;
        const b = new JSDOM('<p>b</p>', { runScripts: 'outside-only', beforeParse: w => { parsed = w.Date.now(); } }).window;
        check('a window\'s own beforeParse still runs, after its clock is set', parsed === Date.now(), parsed);
        const ran = [];
        a.setTimeout(() => ran.push('a30'), 30);
        b.setTimeout(() => ran.push('b10'), 10);
        a.eval('setTimeout(() => window.__ran = Date.now(), 20)');
        const t0 = Date.now();
        await wait(40);
        check('two windows\' timers run in one order by due time, on the clock', ran.join() === 'b10,a30' && a.__ran - t0 === 20, { ran, at: a.__ran - t0 });
        check('a window\'s performance.now follows the clock', a.performance.now() === 40, a.performance.now());
        a.close();
        b.close();
    }
    {
        // a minute in, with no timer left, so the socket below has no timer to race
        await wait(60000);
        const scripts = { runScripts: 'outside-only' }; // a window of its own realm, with its own Date
        const a = (await JSDOM.fromFile(__filename, scripts)).window;
        const server = require('http').createServer((req, res) => res.end('<p>b</p>'));
        await new Promise(r => server.listen(0, '127.0.0.1', r));
        const b = (await JSDOM.fromURL(`http://127.0.0.1:${server.address().port}/`, scripts)).window;
        server.closeAllConnections();
        await new Promise(r => server.close(r));
        const seen = [a, b].map(w => [w.Date.now() - Date.now(), w.performance.now()]);
        check('windows from JSDOM.fromFile and fromURL are on the clock too', seen.join(';') === '0,0;0,0', seen);
        a.close();
        b.close();
    }

    // ---- guards and switches, in child processes
    {
        const r = child('const net = require("net"); const s = net.createServer().listen(0); setTimeout(() => s.close(), 10);');
        check('real work pending (a socket) stops the run with a reason', r.status !== 0 && /real work pending \(.*TCP/.test(r.err), r.err.slice(0, 300));
    }
    {
        const r = child('setInterval(() => {}, 1000); new Promise(() => {}).then(() => {});');
        check('page time past the cap stops the run, naming the timers still set and where', r.status !== 0 && /page time passed 60 min/.test(r.err) && /every 1000 ms, set .*\[eval\]/.test(r.err), r.err.slice(0, 400));
    }
    {
        // a window's interval runs as timeouts that jsdom sets again each time, from its own code
        const r = child('const { JSDOM } = require("jsdom"); new JSDOM("", { runScripts: "outside-only" }).window.eval("setInterval(() => {}, 1000)");');
        check('past the cap, a window\'s interval is named by jsdom\'s frame, not Node\'s', r.status !== 0 && /in 1000 ms, set at \S+ \(.*jsdom.*Window\.js/.test(r.err) &&
            !/node:internal/.test(r.err.split('\n').filter(l => /^  (in|every) /.test(l)).join()), r.err.slice(0, 400));
    }
    {
        // progress every 50 minutes for 200, then a wait that never ends after the last
        const ok = child('let n = 0; const iv = setInterval(() => { require("./virtual-clock").progress(); if (++n === 4) { clearInterval(iv); console.log("done"); } }, 50 * 60000);');
        const hang = child('setInterval(() => {}, 1000); setTimeout(() => require("./virtual-clock").progress(), 50 * 60000);');
        check('the cap counts from the last progress(), not from the start', ok.status === 0 && ok.out === 'done\n' &&
            hang.status !== 0 && /^virtual-clock: 6601\.0 s of page time/.test(hang.err), [ok, hang.err.slice(0, 200)]);
    }
    {
        const r = child('const { JSDOM } = require("jsdom"); setTimeout = (fn, ms) => 0; new JSDOM("<p>x</p>", { runScripts: "outside-only" });');
        check('a window whose timers don\'t reach the clock stops the run', r.status !== 0 && /not on the virtual clock/.test(r.err), r.err.slice(0, 300));
    }
    {
        // Node's own performance.now (the prototype's), as a jsdom that kept it from before the clock would use
        const r = child('const { JSDOM } = require("jsdom"); const real = Object.getPrototypeOf(performance).now; ' +
            'performance.now = () => real.call(performance); new JSDOM("<p>x</p>", { runScripts: "outside-only" });');
        check('a window whose performance.now doesn\'t follow the clock stops the run', r.status !== 0 && /not on the virtual clock/.test(r.err), r.err.slice(0, 300));
    }
    {
        const r = child('setInterval(() => {}, 1000).unref(); setTimeout(() => console.log("done"), 10);');
        check('an unref\'d timer holds nothing: the run ends after the last other one, as Node\'s does', r.status === 0 && r.out === 'done\n' && !/page time passed/.test(r.err), r);
    }
    {
        // ids 1 to 50 cleared before b's is taken; then b by its id, as a string
        const r = child('const ran = []; setTimeout(() => ran.push("a"), 10); const b = setTimeout(() => ran.push("b"), 10); ' +
            'for (let h = 1; h <= 50; h++) { clearTimeout(h); } clearTimeout(String(+b)); setTimeout(() => console.log(ran.join() || "none"), 20);');
        check('clearTimeout by a number clears only a timer whose id was taken from it (+timer), as Node\'s', r.out === 'a\n', r);
    }
    {
        // an immediate that waits for an unref'd timer, as on Node: the immediate holds the process, so the timer runs
        const r = child('let done = false, spins = 0; setInterval(() => { done = true; }, 10).unref(); ' +
            '(function spin() { if (done) { console.log("ran"); } else if (++spins < 100000) { setImmediate(spin); } else { console.log("never ran"); } })();');
        check('an unref\'d timer runs while an immediate holds the process', r.status === 0 && r.out === 'ran\n', r);
        // the run of timers due together ends early (the next one cleared from a microtask): an unref'd timer due later
        // holds nothing, so the process ends, as Node's, rather than running it
        const after = child('let t2; setTimeout(() => { console.log("t1"); Promise.resolve().then(() => clearTimeout(t2)); }, 10); ' +
            't2 = setTimeout(() => console.log("t2"), 10); setTimeout(() => console.log("late"), 20).unref();');
        check('timers due together, the next cleared: an unref\'d timer due later holds nothing, as Node\'s', after.status === 0 && after.out.trim() === 't1', after);
    }
    {
        // a timer set and cleared at once while a socket is open: the clock has nothing to run, so nothing to race past
        const r = child('const s = require("net").createServer().listen(0, () => { clearTimeout(setTimeout(() => {}, 10)); ' +
            'setImmediate(() => s.close(() => console.log("closed"))); });');
        check('a timer cleared before its turn doesn\'t stop the run for real work pending', r.status === 0 && r.out === 'closed\n', r);
    }
    {
        const r = child('setTimeout(() => {}, 5000);');
        check('nothing on stdout; one summary line on stderr', r.status === 0 && r.out === '' && /^virtual-clock: 5\.0 s of page time in .* 1 timers run\n$/.test(r.err), r);
    }
    {
        const r = child('console.log(require("./virtual-clock").installed, setTimeout.name);', { VCLOCK_OFF: '1' });
        check('VCLOCK_OFF=1: not installed, Node\'s own timers in place', r.status === 0 && r.out.trim() === 'false setTimeout' && r.err === '', r);
    }
    {
        // a child's stdout, trimmed; one child per seed, 1 to 4
        const out = (code, env) => child(code, env).out.trim();
        const bySeed = (f, env) => [1, 2, 3, 4].map(s => f({ ...env, VCLOCK_SEED: String(s) }));
        const order = env => out('const ran = []; setTimeout(() => ran.push("x"), 20); setTimeout(() => setTimeout(() => ran.push("y"), 10), 10); ' +
            'setTimeout(() => ran.push("b"), 25); setTimeout(() => ran.push("c"), 25); setTimeout(() => console.log(ran.join()), 40);', env);
        const plain = order({}), flipped = order({ VCLOCK_FLIP: '1' });
        check('VCLOCK_FLIP=1: timers due together with different delays run the other way round; one delay\'s keep their order',
            plain === 'x,y,b,c' && flipped === 'y,x,b,c', [plain, flipped]);
        const zero = [order({ VCLOCK_FLIP: '0' }), child('console.log(require("./virtual-clock").installed);', { VCLOCK_OFF: '0' }).out.trim()];
        check('VCLOCK_FLIP=0 and VCLOCK_OFF=0 leave the switch off', zero.join(';') === 'x,y,b,c;true', zero);
        const at = env => out('const t0 = Date.now(); setTimeout(() => console.log(Date.now() - t0), 100);', env);
        const late = at({ VCLOCK_LATE: '5' });
        check('VCLOCK_LATE=5: every timer 5 ms late', late === '105', late);
        const odd = [['VCLOCK_LATE', '0.5'], ['VCLOCK_LATE', '-5'], ['VCLOCK_OFF', 'true'], ['VCLOCK_FLIP', 'yes'], ['VCLOCK_JITTER', '32768'], ['VCLOCK_CPU', '40000']]
            .map(([k, v]) => { const r = child('', { [k]: v }); return r.status !== 0 && r.err.includes(`virtual-clock: ${k} takes a whole number`) ? 'stops' : r; });
        check('a switch that isn\'t a whole number, 0 or more (VCLOCK_JITTER and VCLOCK_CPU at most 32767), stops the run; empty is not set',
            odd.every(v => v === 'stops') && at({ VCLOCK_LATE: '' }) === '100', odd);
        const typo = child('', { VCLOCK_JITER: '3' });
        check('a VCLOCK_ name that isn\'t a switch (VCLOCK_JITER) stops the run', typo.status !== 0 && typo.err.includes('virtual-clock: no switch VCLOCK_JITER'), typo);
        const j = bySeed(at, { VCLOCK_JITTER: '3' });
        check('VCLOCK_JITTER=3: 0 to 3 ms late, the same for one seed', j.every(v => v >= 100 && v <= 103) && new Set(j).size > 1 &&
            at({ VCLOCK_JITTER: '3', VCLOCK_SEED: '2' }) === j[1], j);
        // each of 12 timers of its own delay: how late it ran
        const lateness = env => out('const ran = []; for (let i = 1; i <= 12; i++) { const t0 = Date.now(); setTimeout(() => ran.push(Date.now() - t0 - 100 * i), 100 * i); } ' +
            'setTimeout(() => console.log(ran.join()), 2000);', env);
        const seeds = [1, 2, 3, 4, 5].map(s => lateness({ VCLOCK_JITTER: '3', VCLOCK_SEED: String(s) }));
        check('VCLOCK_JITTER=3: every timer 0 to 3 ms late, each seed its own schedule, with no cycle of 4 in it', new Set(seeds).size === 5 &&
            seeds.every(l => l.split(',').every(v => v >= 0 && v <= 3) && new Set(l.split(',')).size >= 3 &&
                l.split(',').some((v, i, a) => i >= 4 && v !== a[i - 4])), seeds);
        // with every bit of the number (0 to 32767), 4 timers of their own delays are each as late as C's rand gives
        const rand = out('const late = []; for (let i = 1; i <= 4; i++) { const t0 = Date.now(); setTimeout(() => { late[i - 1] = Date.now() - t0 - 100 * i; }, 100 * i); } ' +
            'setTimeout(() => console.log(late.join()), 100000);', { VCLOCK_JITTER: '32767' });
        check('VCLOCK_JITTER: the numbers are the C standard\'s rand (seed 1: 16838, 5758, 10113, 17515)', rand === '16838,5758,10113,17515', rand);
        const seed0 = out('const t0 = Date.now(); setTimeout(() => console.log(Date.now() - t0 - 100), 100);', { VCLOCK_JITTER: '32767', VCLOCK_SEED: '0' });
        check('VCLOCK_SEED=0 is a seed of its own (C\'s rand from 0 starts at 0), not seed 1', seed0 === '0', seed0);
        const sameDelay = env => out('const ran = []; for (let i = 0; i < 6; i++) { setTimeout(() => ran.push(i), 100); } ' +
            'setTimeout(() => console.log(ran.join()), 200);', env);
        const orders = bySeed(sameDelay, { VCLOCK_JITTER: '3' });
        check('VCLOCK_JITTER=3: timers of one delay still run in the order set, as Node runs them', orders.every(o => o === '0,1,2,3,4,5'), orders);
        // three delays set in turn; with the jitter, three or more timers can be due at once
        const delaysInTurn = env => out('const ran = []; for (let i = 0; i < 4; i++) { setTimeout(() => ran.push("a" + i), 10); ' +
            'setTimeout(() => ran.push("b" + i), 11); setTimeout(() => ran.push("c" + i), 12); } setTimeout(() => console.log(ran.join()), 100);', env);
        const inTurn = bySeed(delaysInTurn, { VCLOCK_FLIP: '1', VCLOCK_JITTER: '3' });
        check('VCLOCK_FLIP=1 with VCLOCK_JITTER=3: timers of one delay still run in the order set',
            inTurn.every(o => ['a', 'b', 'c'].every(d => o.split(',').filter(x => x[0] === d).join() === [0, 1, 2, 3].map(i => d + i).join())), inTurn);
        // two timers due together: the second runs as late as the first one's run took
        const cpu = env => Number(out('const t0 = Date.now(); setTimeout(() => {}, 10); setTimeout(() => console.log(Date.now() - t0), 10);', env));
        const c = bySeed(cpu, { VCLOCK_CPU: '5' });
        const every = env => out('const t0 = Date.now(), at = []; const iv = setInterval(() => { at.push(Date.now() - t0); ' +
            'if (at.length === 5) { clearInterval(iv); console.log(at.join()); } }, 100);', env);
        const period = bySeed(every, { VCLOCK_CPU: '5' });
        check('VCLOCK_CPU=5: an interval keeps its period, set again from when its run started, as Node\'s', period.every(p => p === '100,200,300,400,500'), period);
        // the run of timers due together keeps the time it began at (Node's processTimers keeps its now): a timer due a
        // little later waits for the immediates, however long the runs took
        const phase = env => out('const ran = []; setTimeout(() => ran.push("a10"), 10); setTimeout(() => ran.push("c11"), 11); ' +
            'setTimeout(() => { ran.push("e10"); setImmediate(() => ran.push("imm")); }, 10); setTimeout(() => console.log(ran.join()), 30);', env);
        const phases = bySeed(phase, { VCLOCK_CPU: '5' });
        check('VCLOCK_CPU=5: timers due together don\'t take in one due later, which waits for the immediates, as Node\'s', phases.every(p => p === 'a10,e10,imm,c11'), phases);
        check('VCLOCK_CPU=5: time passes while a timer runs (0 to 5 ms each)', cpu({}) === 10 && c.every(v => v >= 10 && v <= 15) && c.some(v => v > 10), c);
    }

    console.log(`\n${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
