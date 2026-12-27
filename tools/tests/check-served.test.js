// tools/check-served.js, on small made-up scripts and plugin folders. Needs acorn, from package.json, as the tool does.
// Run: node tools/tests/check-served.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const tool = path.join(__dirname, '..', 'check-served.js');
const { check: findAll, strip, read, sameCode } = require(tool);
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'served-test-'));
process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));

let pass = 0, fail = 0;
function check(name, ok, detail) {
    if (ok) { pass++; } else { fail++; console.log('FAIL', name, JSON.stringify(detail)); }
}
const texts = src => findAll(src).findings.map(f => `${f.line}: ${f.text}`);

// ---- strip(): the rule, on the plugins' own examples ----

const header = strip('/*\n * header\n */\nvar a = 1; // gone\n    // gone\n\n    var b = \'//not a comment\';\n');
check('strip: the opening block, // comments, blank lines and indentation go; a // in a string stays',
    header === 'var a = 1;\nvar b = \'//not a comment\';', header);
const breaks = strip('// c\nif (a) {\n\n    b()\n\t  (c)\n  }\r\n');
check('strip: every other line break stays', breaks === 'if (a) {\nb()\n(c)\n}', breaks);
check('strip: an opening block with code after it on its last line stays, its lines trimmed',
    strip('/* a\n */ var x;\n// y\nz;') === '/* a\n*/ var x;\nz;', strip('/* a\n */ var x;\n// y\nz;'));
// The characters besides \n that end a // comment, each with its name.
const TERMINATORS = [['\r', '\\r'], ['\u2028', 'U+2028'], ['\u2029', 'U+2029']];
// The opening block goes only when nothing but white space and comments follows its first */: a last line that also
// ends with another comment keeps the code between the two, and a comment that goes on to the next line keeps it all.
for (const [what, src, expected] of [
    ['code between it and a second comment on its line stays', "/* map */ 'use strict'; /* note */\nvar a;",
        "/* map */ 'use strict'; /* note */\nvar a;"],
    ['code between it and a second comment on its last line stays', '/* a\n */ init(); /* b */\nvar c;',
        '/* a\n*/ init(); /* b */\nvar c;'],
    ['it goes with comments after its */', '/*\n * map\n */ /* global ApiClient */ // end\nx;', 'x;'],
    ['it stays when a comment after its */ goes on over lines', '/* a\n */ /* b\n c */\nx;', '/* a\n*/ /* b\nc */\nx;'],
    ...TERMINATORS.map(([end, name]) => [
        `it stays when a // comment after its */ ends at a ${name} before code`, `/* a */ // x${end}y;\nz;`,
        `/* a */ // x${end}y;\nz;`]),
    ['it goes with a // comment after its */ and a Windows line end', '/* a\r\n */ // b\r\nx;', 'x;'],
    ...TERMINATORS.map(([end, name]) => [
        `it goes when a // comment after its */ ends at a ${name} before another comment`,
        `/* a\n */ // x${end}// y${end}/* z */\nw;`, 'w;']),
    ['it keeps its own lines starting with //, which may hold its */', '/* a\n// b */ code(); /* c */\n// d\nx();',
        '/* a\n// b */ code(); /* c */\nx();'],
]) {
    const got = strip(src);
    check(`strip: the opening block: ${what}`, got === expected, got);
}
const slashStar = strip('/*/\n still comment */\nvar a;');
check('strip: the opening /* doesn\'t count as its own close (/*/ opens a block)', slashStar === 'var a;', slashStar);
const empty = strip('/**/\nvar a;');
check('strip: an empty opening block goes', empty === 'var a;', empty);
check('strip: a block that isn\'t on the first line stays', strip('x;\n/* a */\ny;') === 'x;\n/* a */\ny;');
// A // comment ends at a \r, U+2028 or U+2029 too: a line starting with one goes only when the rest holds only comments.
for (const [end, name] of TERMINATORS) {
    const code = strip(`foo();\n  // note${end}bar();\nbaz();`);
    check(`strip: a line starting with // stays when code follows a ${name} in it`,
        code === `foo();\n// note${end}bar();\nbaz();`, code);
    const comments = strip(`foo();\n// a${end} // b${end}/* c */${end}\nbaz();`);
    check(`strip: ...and goes when only comments follow a ${name}`, comments === 'foo();\nbaz();', comments);
}
const windows = strip('var a;\r\n  // b\r\nc();');
check('strip: Windows line ends', windows === 'var a;\nc();', windows);
const nbsp = String.fromCharCode(0xa0), bom = String.fromCharCode(0xfeff), nel = String.fromCharCode(0x85);
check('strip: trims what .NET\'s Trim() does (a no-break space, U+0085), not U+FEFF',
    strip(`${nbsp}a;${nel}\n${bom}b;`) === `a;\n${bom}b;`, strip(`${nbsp}a;${nel}\n${bom}b;`));

// The plugins' own cases (Web Client Fixes', Server Control Interface's and DogEar's suites), here before their copies of
// the rule go (all-task-build-time-strip). Those their suites give a result for keep it...
for (const [what, src, expected] of [
    ['a one-line opening block with code after it stays; a // line after it goes', '/* one line */ var a;\n// gone\nvar b;',
        '/* one line */ var a;\nvar b;'],
    ['the opening block, // lines, blank lines, indentation and a // comment after code go',
        '/*\n * map\n */\n\'use strict\';\n    // why\n\n    var a = 1; // gone\n\tif (a) {\n        b(\'// in a string\');\n    }\n',
        '\'use strict\';\nvar a = 1;\nif (a) {\nb(\'// in a string\');\n}'],
    ['a line starting with // goes when only comments follow a mix of \\r, U+2028 and U+2029',
        'foo();\n// a\r // b\u2028/* c */\u2029\nbaz();', 'foo();\nbaz();'],
    ['the opening block goes when // comments a mix of \\r and U+2028 parts follow it', '/* a\n */ // x\r// y\u2028/* z */\nw;', 'w;'],
]) {
    const got = strip(src);
    check(`strip: ${what}`, got === expected, got);
}
// ...and those they only compared with strip() are pinned at what it gives on them (an unclosed opening block
// twice: two plugins' suites each held one).
const pinned = [
    ['', ''],
    ['  /* indented header */  \r\nvar a;', 'var a;'],
    ['/* header\n */ var a;\nvar b;', '/* header\n*/ var a;\nvar b;'],
    ['/* never closed\nvar a;', '/* never closed\nvar a;'],
    ['var a; /* not a header */\nvar b;', 'var a; /* not a header */\nvar b;'],
    ['var a;\n  /* a comment on its own line */\nvar b;\n/* over\n  lines */ var c;', 'var a;\n/* a comment on its own line */\nvar b;\n/* over\nlines */ var c;'],
    ['\u0085\u00a0var a;\u2028\u3000\n\ufeffvar b;\ufeff\n\u200b', 'var a;\n\ufeffvar b;\ufeff\n\u200b'],
    ['/* a */ /* b *//\nx;', '/* a */ /* b *//\nx;'],
    ['/* x */', ''],
    ['/* x */ y;', '/* x */ y;'],
    ['  /* a\n b */\n c;', 'c;'],
    ['/* never closed\nx;', '/* never closed\nx;'],
    ['a;\n/* not the opening one\n */\nb;', 'a;\n/* not the opening one\n*/\nb;'],
    ['/* a */\n/* b */\nc;', '/* b */\nc;'],
    ['\r\n\r\n// c\r\n\r', ''],
    ['x; // tail\n   //only\n\t/\n', 'x;\n/'],
    ['\u00a0/* x */\u00a0\ny;', 'y;'],
    ['\u0085/* x */\u0085\ny;', 'y;'],
    ['\u1680/* x */\u1680\ny;', 'y;'],
    ['\u3000/* x */\u3000\ny;', 'y;'],
    ['\u200b/* x */\u200b\ny;', '\u200b/* x */\u200b\ny;'],
    ['\ufeff/* x */\ufeff\ny;', '\ufeff/* x */\ufeff\ny;'],
    ['\u180e/* x */\u180e\ny;', '\u180e/* x */\u180e\ny;'],
];
const moved = pinned.filter(([src, expected]) => strip(src) !== expected).map(([src]) => src);
check(`strip: the plugins' ${pinned.length} other cases give what they gave when moved here`, moved.length === 0, moved);

// ---- strip(): a // comment after code ----

// The line as strip() leaves it, after one that isn't the opening block's.
const line = src => strip(`x;\n${src}`).slice(3);
for (const src of [
    'a();', '}', '});', 's = \'it\\\'s // here\';', 's = "a // b";', 's = "\\\\";', 't = `a // b $ {c \\` \\${`;', 'a /* b // c */;',
]) {
    for (const comment of ['// why', '//why', '  // it\'s "why"', '\t// a / b // c', '// $1 */ /* [', '// a\r// b\u2028']) {
        const got = line(`  ${src}${comment}\r`);
        check(`strip: a // comment after code goes: ${JSON.stringify(src + comment)}`, got === src, got);
    }
}
for (const [what, src] of [
    ['in a string', 'a = \'b // c\';'],
    ['in a template literal', 'a = `b // c`;'],
    ['in a regular expression\'s class', 'a = /[//]/;'],
    ['in a /* */ comment', 'a /* b // c */;'],
    ['in the text of a template literal begun above, after its ${ } part', '} b // c`;'],
    ['...or before another ${ } part of it', '} b // c ${'],
    ['...or with a quote before it', '} \'b\' // c`;'],
    ['in a string after such a literal closed, a quote in its text', '}>it\'s</a>` + \'http://x\';'],
    ['...or a /* in its text', '} /* ` + a(\'*/ //\');'],
]) {
    check(`strip: a // that isn't a comment stays: ${what}`, line(src) === src, line(src));
}
// Where only a parser could tell, the comment stays with its line.
for (const [what, src] of [
    ['a division', 'a = b / 2; // c'],
    ['a regular expression', 'if (b) /\'/.test(c); // d'],
    ['...one that holds a //', 'a = /[//]/; // b'],
    ['a template literal with a ${ } part', 'a = `b ${c}`; // d'],
    ['a string that doesn\'t end on its line', 'a\'; // b'],
    ['a /* */ comment that doesn\'t end on its line', 'a; /* b // c'],
    ['a } and then a `, which may be the end of a template literal begun above', '} // `b`'],
    ['a } and then a ${', '} // ${b}'],
    ...TERMINATORS.map(([end, name]) => [`a ${name} in the comment`, `a; // b${end}c();`]),
]) {
    check(`strip: a // comment after code stays with ${what}`, line(src) === src, line(src));
}
check('strip: a // comment after code goes with a ` and a ${ in it, when no } is before them', line('a; // `b` ${c}') === 'a;',
    line('a; // `b` ${c}'));
const kept = strip('/* a\n// b */ c(); // d\ne(); // f');
check('strip: ...and on the line of an opening block that stays', kept === '/* a\n// b */ c(); // d\ne();', kept);
check('strip: the line break after a comment that goes stays', strip('return // a\nb') === 'return\nb');

// ---- check(): what spans lines ----

const MAP = '/*\n * The map.\n */\n';
let found = texts(MAP + '(function () {\n    // why\n    var s = \'a // b\', t = `c ${s}`;\n'
    + '    /* one line */ f(s, t);\n})();\n');
check('a script with only its opening block over lines: nothing found', found.length === 0, found);
found = texts('var a = 1;\nvar s = \'one \\\n    two\';\n');
check('a string continued over lines: named by its lines, and it isn\'t the same code stripped (its indentation went)',
    found.length === 2 && found[0] === '2: a string continued over lines (lines 2-3)'
    && /2: stripped, it isn't the same code: token 9/.test(found[1]), found);
found = texts('var t = `one\ntwo`;\n');
check('a template literal over lines, even one stripping leaves alone', found.length === 1
    && found[0] === '1: a template literal over lines (lines 1-2)', found);
found = texts('var t = `one ${a}\n  two ${b}`;\n');
check('...its text after a ${ } part too',
    found.some(f => f.startsWith('1: a template literal over lines (lines 1-2)')), found);
found = texts('var a = 1;\n/*\n * later\n */\nvar b = 2;\n');
check('a /* */ comment over lines past the opening one', found.length === 1
    && found[0].startsWith('2: a /* */ comment over lines (lines 2-4): only the block the script opens with'), found);
found = texts('var a = 1; /*\n// x */ var b = 2;\n');
check('...one whose line starting with // went, with its */: it doesn\'t parse stripped', found.length === 2
    && found.some(f => f.startsWith('1: stripped, it doesn\'t parse')), found);
found = texts(`var s = "a${String.fromCharCode(0x2028)}b";\nvar a = 1; /*\n// x */\nvar b = 2;\n`);
check('stripped, it doesn\'t parse: filed at the source line of its error, acorn\'s (line:column) left out',
    found.some(f => f === '2: stripped, it doesn\'t parse: Unterminated comment'), found);
// The shapes the rule now strips as the same code: code after a terminator in a // line stays, and an opening block
// followed by // comments that a terminator parts goes.
for (const [end, name] of TERMINATORS) {
    const code = findAll(`x;\n// note${end}bar();\nbaz();\n`);
    check(`check(): a // line with code after a ${name}: nothing found, the code kept`,
        code.findings.length === 0 && code.stripped === `x;\n// note${end}bar();\nbaz();`, code);
    const block = findAll(`/* a\n */ // x${end}// y\nz;\n`);
    check(`check(): an opening block followed by // comments a ${name} parts: nothing found, the block gone`,
        block.findings.length === 0 && block.stripped === 'z;', block);
}
found = texts('/* a\n */ var x; /* b */\ny;\n');
check('an opening block with code after its */ on a line ending in */: the rule keeps it, so it may not span lines',
    found.length === 1 && found[0].startsWith('1: a /* */ comment over lines (lines 1-2)'), found);
found = texts('/*\n * map\n */ /* global ApiClient */\nx;\n');
check('an opening block with only a comment after its */: it goes, nothing found', found.length === 0, found);
found = texts('/*/ x\n */\ny;\n');
check('an opening block whose first line is /*/: its /* isn\'t its */, so the block goes whole', found.length === 0
    && findAll('/*/ x\n */\ny;\n').stripped === 'y;', found);
found = texts('\n/*\n * map\n */\nx;\n');
check('a block after a blank first line isn\'t the opening one (the rule keeps it), so it opens the stripped script',
    found.length === 2 && found[0].startsWith('2: a /* */ comment over lines (lines 2-4)')
    && found[1].startsWith('2: stripped twice, it loses more: its first 3 lines,'), found);
// ---- check(): stripped once ----
found = texts('/* a */\n/* b */\nc;\n');
check('a second /* */ block on a line of its own after the opening one: stripped twice, the script loses it',
    found.length === 1 && found[0] === '2: stripped twice, it loses more: its first line, a /* */ block it opens with'
    + ' once stripped (it is sent stripped once)', found);
found = texts('/* a */\n// b\n\n  /* c */ /* d */\nx;\n');
check('...filed at its line in the source, past the lines the strip drops', found.length === 1
    && found[0].startsWith('4: stripped twice, it loses more: its first line,'), found);
found = texts('/* a */\nx;\n/* b */\ny;\n');
check('...a block after code is kept stripped twice: nothing found', found.length === 0, found);
found = texts(bom + '/* a\n */\ny();\n');
check('a byte order mark first is left out, as the build\'s strip does: then as without it (the block goes)',
    found.length === 0, found);
check('...and the stripped script has none', findAll(bom + MAP + 'x;\n').stripped === 'x;');
found = texts(`var s = "a${String.fromCharCode(0x2028)}b";\nvar t = \`c ${'$'}{\n  d\n} e\`;\n`);
check('a U+2028 in a string, and a template literal\'s ${ } part over lines: served as they are, nothing found',
    found.length === 0, found);
found = texts(`var s = "a${String.fromCharCode(0x2028)}b";\r\nvar x = 1;\nvar t = \`a\nb\`;\n`);
check('lines are counted at \\n, as editors do: a U+2028 before a finding doesn\'t move it',
    found.length === 1 && found[0].startsWith('3: a template literal over lines (lines 3-4)'), found);
check('a script that doesn\'t parse throws acorn\'s SyntaxError', (() => {
    try { findAll('var a = \'open\n'); } catch (e) { return e instanceof SyntaxError; }
    return false;
})());

// ---- sameCode(): a line break moved is a difference, as automatic semicolons would fall elsewhere ----

const same = (a, b) => sameCode(read(a).tokens, read(b).tokens);
check('same code: the same tokens and breaks, whatever the spaces and comments',
    same('a\n  b // c\n/* d */ e', 'a\nb\ne') === null);
check('same code: a break in a comment between two tokens counts as one', same('a /*\n*/ b', 'a\nb') === null);
check('same code: a lone \\r ends a line as \\n does', same('a\rb', 'a\nb') === null && same('a\rb', 'a b') !== null);
const lost = same('return\nx', 'return x');
check('same code: a line break lost is named',
    lost && lost.line === 2 && lost.text.includes('token 2 is after a line break, "x"'), lost);
const extra = same('a', 'a b');
check('same code: a token more in the stripped one',
    extra && extra.text.includes('token 2 is nothing in the source and "b"'), extra);

// ---- the command, on plugin folders ----

let runs = 0;
function run(scriptsByPath, { yaml = true } = {}) {
    const name = 'Plugin' + runs++;
    const folder = path.join(scratch, name);
    fs.mkdirSync(folder, { recursive: true });
    if (yaml) { fs.writeFileSync(path.join(folder, 'build.yaml'), 'name: x\n'); }
    for (const [rel, text] of Object.entries(scriptsByPath)) {
        fs.mkdirSync(path.dirname(path.join(folder, rel)), { recursive: true });
        fs.writeFileSync(path.join(folder, rel), text);
    }
    const r = spawnSync(process.execPath, [tool, name + '/'], { cwd: scratch, encoding: 'utf8' });
    return { status: r.status, out: r.stdout + r.stderr, name };
}
const A = 'Jellyfin.Plugin.X/Web/a.js';
let r = run({ [A]: MAP + 'var a = 1; // why\n', 'Jellyfin.Plugin.X/bin/b.js': 'var t = `x\ny`;\n' });
check('command: passes, with each script\'s size whole and stripped; build output left out', r.status === 0
    && r.out.includes('served: the same code stripped (a.js 37 B, 10 B stripped)'), r.out);
r = run({ [A]: 'a = b / 2; // c\na = b / 3; // d\ne; // f\n', 'Jellyfin.Plugin.X/Web/b.js': 'a = b / 2; // c\n' });
check('command: counts the // comments the strip leaves', r.status === 0 && r.out.includes('B stripped with 2 // comments left;')
    && r.out.includes('B stripped with 1 // comment left)'), r.out);
r = run({ [A]: 'var a = 1;\nvar t = `x\ny`;\n' });
check('command: a finding: its file and line, exit 1', r.status === 1
    && r.out.includes(`${r.name}/${A}:2: a template literal over lines (lines 2-3)`)
    && r.out.includes('served: 1 found'), r.out);
r = run({ [A]: 'var a = \'open\n' });
check('command: a script that doesn\'t parse: can\'t check, exit 2, naming it', r.status === 2
    && r.out.includes(`can't parse ${r.name}/${A}`), r.out);
// Names declared twice in one function: each named with the line of its second declaration.
for (const [what, src, twice] of [
    ['functions at the top of a script', 'function f() {}\nfunction f() {}\n', ['2 f']],
    ['three times: each after the first', 'var f;\nvar f;\nvar f;\n', ['2 f', '3 f']],
    ['in a function in a function', '(function () {\n    a(() => {\n        var f;\n        function f() {}\n    });\n})();\n', ['4 f']],
    ['a parameter and a var', 'function a(f) {\n    var f;\n}\n', ['2 f']],
    ['in patterns', 'function a({ b, c: d = 1 }, [e, , ...g]) {\n    var b;\n    var c;\n    var { x: d } = b, [e] = b;\n    var g;\n}\n',
        ['2 b', '4 d', '4 e', '5 g']],
    ['two loops of one function', 'for (var i in a) b();\nfor (var i of a) b();\n', ['2 i']],
    ['in a function a parameter\'s default holds', 'function a(b = function () {\n    var f;\n    var f;\n}) {}\n', ['3 f']],
    ['a class\'s methods and static blocks', 'class A {\n    static { var f; }\n    static {\n        var f;\n        var f;\n    }\n    f() { var f; }\n    g() { var f; }\n}\n', ['5 f']],
    ['a function and one in a block, which code that isn\'t strict puts in the function too', 'function f() {}\nif (a) {\n    function f() {}\n}\n', ['3 f']],
    ['functions in two blocks', '\'use strict\';\nif (a) { function f() {} }\nelse { function f() {} }\n', ['3 f']],
    ['a name like toString', 'var toString;\n', []],
    ['none: let in two blocks, two catches, a named function\'s own name',
        '\'use strict\';\nif (a) { let f; } else { let f; }\n'
        + 'try { a(); } catch (e) { b(); }\ntry { a(); } catch (e) { b(); }\nvar h = function h() { var h; };\n', []],
]) {
    r = run({ [A]: src });
    const got = r.out.split('\n').map(l => /:(\d+): "(\w+)" is declared a second time/.exec(l)).filter(Boolean).map(m => `${m[1]} ${m[2]}`);
    check(`command: a name declared twice: ${what}`, got.join() === twice.join() && r.status === (twice.length ? 1 : 0), r.out);
}
r = run({});
check('command: a plugin with no scripts passes', r.status === 0 && r.out.includes('(no scripts)'), r.out);
r = run({ [A]: 'var a;\n' }, { yaml: false });
check('command: a folder without a build.yaml: exit 2', r.status === 2 && r.out.includes('no plugin folder'), r.out);
const usage = spawnSync(process.execPath, [tool], { encoding: 'utf8' });
check('command: no folder: the usage, exit 2', usage.status === 2 && usage.stderr.includes('usage:'), usage.stderr);

// A copy of the tool where no node_modules is above it, nor through NODE_PATH or ~/.node_modules: acorn can't be found.
const alone = path.join(scratch, 'alone', 'tools', 'check-served.js');
fs.mkdirSync(path.dirname(alone), { recursive: true });
fs.copyFileSync(tool, alone);
// It loads acorn through check-organization.js, so that goes too.
fs.copyFileSync(path.join(__dirname, '..', 'check-organization.js'),
    path.join(path.dirname(alone), 'check-organization.js'));
const bare = spawnSync(process.execPath, [alone, 'nowhere'],
    { cwd: scratch, encoding: 'utf8', env: { ...process.env, NODE_PATH: '', HOME: scratch } });
check('acorn missing: can\'t check, says to run npm ci', bare.status === 2 && bare.stderr.includes('npm ci'),
    bare.stderr);

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
