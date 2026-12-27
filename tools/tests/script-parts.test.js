// A script written in parts (x.js, its parts under x/): whole(), sources() and scripts() of tools/strip.js, tools/join.js
// (the script at a commit too), and what the checks make of one: tools/check-served.js, tools/check-organization.js and
// tools/check-moves.sh, on made-up plugins in a scratch repository. The build's part is strip-build.test.js's.
// Needs git, and acorn from package.json. Run: node tools/tests/script-parts.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { onlyScratchGit } = require('../scratch-git');
const { checks } = require('../checks');
const { whole, sources, scripts, strip } = require('../strip');

const TOOLS = path.join(__dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'script-parts-test-'));
process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));
onlyScratchGit(scratch);
const { check, run } = checks();

const write = (file, text) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
};
const thrown = f => { try { f(); return null; } catch (e) { return e.message; } };
const equal = (name, got, want) => check(name, JSON.stringify(got) === JSON.stringify(want), got);

// A plugin of its own: a script with the given text, and its parts.
let plugins = 0;
function plugin(text, files = {}) {
    const folder = path.join(scratch, `Plug${plugins++}`);
    write(path.join(folder, 'build.yaml'), 'name: "P"\n');
    write(path.join(folder, 'tests', 'organization.json'), '{}\n');
    const web = path.join(folder, 'Jellyfin.Plugin.P', 'Web');
    write(path.join(web, 'x.js'), text);
    Object.entries(files).forEach(([name, part]) => write(path.join(web, 'x', name), part));
    return { folder, web, script: path.join(web, 'x.js') };
}

const X = '/*\n * The map.\n */\n(function () {\n    // @include x/a.js\n    // @include x/shared/b.js\n    a(b);\n})();\n';
const A = '// ==== a: what it is\nfunction a(n) {\n    return n;\n}\n';
const B = '// ==== b\n\nvar b = 1;\n';
const WHOLE = '/*\n * The map.\n */\n(function () {\n    // ==== a: what it is\n    function a(n) {\n        return n;\n    }\n'
    + '    // ==== b\n\n    var b = 1;\n    a(b);\n})();\n';

// ---------------------------------------------------------------- whole(), sources() and scripts()

{
    const { folder, web, script } = plugin(X, { 'a.js': A, 'shared/b.js': B, 'notes.txt': 'no script' });
    const got = whole(script);
    equal('whole: each part in the place of the line that includes it, at its indentation, empty lines left empty', got.text, WHOLE);
    equal('sources: the script and its parts', sources(folder),
        ['x.js', 'x/a.js', 'x/shared/b.js'].map(file => `Jellyfin.Plugin.P/Web/${file}`));
    equal('scripts: the script, not its parts', scripts(folder), ['Jellyfin.Plugin.P/Web/x.js']);
    const at = line => { const { file, line: l } = got.at(line); return `${path.relative(web, file)}:${l}`; };
    equal('whole: where a line comes from: the script, a part, the script after its parts',
        [1, 4, 5, 7, 11, 12, 13].map(at), ['x.js:1', 'x.js:4', 'x/a.js:1', 'x/a.js:3', 'x/shared/b.js:3', 'x.js:7', 'x.js:8']);
}
{
    const { folder, script } = plugin('var a = 1;\n');
    equal('whole: a script with no parts is its own text', whole(script).text, 'var a = 1;\n');
    write(path.join(folder, 'Jellyfin.Plugin.P', 'Web', 'y', 'z.js'), 'var z;\n');
    equal('scripts: a script in a folder that no script is named as is one of its own', scripts(folder),
        ['Jellyfin.Plugin.P/Web/x.js', 'Jellyfin.Plugin.P/Web/y/z.js']);
}
{
    const { script } = plugin('\uFEFF// @include x/a.js\nvar x;\n', { 'a.js': '\uFEFFvar a;' });
    equal('whole: byte order marks left out, a part\'s last line ended or not', whole(script).text, 'var a;\nvar x;\n');
}
{
    const { web, script, folder } = plugin('var x;\n// @include x/a.js\n// @include x/a/c.js\n',
        { 'a.js': '/* A map,\n   over lines. */\nvar a;\n', 'a/c.js': 'var c;\n' });
    const got = whole(script);
    equal('whole: a part\'s opening block left out, as over lines it could stand only at the top', got.text, 'var x;\nvar a;\nvar c;\n');
    equal('whole: ...and the lines after it still known', got.at(2), { file: path.join(web, 'x', 'a.js'), line: 3 });
    equal('scripts: a part under a folder named as another part belongs to the script', scripts(folder), ['Jellyfin.Plugin.P/Web/x.js']);
}
{
    const { script, web } = plugin('// @include x/a.js\n', { 'a.js': '' });
    fs.writeFileSync(path.join(web, 'x', 'a.js'), Buffer.from('\uFEFFvar a;\n', 'utf16le'));
    equal('whole: a part in UTF-16: refused', thrown(() => whole(script)), `not UTF-8, save it as UTF-8: ${path.join(web, 'x', 'a.js')}`);
}
for (const [what, text, files, message] of [
    ['a part no line includes', 'var x;\n', { 'a.js': A }, 'no line includes its part x/a.js'],
    ['two of them', 'var x;\n', { 'a.js': A, 'b.js': B }, 'no line includes its parts x/a.js, x/b.js'],
    ['a line including no file', '// @include x/gone.js\n', { 'a.js': A }, 'line 1 includes x/gone.js, which isn\'t a .js file in the folder x/ beside it'],
    ['a part in a folder git ignores, included or not', 'var x;\n', { 'obj/a.js': A }, 'its part x/obj/a.js is in a folder git ignores: move it to another'],
    ['a line including a file from elsewhere', 'var x;\n// @include ../x.js\n', {}, 'line 2 includes ../x.js, which isn\'t a .js file in the folder x/ beside it'],
    ['a part included twice', '// @include x/a.js\n// @include x/a.js\n', { 'a.js': A }, 'line 2 includes x/a.js, which an earlier line includes'],
    ['a part including another', '// @include x/a.js\n', { 'a.js': 'var a;\n// @include x/b.js\n', 'b.js': B }, 'x/a.js is a part, and line 2 of it includes another'],
    ['an include line that isn\'t one (a Windows line end)', '// @include x/a.js\r\n', { 'a.js': A }, 'no line includes its part x/a.js'],
]) {
    const { script } = plugin(text, files);
    equal(`whole: ${what}: refused`, thrown(() => whole(script)), message);
}

{
    const { web } = plugin('var x;\n');
    write(path.join(web, 'bin.js'), '// @include bin/a.js\n');
    write(path.join(web, 'bin', 'a.js'), A);
    equal('whole: a script whose own folder of parts git ignores: refused', thrown(() => whole(path.join(web, 'bin.js'))),
        'its part bin/a.js is in a folder git ignores: move it to another');
}

// ---------------------------------------------------------------- the checks

const node = (tool, folder) => {
    const r = spawnSync(process.execPath, [path.join(TOOLS, tool), path.basename(folder)], { cwd: scratch, encoding: 'utf8' });
    return { status: r.status, lines: r.stdout.trim().split('\n').filter(Boolean), err: r.stderr.trim() };
};
{
    const { folder } = plugin(X, { 'a.js': A, 'shared/b.js': B });
    equal('check-served: the script whole, its size with its parts', node('check-served.js', folder).lines,
        [`served: the same code stripped (x.js ${WHOLE.length} B, ${strip(WHOLE).length} B stripped)`]);
    equal('check-organization: the script and each part', node('check-organization.js', folder),
        { status: 0, lines: [`organization: 3 scripts pass (0 allowed by ${path.basename(folder)}/tests/organization.json)`], err: '' });
}
{
    const { folder } = plugin(X, { 'a.js': A, 'shared/b.js': 'var b = 1;\n/* two\n   lines */\n' });
    const found = node('check-served.js', folder).lines[0];
    check('check-served: a finding in a part is at the part\'s own lines',
        found.startsWith(`${path.basename(folder)}/Jellyfin.Plugin.P/Web/x/shared/b.js:2: a /* */ comment over lines (lines 2-3)`), found);
    const lost = plugin(X, { 'a.js': A });
    const r = node('check-served.js', lost.folder);
    check('check-served: parts that don\'t fit: exit 2, naming the script and the line', r.status === 2
        && r.err.endsWith('Web/x.js: line 6 includes x/shared/b.js, which isn\'t a .js file in the folder x/ beside it'), r);
}
{
    // Each part parses, and the whole doesn't: two parts declaring one name, and code only sloppy or module code allows.
    for (const [what, a, b] of [['two parts declare one name', 'const key = 1;\n', '// why\nconst key = 2;\n'],
        ['a part breaks the script\'s strict mode', 'var a;\n', '// why\ndelete a;\n'],
        ['a part awaits where no async function is', 'var a;\n', '// why\nawait a;\n']]) {
        const { folder } = plugin('\'use strict\';\n(function () {\n    // @include x/a.js\n    // @include x/b.js\n})();\n', { 'a.js': a, 'b.js': b });
        const r = node('check-served.js', folder);
        check(`check-served: ${what}: exit 2, at the part's own line`, r.status === 2 && r.err.startsWith(
            `can't parse ${path.basename(folder)}/Jellyfin.Plugin.P/Web/x/b.js:2: `), r);
    }
}
// A statement with no semicolon goes on with what comes next, over the edge of a part, though each file parses by itself.
const EDGE = 'a statement goes on past the edge of the part';
for (const [what, x, a, b, found] of [
    ['a part\'s last one, into the next part\'s bracket', X2(), 'var a = f()\n', '(function () {})();\n', `x/a.js:1: ${EDGE} x/a.js`],
    ['...into its operator', X2(), 'a = 1\n', '-b;\n', `x/a.js:1: ${EDGE} x/a.js`],
    ['...into the script\'s own bracket after it', X2('(g)();\n'), 'var a;\n', 'f()\n', `x/b.js:1: ${EDGE} x/b.js`],
    ['the script\'s own before it, into a part', X2().replace('{\n', '{\n    var c = f\n'), '(g)();\n', 'var b;\n', `x.js:2: ${EDGE} x/a.js`],
    ['...over a whole part, to its own end', X2('(g)();\n').replace('{\n', '{\n    var c = f\n'), '(g)()\n', '(h)()\n', `x.js:2: ${EDGE} x/a.js`],
    ['none: the engine ends each', X2(), 'var a = f()\n', 'var b = 1\n', null],
    ['none: an empty part, one of comments, and a function around them', X2(), '', '// why\n', null],
]) {
    const { folder } = plugin(x, { 'a.js': a, 'b.js': b });
    const r = node('check-served.js', folder);
    check(`check-served: a statement past a part's edge: ${what}`, found ? r.status === 1 && r.lines.length === 2
        && r.lines[0] === `${path.basename(folder)}/Jellyfin.Plugin.P/Web/${found}: end it with a semicolon` : r.status === 0, r);
}
function X2(after = '') {
    return `(function () {\n    // @include x/a.js\n    // @include x/b.js\n${after}})();\n`;
}
// Parts share the function they are in, so a name two of them declare is one: the browser takes the later function for
// both. (What isn't in parts is check-served.test.js's.)
for (const [what, x, a, b, found] of [
    ['a function of each', X2(), 'function f() {}\n', '// why\nfunction f(n) {}\n', ['x/b.js:2: "f"', 'x/a.js:1']],
    ['a function and a var, in a block of the other', X2(), 'function f() {}\n', 'if (g) {\n    var f = 1;\n}\n', ['x/b.js:2: "f"', 'x/a.js:1']],
    ['a var of each', X2(), 'var a, f;\n', 'var f;\n', ['x/b.js:1: "f"', 'x/a.js:1']],
    ['the script\'s own, after its parts', X2('    var f;\n'), '/* A map,\n   over lines. */\nfunction f() {}\n', '', ['x.js:4: "f"', 'x/a.js:3']],
    ['none: names inside functions of their own', X2(), 'function a() { var f; }\n', 'function b(f) {}\nvar f;\n', null],
]) {
    const { folder } = plugin(x, { 'a.js': a, 'b.js': b });
    const r = node('check-served.js', folder);
    const web = `${path.basename(folder)}/Jellyfin.Plugin.P/Web/`;
    check(`check-served: a name two parts declare: ${what}`, found ? r.status === 1 && r.lines.length === 2 && r.lines[0]
        === `${web}${found[0]} is declared a second time in one function, first at ${web}${found[1]}: rename one` : r.status === 0, r);
}
{
    // A part is held to the rules on its own: whole statements, functions, stretches, and a map past 500 lines.
    const half = plugin(X, { 'a.js': 'function a(n) {\n', 'shared/b.js': 'return n;\n}\nvar b = 1;\n' });
    const r = node('check-organization.js', half.folder);
    check('check-organization: a part that isn\'t whole statements: exit 2, naming it', r.status === 2 && /can't parse .*Web\/x\/a\.js/.test(r.err), r);
    const vars = (n, name) => Array.from({ length: n }, (_, i) => `var ${name}${i};`).join('\n');
    const long = map => `${map}// ==== b: a long one\n// ---- one\n${vars(280, 'v')}\n// ---- two: more\n${vars(280, 'w')}\n`;
    const lines = map => node('check-organization.js', plugin(X, { 'a.js': A, 'shared/b.js': long(map) }).folder).lines[0]
        .replace(/^Plug\d+\/Jellyfin\.Plugin\.P\/Web\//, '');
    equal('check-organization: a part over 500 lines without a map: found', lines(''),
        'x/shared/b.js:1: no map: a script over 500 lines opens with a map of its sections (a /* */ comment before any code)');
    const mapped = lines('/*\n * b: one; two.\n */\n');
    check('check-organization: ...with one: passes', / pass \(0 allowed/.test(mapped), mapped);
}

// ---------------------------------------------------------------- at a commit: join.js and check-moves.sh

const repo = path.join(scratch, 'repo');
for (const tool of ['check-moves.sh', 'check-moves.js', 'join.js', 'strip.js']) write(path.join(repo, 'tools', tool), fs.readFileSync(path.join(TOOLS, tool), 'utf8'));
fs.symlinkSync(path.join(TOOLS, '..', 'node_modules'), path.join(repo, 'node_modules'));
write(path.join(repo, '.gitignore'), 'node_modules\n');
const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' });
const web = path.join(repo, 'Plug', 'Jellyfin.Plugin.P', 'Web');
const x = 'Plug/Jellyfin.Plugin.P/Web/x.js';
// One version of the script (its folder emptied first), committed.
function version(files) {
    fs.rmSync(web, { recursive: true, force: true });
    Object.entries(files).forEach(([name, text]) => write(path.join(web, name), text));
    git('add', '-A');
    const made = git('commit', '-q', '-m', 'v');
    if (made.status !== 0) throw new Error(`no commit: ${made.stderr}`);
    return git('rev-parse', 'HEAD').stdout.trim();
}
git('init', '-q');
const one = version({ 'x.js': WHOLE });
const cut = version({ 'x.js': X, 'x/a.js': A, 'x/shared/b.js': B });
const join = (cwd, ...args) => {
    const r = spawnSync(process.execPath, [path.join(TOOLS, 'join.js'), ...args], { cwd, encoding: 'utf8' });
    return { status: r.status, out: r.stdout, err: r.stderr.trim() };
};
equal('join.js: the script whole, from its files', join(repo, x), { status: 0, out: WHOLE, err: '' });
write(path.join(web, 'x', 'a.js'), 'var edited;\n');
equal('join.js: ...as it was at a commit, its parts too', join(repo, x, cut), { status: 0, out: WHOLE, err: '' });
equal('join.js: ...from a folder of the repository, and by a path up from it', join(path.join(web, 'x'), '../x.js', 'HEAD').out, WHOLE);
equal('join.js: ...one with no parts there, though it has some now', join(repo, x, one).out, WHOLE);
let r = join(repo, 'Plug/y.js', cut);
check('join.js: no such script at the commit: exit 1, git\'s reason', r.status === 1 && r.out === '' && /Plug\/y\.js/.test(r.err), r);
r = join(repo);
check('join.js: no script given: exit 2', r.status === 2 && r.err.startsWith('usage: '), r);

// check-moves.sh, its exit code and its lines, each checked once.
const moves = (what, args, status, lines) => {
    const run = spawnSync('bash', ['tools/check-moves.sh', ...args], { cwd: repo, encoding: 'utf8' });
    const got = (run.stdout + run.stderr).trim().split('\n');
    check(`check-moves.sh: ${what}`, run.status === status && got.length === lines.length
        && lines.every((line, i) => got[i].startsWith(line)), { status: run.status, got });
};
moves('a script cut into parts: the same program, compared once', [one, cut], 0, [`OK: ${x} (`]);
moves('...and put together again', [cut, one], 0, [`OK: ${x} (`]);
moves('a part changed in the working tree: different, each side\'s line in its own file', [cut], 1,
    ['DIFFERENT in the program > statement 1 (function): statement 1 is only in the new version', '  old (none)',
        `  new ${x.replace('.js', '/a.js')}:1  var edited;`, 'DIFFERENT in the program > statement 1 (function): function a is gone',
        `  old ${x.replace('.js', '/a.js')} (base):2  function a(n) {`, '  new (none)', `DIFFERENT: ${x} (`]);
const moved = version({ 'x.js': X.replace('x/a.js', 'x/a2.js'), 'x/a2.js': '// why\n' + A, 'x/shared/b.js': B });
moves('a part renamed, a comment added: the same program', [cut, moved], 0, [`OK: ${x} (`]);
const between = version({ 'x.js': X, 'x/a.js': '// ==== a\nvar b = 1;\n', 'x/shared/b.js': A });
moves('a function moved to another part: the same program', [cut, between], 0, [`OK: ${x} (`]);
const y = x.replace('x.js', 'y.js');
const renamed = version({ 'y.js': X.replace(/x\//g, 'y/'), 'y/a.js': A, 'y/shared/b.js': B });
moves('a script renamed with its parts: compared once, against its old name', [cut, renamed], 0, [`OK: ${y} (renamed from ${x}) (`]);
const lone = version({ 'x.js': X, 'x/a.js': A, 'x/shared/b.js': B, 'y.js': 'var y;\n' });
moves('a script of its own beside it: new, the parts unchanged', [cut, lone], 1, [`DIFFERENT: ${y} is new`]);
const nested = version({ 'x.js': X + '// @include x/a/c.js\n', 'x/a.js': A, 'x/a/c.js': 'var c;\n', 'x/shared/b.js': B });
const commented = version({ 'x.js': X + '// @include x/a/c.js\n', 'x/a.js': A, 'x/a/c.js': '// why\nvar c;\n', 'x/shared/b.js': B });
moves('a comment in a part under a folder named as another part: the same program', [nested, commented], 0, [`OK: ${x} (`]);
const beside = { 'x.js': X, 'x/a.js': A, 'x/shared/b.js': B, '../../tests/js/h.js': 'var h;\n', '../../tests/js/h/util.js': 'var util;\n' };
const tests = version(beside);
const noted = version({ ...beside, '../../tests/js/h.js': '// why\nvar h;\n' });
moves('a script that isn\'t a plugin\'s shipped one, beside a folder of its name: compared alone', [tests, noted], 0,
    ['OK: Plug/tests/js/h.js (']);
fs.rmSync(path.join(repo, 'Plug', 'tests'), { recursive: true });
const line = version({ 'x.js': 'var s = "\u2028\u2028";\nvar t = 1;' });
const next = version({ 'x.js': 'var s = "\u2028\u2028";\nvar t = 2;' });
moves('a change below a string holding U+2028: its line as an editor counts it', [line, next], 1, [
    'DIFFERENT in the program: statement 2 differs', `  old ${x} (base):2  var t = 1;`, `  new ${x}:2  var t = 2;`, `DIFFERENT: ${x} (`]);
const broken = version({ 'x.js': 'var x;\n', 'x/a.js': A });
moves('parts that don\'t fit: exit 2, saying so', [cut, broken], 2, [`check-moves.js: ${x}: no line includes its part x/a.js`]);
const half = version({ 'x.js': X, 'x/a.js': A, 'x/shared/b.js': '// ==== b\nvar b = ;\n' });
moves('a part that doesn\'t parse: exit 2, its own line named', [cut, half], 2, [`check-moves.js: ${x}: ${x.replace('.js', '/shared/b.js')}:2: Unexpected token`]);
const gone = version({ 'z.js': 'var zebra = [1, 2, 3];\n' });
moves('the script and its parts gone: said once', [cut, gone], 1, [`DIFFERENT: ${x} is gone`, `DIFFERENT: ${x.replace('x.js', 'z.js')} is new`]);

run(async () => {}); // the checks above ran as the file loaded: the summary
