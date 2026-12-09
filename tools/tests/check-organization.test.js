// tools/check-organization.js, on small made-up scripts and plugin folders. Needs acorn, from package.json, as the
// tool does.
// Run: node tools/tests/check-organization.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const tool = path.join(__dirname, '..', 'check-organization.js');
const { check: findAll } = require(tool);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'organization-test-'));
process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));

let pass = 0, fail = 0;
function check(name, ok, detail) {
    if (ok) { pass++; } else { fail++; console.log('FAIL', name, detail); }
}

// A script in a closure: a map comment (null: none), then each part, a header (a string) or that many lines of code.
let filler = 0;
function script(map, ...parts) {
    const out = map === null ? [] : ['/*', ...map.split('\n').map(l => ' * ' + l), ' */'];
    out.push('(function () {');
    for (const part of parts) {
        if (typeof part === 'number') {
            for (let i = 0; i < part; i++) {
                out.push(`    var v${filler++} = 0;`);
            }
        } else {
            out.push('    ' + part);
        }
    }
    out.push('})();', '');
    return out.join('\n');
}
// A function of exactly n lines, its first line given.
const fn = (first, n, last = '}') => [first, ...Array.from({ length: n - 2 }, (_, i) => `    x += ${i};`), last].join('\n');

const findings = src => findAll(src);
const maps = src => findings(src).filter(f => f.kind === 'map').map(f => f.text);
const keys = (src, kind) => findings(src).filter(f => f.kind === kind).map(f => `${f.key} ${f.length}`);

// ---------------------------------------------------------------- maps

{
    const src = script('the player · where it is · the element\nJellyfin\'s bugs · stops',
        '// ======== the player', 10, '// ---- where it is', 200, '// ---- the element', 200,
        '// ======== Jellyfin\'s bugs (Android)', 10, '// ---- stops: a stop between two items', 100);
    check('maps: every header named in order, names cut at ": " and " (": nothing found', maps(src).length === 0, maps(src));
}
{
    const src = script('one · three', '// ======== one', 260, '// ======== two', 260, '// ======== three', 10);
    check('maps: a top-level header left out: found, after the name before it',
        maps(src).join() === 'map: "two" isn\'t named in the map after "one"', maps(src));
}
{
    const src = script('two · one · three', '// ======== one', 260, '// ======== two', 260, '// ======== three', 10);
    check('maps: two names in the wrong order: the second header is found', maps(src).join() === 'map: "two" isn\'t named in the map after "one"', maps(src));
}
{
    const src = script('see "three" below.\none · two', '// ======== one', 260, '// ======== two', 260, '// ======== three', 10);
    check('maps: a mention before the place in the list doesn\'t stand in for it',
        maps(src).join() === 'map: "three" isn\'t named in the map after "two"', maps(src));
}
{
    const src = script('pages · dialogs', '// ======== page', 260, '// ======== dialogs', 260);
    check('maps: names are whole words ("page" isn\'t named by "pages")', maps(src).join() === 'map: "page" isn\'t named in the map', maps(src));
    const set = script('start-up · set-up', '// ======== start', 260, '// ======== set-up', 260);
    check('maps: "-" is part of a word ("start" isn\'t named by "start-up")',
        maps(set).join() === 'map: "start" isn\'t named in the map', maps(set));
    const up = script('start-up · two', '// ======== up', 260, '// ======== two', 260);
    check('maps: ... before a name too ("up" isn\'t named by "start-up")', maps(up).join() === 'map: "up" isn\'t named in the map', maps(up));
}
{
    const src = script('the book\'s\nend · speed', '// ======== the  book\'s end: credits, up next', 260, '// ======== speed', 260);
    check('maps: a name wrapped onto the next line of the map, or spaced twice in its header', maps(src).length === 0, maps(src));
}
{
    // fix: a runs over 300 lines, so its sub-section is named.
    const src = script('set-up · one section per fix (a: the hooks) · start', '// ======== set-up', 10,
        '// ======== fix: a: #1', 200, '// -------- a: the hooks', 100, '// ======== fix: b', 200, '// ======== fix: c: #3', 10,
        '// ======== start', 10);
    const found = maps(src);
    check('maps: headers of one name in a row share one mention, lower headers between them or not',
        found.length === 0, found);
    const parts = script('one · a · two', '// ======== one', 10, '// ---- a', 295, '// ======== two', 10, '// ---- a', 295);
    check('maps: a higher header ends a run: the same name under the next part is named again',
        maps(parts).join() === 'map: "a" isn\'t named in the map after "two"', maps(parts));
    const apart = script('fix · other', '// ======== fix: a', 260, '// ======== other', 10, '// ======== fix: b', 260);
    check('maps: the same name again after another needs a mention of its own',
        maps(apart).join() === 'map: "fix" isn\'t named in the map after "other" (header "fix: b")', maps(apart));
}
{
    // A section of 300 lines (its header and 299 more) with an unnamed sub-section; then one of 301 lines.
    const short = script('one · two', '// ---------------- one', 149, '// ---- a', 149, '// ---------------- two', 260);
    check('maps: a sub-section of a section of 300 lines may go unnamed', maps(short).length === 0, maps(short));
    const long = script('one · two', '// ---------------- one', 149, '// ---- a', 150, '// ---------------- two', 260);
    check('maps: a sub-section of a section of over 300 lines is named',
        maps(long).join() === 'map: "a" isn\'t named in the map after "one"', maps(long));
}
{
    const src = script('one · two', '// ---------------------------------------------------------------- one', 150,
        '// -------------------------------- a', 150, '// ---------------------------------------------------------------- two', 260);
    check('maps: a shorter "-" rule is a sub-section of a longer one', maps(src).join() === 'map: "a" isn\'t named in the map after "one"', maps(src));
    const eq = script('part · a · b', '// ==== part', 10, '// ---------------------------------------------------------------- a', 250,
        '// ---------------------------------------------------------------- b', 250);
    check('maps: "=" ranks above any "-": its sections are named', maps(eq).length === 0, maps(eq));
    const missing = script('part · a', '// ==== part', 10, '// ---------------------------------------------------------------- a', 250,
        '// ---------------------------------------------------------------- b', 250);
    check('maps: ... and found when one is left out', maps(missing).join() === 'map: "b" isn\'t named in the map after "a"', maps(missing));
}
{
    const src = script(null, '// ======== one', 260, '// ======== two', 260);
    check('maps: a script over 500 lines with no map', maps(src).join().startsWith('no map: a script over 500 lines'), maps(src));
    const noted = '// a note\n' + script('one · two', '// ======== one', 260, '// ======== two', 260);
    check('maps: a line comment ahead of the map leaves it the map', maps(noted).length === 0, maps(noted));
    const after = '\'use strict\';\n' + script('one · two', '// ======== one', 260, '// ======== two', 260);
    check('maps: a comment after code isn\'t the map', maps(after).join().startsWith('no map'), maps(after));
    const small = script(null, '// ======== one', 246, '// ======== two', 250);
    check('maps: a script of 500 lines needs none', small.split('\n').length - 1 === 500 && findings(small).length === 0, findings(small));
    const over = script(null, '// ======== one', 247, '// ======== two', 250);
    check('maps: ... and one of 501 does', maps(over).join().startsWith('no map'), maps(over));
}
{
    const src = script('one · two', '// ======== one', 260, 'var y = 0; // ======== not a header', '// ======== two', 260);
    check('maps: a header after code on its line isn\'t one', maps(src).length === 0, maps(src));
    const three = script('one', '// ======== one', 260, '// === two', 260);
    check('maps: a rule of three marks isn\'t a header', maps(three).length === 0, maps(three));
    const tight = script('one', '// ======== one', 260, '//======== two', 260);
    check('maps: nor one without the space after "//"', maps(tight).length === 0, maps(tight));
    const closing = script('one · start', '// ======== one', 260, '// ======== start:', 260);
    check('maps: a title ending in ":" is named without it', maps(closing).length === 0, maps(closing));
    const colon = script('one', '// ======== one', 260, '// ======== : stuff', 260);
    check('maps: a title that starts with ": " is named by all of it, not by nothing',
        maps(colon).join() === 'map: ": stuff" isn\'t named in the map after "one"', maps(colon));
}

{
    const lf = script('one', '// ======== one', 260, '// ======== two', 260);
    const cr = lf.replace(/\n/g, '\r');
    check('line breaks: a script with \\r line ends reads as one with \\n',
        JSON.stringify(findings(cr)) === JSON.stringify(findings(lf)) && maps(cr).length === 1, findings(cr));
    const sep = script('one · two', '// ======== one', 10, 'var s = "\u2028";', 240, '// ======== two', 299);
    check('line breaks: U+2028 ends a line, as acorn numbers them: the stretch to the end counts it',
        keys(sep, 'stretches').join() === 'two 301', keys(sep, 'stretches'));
}

// ---------------------------------------------------------------- stretches

{
    const ok = script('one · two', '// ======== one', 299, '// ======== two', 260);
    check('stretches: 300 lines from a header to the next', keys(ok, 'stretches').length === 0, keys(ok, 'stretches'));
    const over = script('one · two', '// ======== one', 300, '// ======== two', 260);
    check('stretches: 301: found, by the header it starts at', keys(over, 'stretches').join() === 'one 301', keys(over, 'stretches'));
}
{
    const top = script('one', 299, '// ======== one: the first', 260);
    check('stretches: from the top to the first header', keys(top, 'stretches').join() === '(top) 303', keys(top, 'stretches'));
    const end = script('one · two', '// ======== one', 250, '// ======== two', 299);
    check('stretches: from the last header to the end, by its whole title',
        keys(end, 'stretches').join() === 'two 301', keys(end, 'stretches'));
    const none = script(null, 400);
    check('stretches: a script of 500 lines or less isn\'t checked', findings(none).length === 0, findings(none));
}

// ---------------------------------------------------------------- functions

{
    const fine = fn('function f() {', 80);
    check('functions: 80 lines is fine', findings(fine).length === 0, findings(fine));
    const src = fn('function f() {', 81);
    check('functions: 81 lines: found, by name', keys(src, 'functions').join() === 'f 81', keys(src, 'functions'));
}
{
    const names = [
        [fn('var g = function () {', 81, '};'), 'g'],
        [fn('const k = () => {', 81, '};'), 'k'],
        [fn('obj.h = function () {', 81, '};'), 'obj.h'],
        [fn('FIXES[\'stale-player\'] = function () {', 81, '};'), 'FIXES[\'stale-player\']'],
        ['var SCREENS = {\n' + fn('browser: function () {', 81, '}') + '\n};', 'SCREENS.browser'],
        ['var SCREENS = {\n' + fn('browser() {', 81, '}') + '\n};', 'SCREENS.browser'],
        ['a.b = { c: {\n' + fn('d: function () {', 81, '}') + '\n} };', 'a.b.c.d'],
        ['class Player {\n' + fn('play() {', 81, '}') + '\n}', 'Player.play'],
        ['var Foo = class {\n' + fn('m() {', 81, '}') + '\n};', 'Foo.m'],
        ['app.Bar = class {\n' + fn('m() {', 81, '}') + '\n};', 'app.Bar.m'],
        ['var o = {\n' + fn('[\'x\' + 1]: function () {', 81, '}') + '\n};', 'o.[\'x\' + 1]'],
        ['var o = {\n' + fn('get x() {', 81, '},') + '\n};', 'get o.x'],
        ['var o = {\n' + fn('set x(v) {', 81, '},') + '\n};', 'set o.x'],
        ['class P {\n' + fn('#m() {', 81, '}') + '\n}', 'P.#m'],
        [fn('var a = (function () {', 81, '})();'), 'a'],
        [fn('var a = (function () {', 81, '}).call(this);'), 'a'],
        ['[\n' + fn('function () {', 81, '}') + '\n];', 'anonymous function'],
        [fn('export function e() {', 81), 'e']
    ];
    for (const [src, name] of names) {
        check(`functions: named ${name}`, keys(src, 'functions').join() === `${name} 81`, keys(src, 'functions'));
    }
    const callback = 'function boot() {\n' + fn('    setTimeout(function () {', 81, '    }, 0);') + '\n}';
    check('functions: a callback by its call and the function it is in',
        keys(callback, 'functions').includes('setTimeout(…) callback in boot 81'), keys(callback, 'functions'));
    const chain = 'function boot() {\n    fetch(u).then(function (r) { return r.json(); })\n'
        + fn('    .then(function (data) {', 81, '    });') + '\n}';
    check('functions: a call\'s arguments in the callee are "…", so the name stays when other code changes',
        keys(chain, 'functions').includes('fetch(…).then(…).then(…) callback in boot 81'), keys(chain, 'functions'));
    const listeners = 'function boot() {\n' + fn('    el.addEventListener(\'click\', function () {', 81, '    });') + '\n'
        + fn('    el.addEventListener(\'keyup\', () => {', 81, '    });') + '\n}';
    check('functions: ... with a string first argument, so two of one call have names of their own',
        keys(listeners, 'functions').includes('el.addEventListener(\'click\', …) callback in boot 81')
        && keys(listeners, 'functions').includes('el.addEventListener(\'keyup\', …) callback in boot 81'), keys(listeners, 'functions'));
    const inner = 'function outer() {\n' + fn('(function () {', 81, '})();') + '\n}';
    check('functions: a closure called inside a function is a function',
        keys(inner, 'functions').includes('anonymous function in outer 81'), keys(inner, 'functions'));
}
{
    for (const [first, last] of [['(function () {', '})();'], ['!function () {', '}();'], ['(function () {', '}).call(this);'], ['(() => {', '})();']]) {
        const src = fn(first, 200, last);
        check(`functions: the closure a script runs in (${first} … ${last})`, findings(src).length === 0, findings(src));
    }
    for (const [first, last] of [[';(function () {', '})();'], ['(function () {', '})();;']]) {
        const semi = fn(first, 200, last);
        check(`functions: a stray semicolon is no statement (${first} … ${last})`, findings(semi).length === 0, findings(semi));
    }
    const member = fn('(function () {', 200, '}).bind(this);');
    check('functions: a closure handed to another method than call or apply isn\'t the one the script runs in',
        keys(member, 'functions').join() === 'anonymous function 200', keys(member, 'functions'));
    const second = '(function () {\n    x();\n})();\n' + fn('(function () {', 200, '})();');
    check('functions: a second closure at the top isn\'t the one the script runs in',
        keys(second, 'functions').join() === 'anonymous function 200', keys(second, 'functions'));
    const strict = '\'use strict\';\n' + fn('(function () {', 200, '})();');
    check('functions: ... a directive before it is no statement', findings(strict).length === 0, findings(strict));
    const held = fn('function Player() {', 120).replace('    x += 5;', '    // ---- a section');
    check('functions: a function that holds headers', findings(held).length === 0, findings(held));
    const around = fn('function boot() {', 150).replace('    x += 5;', '    var a = (function () {\n        // ---- a section\n    })();');
    check('functions: ... of its own, not a closure inside it that does',
        keys(around, 'functions').join() === 'boot 152', keys(around, 'functions'));
    const note = fn('function f() {', 120).replace('    x += 5;', '    x += 5; // ---- after code');
    check('functions: ... not a note after code', keys(note, 'functions').join() === 'f 120', keys(note, 'functions'));
    const quoted = fn('function f() {', 120).replace('    x += 5;', '    var t = `\n// ---- in a string\n`;');
    check('functions: ... nor a header in a string', keys(quoted, 'functions').join() === 'f 122', keys(quoted, 'functions'));
}

// ---------------------------------------------------------------- the plugin's list

let n = 0;
// A plugin folder with these scripts (path from the folder -> text) and, unless null, this list; the tool's answer.
function run(files, list = null) {
    const folder = path.join(scratch, 'Plugin' + ++n);
    fs.mkdirSync(folder);
    fs.writeFileSync(path.join(folder, 'build.yaml'), 'name: "Plugin"\n');
    for (const [rel, text] of Object.entries(files)) {
        fs.mkdirSync(path.dirname(path.join(folder, rel)), { recursive: true });
        fs.writeFileSync(path.join(folder, rel), text);
    }
    if (list !== null) {
        fs.mkdirSync(path.join(folder, 'tests'), { recursive: true });
        fs.writeFileSync(path.join(folder, 'tests', 'organization.json'), typeof list === 'string' ? list : JSON.stringify(list));
    }
    const r = spawnSync(process.execPath, [tool, path.basename(folder)], { cwd: scratch, encoding: 'utf8' });
    return { status: r.status, out: r.stdout + r.stderr, name: path.basename(folder) };
}
const A = 'Jellyfin.Plugin.P/Web/a.js';
const LONG = fn('function f() {', 90);

{
    const r = run({ [A]: LONG, 'Jellyfin.Plugin.P/bin/Release/b.js': fn('function b() {', 90),
        'Jellyfin.Plugin.P/obj/c.js': fn('function c() {', 90), 'tests/js/d.test.js': fn('function d() {', 90) });
    check('list: none: what is found is printed, and it fails, saying to add one',
        r.status === 1 && r.out.includes(`${r.name}/${A}:1: function f: 90 lines`) &&
        r.out.includes(`no ${r.name}/tests/organization.json (1 found in 1 script): add it, with this:`), r.out);
    check('list: only the scripts under Jellyfin.Plugin.*/, not its build output nor the tests',
        !/function [bcd]:/.test(r.out) && r.out.includes('(1 found in 1 script)'), r.out);
    // What it prints, saved as the list, lets the same plugin pass.
    const listed = run({ [A]: LONG }, r.out.slice(r.out.indexOf('with this:\n') + 'with this:\n'.length));
    check('list: none: the list it prints, saved, passes', listed.status === 0 && listed.out.includes('1 allowed'),
        listed.out);
}
{
    const r = run({ [A]: 'function f() {}\n' });
    check('list: none, and nothing found: it still fails, saying {} will do',
        r.status === 1 && r.out.includes('(0 found in 1 script): add it, with this:\n{}'), r.out);
}
{
    const r = run({ [A]: script(null, '// ======== one', 260, '// ======== two', 260), 'Jellyfin.Plugin.P/b.js': LONG });
    check('list: none, with a map finding: the map is left out of the list it prints, and named to fix',
        r.status === 1 && r.out.includes('with the map findings fixed (1) and this:') &&
        r.out.includes('"Jellyfin.Plugin.P/b.js"') && !r.out.includes(`"${A}"`), r.out);
}
{
    let r = run({ [A]: LONG }, { [A]: { functions: { f: 90 } } });
    check('list: a function within its ceiling passes', r.status === 0 && r.out.includes('1 allowed'), r.out);
    r = run({ [A]: LONG }, { [A]: { functions: { f: 89 } } });
    check('list: past its ceiling fails', r.status === 1 && r.out.includes('function f: 90 lines, past its ceiling of 89'), r.out);
    r = run({ [A]: LONG }, {});
    check('list: a function it doesn\'t name fails', r.status === 1 && r.out.includes(`${A}:1: function f: 90 lines`), r.out);
    r = run({ [A]: fn('function toString() {', 90) }, { [A]: { functions: {} } });
    check('list: ... a name like toString included', r.status === 1 && r.out.includes('function toString: 90 lines'), r.out);
    const twice = 'function boot() {\n' + fn('    setTimeout(function () {', 85, '    }, 0);') + '\n'
        + fn('    setTimeout(function () {', 85, '    }, 0);') + '\n}';
    r = run({ [A]: twice }, { [A]: { functions: { boot: 200, 'setTimeout(…) callback in boot': 85 } } });
    check('list: an entry covers one function: when two long ones share its name, both fail, whichever came first',
        r.status === 1 && r.out.includes(':2: function setTimeout(…) callback in boot: 85 lines: 2 have this name')
        && r.out.includes(':87: function setTimeout(…) callback in boot: 85 lines: 2 have this name'), r.out);
}
{
    let r = run({ [A]: LONG }, { [A]: { functions: { f: 90, g: 100 } } });
    check('list: an entry no longer needed fails, to be removed', r.status === 1 && r.out.includes('function "g" is listed') && r.out.includes('remove it'), r.out);
    r = run({ [A]: LONG }, { [A]: { functions: { f: 90 } }, 'Jellyfin.Plugin.P/Web/gone.js': { functions: { h: 90 } } });
    check('list: a script it names that isn\'t there fails', r.status === 1 && r.out.includes('no such script'), r.out);
}
{
    const big = script('one · two', '// ======== one', 349, '// ======== two', 200);
    let r = run({ [A]: big }, { [A]: { stretches: { one: 350 } } });
    check('list: a stretch by its header\'s title', r.status === 0, r.out);
    r = run({ [A]: script('one', '// ======== one', 400, '// ======== two', 50) }, { [A]: { stretches: { one: 401 } } });
    check('list: a stretch listed in a script of 500 lines or less: remove it, and says why',
        r.status === 1 && r.out.includes('stretch "one" is listed') && r.out.includes('500 lines or less'), r.out);
    const unnamed = script('one', '// ======== one', 260, '// ======== two', 260);
    r = run({ [A]: unnamed }, {});
    check('list: a map finding fails', r.status === 1 && r.out.includes('map: "two"'), r.out);
}
{
    let r = run({ [A]: LONG }, { [A]: { map: { two: 1 } } });
    check('list: a map can\'t be listed', r.status === 2 && r.out.includes('never listed'), r.out);
    r = run({ [A]: LONG }, '{ not json');
    check('list: not JSON: can\'t check, and says which file', r.status === 2 && r.out.includes('organization.json'), r.out);
    r = run({ [A]: LONG }, { [A]: { functions: { f: '90' } } });
    check('list: a ceiling that isn\'t a number of lines', r.status === 2 && r.out.includes('length in lines'), r.out);
    r = run({ [A]: 'function (' });
    check('list: a script that doesn\'t parse: can\'t check, and says which', r.status === 2 && r.out.includes(`can't parse ${r.name}/${A}`), r.out);
    r = run({ [A]: 'export const a = 1;\nfunction f() {\n    x = ;\n}\n' });
    check('list: a module with a mistake: its mistake, not a script\'s complaint about export',
        r.status === 2 && r.out.includes('(3:') && !r.out.includes('sourceType'), r.out);
    const none = spawnSync(process.execPath, [tool, 'nowhere'], { cwd: scratch, encoding: 'utf8' });
    check('list: not a plugin folder', none.status === 2 && none.stderr.includes('no plugin folder'), none.stderr);
    // The tool's own failure (here, reading a script throws): it checked nothing, so exit 2, with the stack.
    const broken = path.join(scratch, 'broken.js');
    fs.writeFileSync(broken, 'const fs = require("fs"); const read = fs.readFileSync;\n'
        + 'fs.readFileSync = (f, ...rest) => { if (String(f).endsWith("a.js")) throw new TypeError("boom"); return read(f, ...rest); };\n');
    const failing = run({ [A]: LONG });
    const own = spawnSync(process.execPath, ['--require', broken, tool, failing.name], { cwd: scratch, encoding: 'utf8' });
    check('the tool\'s own failure: exit 2 (nothing checked), not 1 (findings), with its stack',
        own.status === 2 && own.stderr.includes('TypeError: boom') && own.stderr.includes('check-organization.js'), own.stderr);
    // A copy of the tool where no node_modules is above it: acorn can't be found.
    const alone = path.join(scratch, 'alone', 'tools', 'check-organization.js');
    fs.mkdirSync(path.dirname(alone), { recursive: true });
    fs.copyFileSync(tool, alone);
    // Nor through NODE_PATH or the home folder's ~/.node_modules, wherever this runs.
    const bare = spawnSync(process.execPath, [alone, 'nowhere'],
        { cwd: scratch, encoding: 'utf8', env: { ...process.env, NODE_PATH: '', HOME: scratch } });
    check('acorn missing: can\'t check, says to run npm ci, and that an offline build (--refdir) doesn\'t',
        bare.status === 2 && bare.stderr.includes('npm ci') && bare.stderr.includes('--refdir'), bare.stderr);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
