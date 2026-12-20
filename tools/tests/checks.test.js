'use strict';
// tools/checks.js, the end of a run a plugin's JS suites share: each way a run ends, in a child process of a few lines.
// node tools/tests/checks.test.js
const path = require('path');
const { spawnSync } = require('child_process');

let pass = 0, fail = 0;
function check(name, ok, detail) {
    if (ok) { pass++; } else { fail++; console.log('FAIL ' + name + (detail === undefined ? '' : ' ' + JSON.stringify(detail))); }
}
// A suite of a few lines, its main's body `body`: its exit code, its stdout's lines with something on them, its stderr.
// `options`, when given, is the source of more of checks()'s options.
const suite = (body, options = '') => {
    const code = `const { check, run } = require(${JSON.stringify(path.join(__dirname, '..', 'checks'))}).checks({ onPass: () => console.log('progress'), ${options} });\n` +
        `run(async () => {\n${body}\n});\n`;
    const r = spawnSync(process.execPath, ['-e', code], { encoding: 'utf8', timeout: 30000 });
    return { status: r.status, lines: r.stdout.split('\n').filter(l => l.trim()), stderr: r.stderr };
};
const last = list => list[list.length - 1];

{
    const r = suite("check('a', true); check('b', true);");
    check('every check passes: exit 0, its summary last', r.status === 0 && last(r.lines) === '2 passed, 0 failed', r);
    check('every check passes: onPass runs once for each', r.lines.filter(l => l === 'progress').length === 2, r.lines);
}
{
    const r = suite("check('a', true); check('b', false, 'as text\\nsecond line'); check('c', false, { at: 3, list: [1, 2] }); check('d', false);");
    check('a check fails: exit 1, the failures counted last', r.status === 1 && last(r.lines) === '1 passed, 3 failed', r);
    check('a check fails: a string detail quoted on one line, so build.sh shows it whole', r.lines.includes('FAIL b "as text\\nsecond line"'), r.lines);
    check('a check fails: any other detail on one line', r.lines.includes('FAIL c { at: 3, list: [ 1, 2 ] }'), r.lines);
    check('a check fails: no detail, the name alone', r.lines.includes('FAIL d'), r.lines);
    check('a check fails: onPass is for passing checks only', r.lines.filter(l => l === 'progress').length === 1, r.lines);
}
{
    const r = suite("check('deep', false, { a: { b: { c: { d: 'deepest' } } }, list: Array.from({ length: 150 }, (_, i) => i), " +
        "long: 'x'.repeat(12000) + 'end' });\n" +
        "check('deeper', false, { 1: { 2: { 3: { 4: { 5: { 6: { 7: { 8: { 9: { 10: 'too deep' } } } } } } } } } });\n" +
        "check('err', false, { e: new Error('inside') });\n" +
        "check('spaces', false, 'a\\n\\n  b');");
    const line = name => r.lines.find(l => l.startsWith('FAIL ' + name + ' ')) || '';
    check('a check fails: a detail nested deep, a long list, a long string, shown whole',
        line('deep').includes('deepest') && line('deep').includes('149') && line('deep').includes('xxend'), line('deep').slice(0, 200));
    check('a check fails: past a depth of 8, [Object]', line('deeper').includes('[Object]') && !line('deeper').includes('too deep'), line('deeper'));
    check('a check fails: an Error inside a detail, its stack on the FAIL line', /Error: inside\\n +at /.test(line('err')), line('err').slice(0, 200));
    check('a check fails: a string\'s blank lines and spaces kept', line('spaces') === 'FAIL spaces "a\\n\\n  b"', line('spaces'));
}
{
    const r = suite("check('a', true); Promise.reject(new Error('nobody catches this'));\n" +
        "await new Promise(r => setTimeout(r, 10)); check('b', true);");
    check('a rejection nothing catches: a FAIL naming the last check and the error, its stack on the line',
        r.lines.some(l => /^FAIL a promise rejected with nothing to catch it, after "a" "Error: nobody catches this\\n +at /.test(l)), r.lines);
    check('a rejection nothing catches: the run goes on to its end', r.status === 1 && last(r.lines) === '2 passed, 1 failed', r);
}
{
    const r = suite("check('a', true); Promise.reject(new Error('as main ends'));");
    check('a rejection nothing catches, in main\'s last turn: counted before the summary',
        r.lines.some(l => l.startsWith('FAIL a promise rejected with nothing to catch it, after "a" "Error: as main ends\\n')) &&
        r.status === 1 && last(r.lines) === '1 passed, 1 failed', r);
}
{
    const r = suite("check('a', true); await new Promise(() => {}); check('b', true);");
    check('a run that stops before its end: a FAIL naming where', r.lines.includes('FAIL the run reaches its end (it stopped after "a")'), r.lines);
    check('a run that stops before its end: exit 1, its summary last', r.status === 1 && last(r.lines) === '1 passed, 1 failed', r);
}
{
    const r = suite("check('a', true); Promise.reject(new Error('to the hook'));\n" +
        "await new Promise(r => setTimeout(r, 10)); check('b', true);",
    "onRejection: (e, after) => console.log('hook ' + e.message + ' after ' + after)");
    check('onRejection: a rejection nothing catches while main runs goes to it, with the last check',
        r.lines.includes('hook to the hook after a'), r.lines);
    check('onRejection: no FAIL line of its own, and the run goes on to its end',
        !r.lines.some(l => l.startsWith('FAIL')) && r.status === 0 && last(r.lines) === '2 passed, 0 failed', r);
}
{
    const r = suite("check('a', true); Promise.reject(new Error('as main ends'));", "onRejection: e => console.log('hook ' + e.message)");
    check('onRejection: a rejection as main ends, past every check that could count it, is still a FAIL',
        !r.lines.includes('hook as main ends') && r.lines.some(l => l.startsWith('FAIL a promise rejected with nothing to catch it, after "a"')) &&
        r.status === 1 && last(r.lines) === '1 passed, 1 failed', r);
}
{
    const r = suite("Promise.reject(new Error('stray')); await new Promise(r => setTimeout(r, 10)); check('a', true);",
        "onRejection: () => { null.push(1); }");
    check('onRejection that throws: the rejection and the throw are FAILs, and the run goes on',
        r.lines.some(l => l.startsWith('FAIL a promise rejected with nothing to catch it, after "none yet" "Error: stray')) &&
        r.lines.some(l => l.startsWith('FAIL onRejection handles it, after "none yet" "TypeError')) && r.status === 1 &&
        last(r.lines) === '1 passed, 2 failed', r);
}
{
    const r = suite("check('a', true); Promise.reject();", "onRejection: () => { null.push(1); }");
    check('onRejection: a rejection after main, with no reason, is one FAIL, the hook not called',
        r.lines.filter(l => l.startsWith('FAIL')).length === 1 && r.lines.includes('FAIL a promise rejected with nothing to catch it, after "a"') &&
        r.status === 1 && last(r.lines) === '1 passed, 1 failed', r);
}
{
    const r = suite("check('a', true); await new Promise(() => {}); check('b', true);", "onRejection: () => {}");
    check('onRejection: a run that stops before its end still fails, naming where',
        r.lines.includes('FAIL the run reaches its end (it stopped after "a")') && r.status === 1 && last(r.lines) === '1 passed, 1 failed', r);
}
{
    // A value whose stack can't be read: an Error whose stack getter throws, a revoked Proxy (any read of it throws).
    const r = suite("check('a', true);\n" +
        "const e = new Error('no stack'); Object.defineProperty(e, 'stack', { get() { throw new Error('getter'); } });\n" +
        "Promise.reject(e); const { proxy, revoke } = Proxy.revocable({}, {}); revoke(); Promise.reject(proxy);\n" +
        "await new Promise(r => setTimeout(r, 10)); check('b', true);");
    const fails = r.lines.filter(l => l.startsWith('FAIL a promise rejected with nothing to catch it, after "a'));
    check('a rejection whose stack can\'t be read: a FAIL line for each, and the run goes on to its end',
        fails.length === 2 && fails[0].includes('no stack') && fails[1].includes('Revoked Proxy') && r.status === 1 &&
        last(r.lines) === '2 passed, 2 failed', r);
}
{
    const r = suite("Promise.reject(new Error('stray')); await new Promise(r => setTimeout(r, 10)); check('a', true);",
        "onRejection: () => { const { proxy, revoke } = Proxy.revocable({}, {}); revoke(); throw proxy; }");
    check('onRejection that throws a value whose stack can\'t be read: both FAILs, and the run goes on',
        r.lines.some(l => l.startsWith('FAIL a promise rejected with nothing to catch it, after "none yet" "Error: stray')) &&
        r.lines.some(l => l.startsWith('FAIL onRejection handles it, after "none yet"') && l.includes('Revoked Proxy')) &&
        r.status === 1 && last(r.lines) === '1 passed, 2 failed', r);
}
{
    const r = suite("check('a', true); throw new Error('main throws');");
    check('a main that throws: exit 2, the error on stderr', r.status === 2 && /Error: main throws/.test(r.stderr), r);
    check('a main that throws: no summary, so build.sh shows its output', !r.lines.some(l => / passed, /.test(l)), r.lines);
}
{
    const r = suite("check('a', true); try { require(" + JSON.stringify(path.join(__dirname, '..', 'checks')) + ").checks(); } " +
        "catch (e) { check('second: ' + e.message, false); }\n" +
        "check('listeners', process.listenerCount('unhandledRejection') === 1 && process.listenerCount('beforeExit') === 1);");
    check('checks() a second time in a run: it throws, adding no listeners', r.lines.includes('FAIL second: checks() is called once per run') &&
        last(r.lines) === '2 passed, 1 failed', r.lines);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
