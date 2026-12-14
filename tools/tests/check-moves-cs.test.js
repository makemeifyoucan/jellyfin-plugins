// tools/check-moves-cs.py's reading of string literals (spans_lines), and check-moves.sh on a made-up plugin in a
// scratch repository. Needs Python 3 and git: without Python it says so and passes. Run: node tools/tests/check-moves-cs.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { checks } = require('../checks');

const TOOLS = path.join(__dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'check-moves-cs-test-'));
process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));

if (spawnSync('python3', ['--version']).status !== 0) {
    console.log('check-moves-cs: 0 passed, 0 failed (skipped: needs python3)');
    process.exit(0);
}
const { check, run } = checks();

// spans_lines of each line, through the tool itself (its file name isn't a module name, so loaded by path).
function spans(lines) {
    const load = 'import importlib.util, json, sys\n'
        + 'spec = importlib.util.spec_from_file_location("cm", sys.argv[1])\n'
        + 'cm = importlib.util.module_from_spec(spec); spec.loader.exec_module(cm)\n'
        + 'print(json.dumps([cm.spans_lines(l) for l in json.load(sys.stdin)]))';
    const r = spawnSync('python3', ['-I', '-c', load, path.join(TOOLS, 'check-moves-cs.py')],
        { input: JSON.stringify(lines), encoding: 'utf8' });
    return r.status === 0 ? JSON.parse(r.stdout) : r.stderr;
}

// ---- spans_lines: which lines hold a string literal that goes on to the next ----

const cases = [
    // A verbatim string's doubled quotes are one quote each: three quotes in a row there open no raw string.
    ['var x = @"a""""b";', false],
    ['[GeneratedRegex(@"""[^""]*""|\'[^\']*\'|\\d+", RegexOptions.IgnoreCase)]', false],   // SCI's HealthRules.cs
    ['var x = @"a\\";', false],                       // a backslash ends nothing in a verbatim string
    ['var x = @"a"" b";', false],
    ['var x = @"a""', true],                          // its last quote is doubled: still open
    ['var x = @"first line', true],
    // A raw string: open when its run of quotes doesn't come again on the line.
    ['var x = """', true],
    ['var x = $$"""', true],
    ['var x = """ text', true],
    ['var x = """{"a":"b"}""";', false],
    ['var x = $$"""{"a":"{{a}}"}""";', false],
    ['var x = """a "" b""";', false],
    // A regular string, char literals, interpolation holes and comments.
    ['var x = "a\\"b";', false],
    ['var x = "a\\\\";', false],
    ['var x = "a\\";', true],
    ['var x = "unclosed', true],
    ['char c = \'"\';', false],
    ['char c = \'\\\'\'; var s = "a";', false],
    ['char c = \'\\u0022\';', false],
    ['var x = $"{(a ? "b" : "c")} d";', false],
    ['var x = $@"{a}"" ""{b}";', false],
    ['var x = $"{{ \\"";', false],
    ['var x = $"{new { A = "}" }.A}";', false],
    ['x(); // a "quote', false],
    ['x(/* a " */ 1);', false],
    ['var u = "http://a" + "b";', false],
    ['var x = "a" + @"b', true],
];
const got = spans(cases.map(([line]) => line));
cases.forEach(([line, want], i) => check(`spans_lines(${JSON.stringify(line)}) is ${want}`,
    Array.isArray(got) && got[i] === want, Array.isArray(got) ? got[i] : got));

// ---- check-moves.sh on a scratch repository: a plugin whose C# holds such a line ----

const repo = path.join(scratch, 'repo');
const src = path.join(repo, 'P', 'Jellyfin.Plugin.P');
fs.mkdirSync(path.join(repo, 'tools'), { recursive: true });
fs.mkdirSync(src, { recursive: true });
for (const f of ['check-moves.sh', 'check-moves-cs.py', 'check-moves.js']) {
    fs.copyFileSync(path.join(TOOLS, f), path.join(repo, 'tools', f));
    fs.chmodSync(path.join(repo, 'tools', f), 0o755);
}
fs.writeFileSync(path.join(src, 'Jellyfin.Plugin.P.csproj'), '<Project Sdk="Microsoft.NET.Sdk" />\n');
const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: repo, encoding: 'utf8' });
// A one-line verbatim regex with doubled quotes, as in SCI's HealthRules.cs.
const REGEX = '""""[^""]*""|\\d+';
const rules = (regex, multi) => [
    'namespace P;',
    '',
    'public static partial class Rules',
    '{',
    ...(multi ? ['    public static string A() => """', '        text', '        """;'] : ['    public static string A() => "a";']),
    '',
    `    [GeneratedRegex(@"${regex}")]`,
    '    private static partial Regex Variable();',
    '}',
    ''];
function commit(lines) {
    fs.writeFileSync(path.join(src, 'Rules.cs'), lines.join('\n'));
    git('add', '-A');
    git('commit', '-q', '-m', 'x');
    return git('rev-parse', 'HEAD').stdout.trim();
}
const movesSh = (base, head) => spawnSync(path.join(repo, 'tools', 'check-moves.sh'), ['--plugin', 'P', base, head],
    { cwd: repo, encoding: 'utf8' });

run(async () => {
    git('init', '-q');
    const lines = rules(REGEX);
    const base = commit(lines);
    // The same members, moved: the attribute and its method now come first.
    const moved = commit([...lines.slice(0, 4), ...lines.slice(6, 8), '', lines[4], ...lines.slice(8)]);
    let r = movesSh(base, moved);
    check('check-moves.sh: members moved past a one-line verbatim string with doubled quotes: exit 0',
        r.status === 0 && /OK: C# of P\/Jellyfin\.Plugin\.P/.test(r.stdout), r.stdout + r.stderr);
    const changed = commit(rules(REGEX.replace('\\d', '\\w')));
    r = movesSh(base, changed);
    check('check-moves.sh: that string changed: exit 1, its member named',
        r.status === 1 && /DIFFERENT members of P\.Rules/.test(r.stdout), r.stdout + r.stderr);
    const raw = commit(rules(REGEX, true));
    r = movesSh(base, raw);
    check('check-moves.sh: a raw string over three lines: exit 2, its line named',
        r.status === 2 && /Rules\.cs:5: a string literal spans lines/.test(r.stderr), r.stdout + r.stderr);
});
