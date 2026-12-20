'use strict';
// The checks a plugin's JS suite counts, and how its run ends, the same for every suite: a failed check prints a line
// starting with FAIL, the last line is "N passed, M failed", and the exit code is 1 when a check failed (2 when the
// suite's main throws). build.sh reads that last line and fails a suite that exits 0 without it.
//   const { check, run } = checks({ onPass, onRejection });  // once per run: it listens on process
//   run(async () => { ...; check(name, ok, detail); ... });
// onPass runs on each passing check: a suite on the virtual clock passes its progress(), since the clock stops a run
// after 60 minutes of page time with none. A failure is not progress, so a rejection that comes back every tick can't
// keep a stuck run going. onRejection(e, lastCheck), when given, takes each promise rejected with nothing to catch
// it that Node reports before main has returned, instead of the FAIL line below: a suite that counts one as an error
// of the page open at the time (its own 'no errors' check) keeps that count and meaning. One reported after (made in
// main's last turn, say: no check of the suite's can count it any more), or one onRejection throws on, is still a FAIL,
// whatever was rejected or thrown.
// pageErrors: true, for a suite of pages in jsdom (which fires no unhandledrejection on a window: a promise a page
// leaves rejected reaches this process), in place of onRejection: checks() also returns watch(w), which makes w the
// window watched and returns its list of errors (w's 'error' events' messages, and 'unhandled: <the value>' for each
// rejection nothing catches while it is the window watched last), for the suite's own 'no errors' checks. Every such
// rejection, with a window watched or not, is also counted by a last check that run() makes once main has returned and
// a settling wait (pageErrors.settleMs, 150 ms by default) has let one a page leaves just after reach it: "no promise
// rejected unhandled" (also made, with one counted, however else the run ends: as it exits), with the first
// one's stack (one that comes back every tick would make the line huge) and the check before each.
//   const { check, run, watch } = checks({ pageErrors: true });
const util = require('util');

let made = false;
function checks({ onPass = () => {}, onRejection, pageErrors } = {}) {
    // A second call would add its own listeners: each rejection counted twice, and two summaries at a stop.
    if (made) { throw new Error('checks() is called once per run'); }
    if (pageErrors && onRejection) { throw new Error('checks() takes pageErrors and onRejection, not both'); }
    made = true;
    let pass = 0, fail = 0, lastCheck = 'none yet', ended = false;
    const summary = () => console.log(`\n${pass} passed, ${fail} failed`);
    // detail on the FAIL line itself, whole, since build.sh shows only the FAIL lines: a string quoted (JSON), its line
    // breaks and spaces written out; anything else through util.inspect on one line, the line breaks of an Error's stack
    // in it written \n. Every item and character, to a depth of 8: deeper than any test's detail. A detail that holds a
    // jsdom window comes to hundreds of KB (about 280 KB for a page that runs scripts): pass the part that matters.
    const ONE_LINE = { breakLength: Infinity, compact: true, depth: 8, maxArrayLength: Infinity, maxStringLength: Infinity };
    // A value that can't be shown (a getter that throws, a revoked Proxy) is named: a throw from a FAIL line would
    // leave the test, or the listener below, and Node would end the run with no summary.
    const inspected = detail => {
        try { return util.inspect(detail, ONE_LINE).replace(/\n/g, '\\n'); } catch (ignored) {
            return '(a value that cannot be read)';
        }
    };
    function check(name, ok, detail) {
        lastCheck = name;
        if (ok) { pass++; onPass(); return; }
        fail++;
        const shown = typeof detail === 'string' ? JSON.stringify(detail) : inspected(detail);
        console.log('FAIL ' + name + (detail === undefined ? '' : ' ' + shown));
    }
    // A promise rejected with nothing to catch it (a throw in a callback of the scripts', the fakes' or a test's) is a
    // failed check, and the run goes on: Node would end the run there, with no FAIL line and the checks after it never run.
    // Its stack when it has one; a value whose stack can't be read (a getter that throws, a revoked Proxy) as check()
    // shows any other.
    const stackOf = e => {
        try { return (e && e.stack) || e; } catch (ignored) { return e; }
    };
    const unhandled = e => check(`a promise rejected with nothing to catch it, after "${lastCheck}"`, false, stackOf(e));
    process.on('unhandledRejection', e => {
        if (!onRejection || ended) { unhandled(e); return; }
        const after = lastCheck;
        try { onRejection(e, after); } catch (thrown) {
            unhandled(e);
            check(`onRejection handles it, after "${after}"`, false, stackOf(thrown));
        }
    });
    // pageErrors (the header): the window watched last, and every rejection counted for run()'s last check.
    const counted = [];
    let errorsNow = null, stackKept = false;
    // Any value: String() throws on a null-prototype object or a throwing toString (a template literal also on a Symbol).
    const text = e => { try { return String(e); } catch (ignored) { return inspected(e); } };
    if (pageErrors) {
        onRejection = (e, after) => {
            const shown = text(e);
            if (errorsNow) { errorsNow.push('unhandled: ' + shown); }
            let stack = null;
            if (!stackKept) {
                try { stack = e && typeof e.stack === 'string' ? e.stack : null; } catch (ignored) { /* a throwing getter */ }
                stackKept = stack !== null;
            }
            counted.push(`${stack || shown} (after "${after}")`);
        };
    }
    function watch(w) {
        const errors = [];
        errorsNow = errors;
        w.addEventListener('error', e => errors.push(e.message));
        return errors;
    }
    const settleMs = pageErrors && pageErrors.settleMs != null ? pageErrors.settleMs : 150;
    let tallied = !pageErrors;
    const tally = () => {
        tallied = true;
        check('no promise rejected unhandled', counted.length === 0, counted.join(' | '));
    };
    const settled = async () => {
        if (pageErrors) {
            await new Promise(r => setTimeout(r, settleMs));
            tally();
        }
    };
    // However else the run ends (it stops before its end, main throws, a throw nothing catches such as the virtual
    // clock's stop), the count is shown once, as the process exits: often the cause. With none counted, nothing.
    process.on('exit', () => {
        if (!tallied && counted.length) { tally(); }
    });
    // A run that stops before its end (a test awaiting a promise nothing settles, with no timer left) would exit 0 with no
    // summary. build.sh fails that too, but this FAIL line says where it stopped, and a run started by hand exits 1.
    process.on('beforeExit', () => {
        const at = lastCheck;
        if (!tallied && counted.length) { tally(); } // before the summary, which stays the last line
        check(`the run reaches its end (it stopped after "${at}")`, false);
        summary();
        process.exit(1);
    });
    // The summary waits one turn after main, and so does the exit after main throws: Node reports a rejection left by
    // main's last steps only once the microtasks have run, and an exit at once would leave it uncounted. (Not one on a
    // timer: the virtual clock runs none first.)
    function run(main) {
        main().then(settled).then(() => { ended = true; setImmediate(() => { summary(); process.exit(fail ? 1 : 0); }); },
            e => { console.error(e); setImmediate(() => process.exit(2)); });
    }
    return pageErrors ? { check, run, watch } : { check, run };
}

module.exports = { checks };
