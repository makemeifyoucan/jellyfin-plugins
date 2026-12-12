'use strict';
// The checks a DogEar JS suite counts, and how its run ends, the same for every suite: a failed check prints a line
// starting with FAIL, the last line is "N passed, M failed", and the exit code is 1 when a check failed (2 when the
// suite's main throws). build.sh reads that last line and fails a suite that exits 0 without it.
//   const { check, run } = checks({ onPass });  // onPass: run on each passing check (the virtual clock's progress())
//   run(async () => { ...; check(name, ok, detail); ... });
const util = require('util');

function checks({ onPass } = {}) {
    let pass = 0, fail = 0, lastCheck = 'none yet';
    const summary = () => console.log(`\n${pass} passed, ${fail} failed`);
    // detail: a string as it is (a stack keeps its lines), anything else on one line.
    function check(name, ok, detail) {
        lastCheck = name;
        if (ok) { pass++; if (onPass) { onPass(); } return; }
        fail++;
        const shown = detail === undefined ? '' : ' ' + (typeof detail === 'string' ? detail : util.inspect(detail, { breakLength: Infinity }));
        console.log('FAIL ' + name + shown);
    }
    // A promise rejected with nothing to catch it (a throw in a callback of the scripts', the fakes' or a test's) is a
    // failed check, and the run goes on: Node would end the run there, with no FAIL line and the checks after it never run.
    process.on('unhandledRejection', e => check(`a promise rejected with nothing to catch it, after "${lastCheck}"`, false, (e && e.stack) || e));
    // A run that stops before its end (a test awaiting a promise nothing settles, with no timer left) would exit 0 with no
    // summary. build.sh fails that too, but this FAIL line says where it stopped, and a run started by hand exits 1.
    process.on('beforeExit', () => {
        check(`the run reaches its end (it stopped after "${lastCheck}")`, false);
        summary();
        process.exit(1);
    });
    function run(main) {
        main().then(() => { summary(); process.exit(fail ? 1 : 0); }, e => { console.error(e); process.exit(2); });
    }
    return { check, run };
}

module.exports = { checks };
