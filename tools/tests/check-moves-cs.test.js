// tools/check-moves-cs.py's reading of literals and comments (line_codes), and check-moves.sh on a made-up plugin in
// a scratch repository: members moved and changed, a type header, and static initializers across partial files.
// Needs Python 3 and git: without Python it says so and passes. Run: node tools/tests/check-moves-cs.test.js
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

// One of the tool's readings of each line, through the tool itself (its file name isn't a module name, so loaded by
// path): their results, or Python's error. spans: whether a string literal on the line goes on to the next. code:
// the line's code. names_in: whether the line's code names P.Names' static B (names_in_global: N's, a type in no
// namespace).
const READ = { spans: 'cm.line_codes([l])[0] is None', code: 'cm.line_codes([l])[0]',
    names_in: 'cm.names_in(cm.line_codes([l])[0], "B", "P.Names")',
    names_in_global: 'cm.names_in(cm.line_codes([l])[0], "B", ".N")' };
function each(fn, lines) {
    const load = 'import importlib.util, json, sys\n'
        + 'spec = importlib.util.spec_from_file_location("cm", sys.argv[1])\n'
        + 'cm = importlib.util.module_from_spec(spec); spec.loader.exec_module(cm)\n'
        + `print(json.dumps([${READ[fn]} for l in json.load(sys.stdin)]))`;
    const r = spawnSync('python3', ['-I', '-B', '-c', load, path.join(TOOLS, 'check-moves-cs.py')],
        { input: JSON.stringify(lines), encoding: 'utf8' });
    return r.status === 0 ? JSON.parse(r.stdout) : r.stderr;
}
function table(fn, cases) {
    const got = each(fn, cases.map(([line]) => line));
    cases.forEach(([line, want], i) => check(`${fn}(${JSON.stringify(line)}) is ${JSON.stringify(want)}`,
        Array.isArray(got) && got[i] === want, Array.isArray(got) ? got[i] : got));
}

// ---- spans: which lines hold a string literal that goes on to the next ----

table('spans', [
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
    // An interpolation hole's format, after its :, is the string's text.
    ['var s = $"{ratio:0.0\\"%\\"}";', false],
    ['var s = $"{d:yyyy//MM}";', false],
    ['var s = $"{x:0/*}";', false],
    ['var s = $"{global::P.X:N0}";', false],
    ['var s = $"{(', true],                           // a hole going on to the next line
]);

// ---- code: an initializer's code, as the check of statics across partial files reads it ----

table('code', [
    ['\'"\' + Other + \'"\';', '"" + Other + "";'],     // a quote in a char literal opens no string
    ['@"C:\\" + Other;', '"" + Other;'],                // nor a backslash before a verbatim string's last quote
    ['"a;b" + Other', '"" + Other'],                      // a ; in a string ends nothing
    ['"""x;y""" + Other', '"" + Other'],
    ['$"{A}{B}".Length + C; // D', 'A B"".Length + C; '],  // a hole's code is code; a comment isn't
    ['F(/* G */ H)', 'F(  H)'],
    ['$"""{B}"""', 'B""'],                              // a raw string's holes are code too
    ['$$"""{"a":"{{B}}"}"""', 'B""'],                   // its single braces are text
    ['$"{d:yyyy//MM}" + B', 'd"" + B'],
    ['/* why */ private int B;', 'private int B;'],    // a comment the line opens with: the code starts after
]);

// ---- names_in: a static of the type's own, alone or through its type's name ----

table('names_in', [
    ['B + 1', true],
    ['Names.B', true],
    ['P.Names.B', true],
    ['global::P.Names.B', true],
    ['Names<int>.B', true],
    ['P.Names<T>.B', true],
    ['Names<List<int>>.B', true],
    ['Arr[1..B]', true],                                 // a range's .. is no member access
    ['Other.Names.B', false],                             // another type of the same name
    ['obj.Names.B', false],
    ['x.B', false],
    ['"B"', false],
]);
table('names_in_global', [
    ['N.B', true],
    ['x?.N.B', false],
    ['arr[0].N.B', false],
]);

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
// git, and the tool, find only the scratch repository (a hook's GIT_DIR or GIT_INDEX_FILE names another), and a
// commit needs no signing.
const env = { ...process.env, GIT_CEILING_DIRECTORIES: scratch };
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_INDEX_FILE']) delete env[k];
const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false',
    ...args], { cwd: repo, env, encoding: 'utf8' });
// A one-line verbatim regex with doubled quotes, as in SCI's HealthRules.cs.
const REGEX = '""""[^""]*""|\\d+';
const rules = (regex, multi) => [
    'namespace P;',
    '',
    'public static partial class Rules',
    '{',
    ...(multi ? ['    public static string A() => """', '        text', '        """;']
        : ['    public static string A() => "a";']),
    '',
    `    [GeneratedRegex(@"${regex}")]`,
    '    private static partial Regex Variable();',
    '}',
    ''];
// Commits the plugin's C#: Rules.cs alone, or each file named.
function commit(files) {
    for (const f of fs.readdirSync(src).filter(f => f.endsWith('.cs'))) { fs.rmSync(path.join(src, f)); }
    for (const [name, lines] of Object.entries(Array.isArray(files) ? { 'Rules.cs': files } : files)) {
        fs.writeFileSync(path.join(src, name), lines.join('\n'));
    }
    for (const r of [git('add', '-A'), git('commit', '-q', '-m', 'x')]) {
        if (r.status !== 0) { throw new Error('git: ' + r.stderr); }
    }
    return git('rev-parse', 'HEAD').stdout.trim();
}
const movesSh = (base, head) => spawnSync(path.join(repo, 'tools', 'check-moves.sh'), ['--plugin', 'P', base, head],
    { cwd: repo, env, encoding: 'utf8' });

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

    // A static initializer that names a static now declared in another file of its partial type: across files the
    // compiler picks which runs first. Each case is its own type Names<n>: what is in its one file, then what goes to
    // Names<n>.B.cs; all cases are moved in one commit.
    const partial = (n, body) => ['namespace P;', '', `public static partial class Names${n}`, '{',
        ...body.map(line => line.replace(/TYPE/g, `Names${n}`)), '}', ''];
    const b = ['    private static readonly string B = "b";'];
    const cases = [
        ['after a quote in a char literal', ['    private static readonly string A = \'"\' + B + \'"\';']],
        ['after a ; in a string, on its next line', ['    private static readonly string A = "a;" +', '        B;']],
        ['after a ; in a lambda\'s body', ['    private static readonly Lazy<string> A = new(() =>', '    {',
            '        var x = "a";', '        return x + B;', '    });']],
        ['through its namespace', ['    private static readonly string A = P.Names3.B;']],
        ['in a static property\'s initializer', ['    private static string A { get; } = B;']],
        ['in a raw interpolated string\'s hole', ['    private static readonly string A = $"""{B}""";']],
        ['whose string holds "const "', ['    private static readonly string A = Hint;'],
            ['    private static readonly string Hint = "const x";'], 'Hint'],
        ['as an overload in another file', ['    private static int Parse(string x) => 0;',
            '    private static readonly int A = Parse(1);'], ['    private static int Parse(int x) => x;'], 'Parse'],
        ['after a comment over two lines',
            ['    private static readonly string A = /* see', '        https://x */ B;']],
        ['with two modifiers before static and one after', ['    private new static volatile string A = B;']],
        // A comment that reads like a static's declaration declares nothing: C stays in A's file alone.
        ['declared in a comment there', ['    private static readonly string C = "c";',
            '    private static readonly string A = C;'], ['    private static int D; // static C;'], null],
        // B named only in a comment over two lines.
        ['in a comment over two lines', ['    private static readonly string C = "c";',
            '    private static readonly string A = /* not', '        B */ C;'], b, null],
        // A static lambda's parameter is no static of its type.
        ['as a static lambda\'s parameter', ['    private static readonly Func<int, int> A = x => x * 2;'],
            ['    public Func<int, int> F = static x => x + 1;'], null],
        ['a method whose attribute holds a ]', ['    private static readonly int A = M();'],
            ['    [Attr(typeof(int[]))] private static int M() => 1;'], 'M'],
        ['on the line a comment over two lines closes',
            ['    /* note', '    end */ private static readonly string A = B;']],
        ['with an attribute', ['    [ThreadStatic] private static string A = B;']],
        ['after a #region whose text holds /*',
            ['    #region Paths /* and globs', '    private static readonly string A = B;', '    #endregion']],
        ['of a tuple type', ['    private static readonly int A = T.X;'],
            ['    private static (int X, int Y) T = (1, 2);'], 'T'],
        ['declared after a comment its line opens with', ['    private static readonly string A = B;'],
            ['    /* why */ private static readonly string B = "b";']],
        ['whose attribute holds brackets two deep', ['    private static readonly string A = B;'],
            ['    [A(x[i[0]])] private static string B = "b";']],
        ['as a second declarator', ['    private static readonly int A = Z;'],
            ['    private static int Y = 1, Z = 2;'], 'Z'],
        // An operator's body runs when it is called: it is no initializer.
        ['in an operator\'s body', ['    public static bool operator ==(TYPE a, TYPE c) => a.Equals(B);'], b, null],
        // A static constructor and a conversion operator declare no static named after the type.
        ['through its type\'s name', ['    private static readonly int A = TYPE.Other;',
            '    private static readonly int Other = 1;'],
            ['    static TYPE() { }', '    public static implicit operator TYPE(int b) => null;'], null],
    ];
    const one = {}, split = {};
    cases.forEach(([, a, moved = b], n) => {
        one[`Names${n}.cs`] = partial(n, [...moved, ...a]);
        Object.assign(split, { [`Names${n}.cs`]: partial(n, a), [`Names${n}.B.cs`]: partial(n, moved) });
    });
    r = movesSh(commit(one), commit(split));
    check('check-moves.sh: statics moved to other partial files: exit 1', r.status === 1, r.stdout + r.stderr);
    cases.forEach(([what, , , name = 'B'], n) => {
        const said = new RegExp(`DIFFERENT P\\.Names${n}\\.\\w+ \\(P/Jellyfin\\.Plugin\\.P/Names${n}\\.cs\\) names `
            + `${name || '\\w+'}, a static declared in P/Jellyfin\\.Plugin\\.P/Names${n}\\.B\\.cs:`).test(r.stdout);
        check(name ? `check-moves.sh: an initializer naming ${name} ${what}, ${name} moved to another partial file: `
            + 'named'
            : `check-moves.sh: an initializer naming a static ${what}: not named`, said === !!name, r.stdout);
    });

    // Three records, changed in one commit. A ) in S's default string, or in a comment in T's header, closes nothing:
    // their parameters' order is still compared. A ( in R's opens nothing: its members are still compared one by one.
    // Old's initializer named a static in its other file in base already: not this change's. Merge's two files become
    // one, its initializer before the static it names. U's comment line changes: comments aren't code. V's header
    // holds a comment over two lines whose second line holds a ).
    const params = (xy) => ['namespace P;', '', `public record S(string Close = ")", ${xy});`, ''];
    const commented = (xy) => ['namespace P;', '', 'public record T(', '    string A, // see x)', `    ${xy});`, ''];
    const record = (op) => ['namespace P;', '', 'public record R(string Open = "(")', '{',
        `    public int A => 1 ${op} 2;`, '', '    public int C() => (3);', '}', ''];
    const old = { 'Old.cs': partial('Old', ['    private static readonly string A = B;']),
        'Old.B.cs': partial('Old', b) };
    const merge = ['    private static readonly int A = B + 1;'], mergeB = ['    private static readonly int B = 5;'];
    const note = (text) => ['namespace P;', '', 'public class U', '{', `    /* ${text} */`, '    public int A => 1;',
        '}', ''];
    const carried = (xy) => ['namespace P;', '', 'public record V(', '    /* a', `    b) */ ${xy});`, ''];
    const files = (xy, op) => ({ 'S.cs': params(xy), 'T.cs': commented(xy), 'V.cs': carried(xy), 'R.cs': record(op),
        ...old });
    r = movesSh(commit({ ...files('int X, int Y', '+'), 'Merge.cs': partial('Merge', merge),
        'Merge.B.cs': partial('Merge', mergeB), 'U.cs': note('old note') }),
    commit({ ...files('int Y, int X', '-'), 'Merge.cs': partial('Merge', [...merge, ...mergeB]),
        'U.cs': note('new') }));
    check('check-moves.sh: records changed: exit 1', r.status === 1, r.stdout + r.stderr);
    check('check-moves.sh: a record\'s parameters reordered after a comment holding ")": its header named',
        /DIFFERENT type header of P\.T:/.test(r.stdout), r.stdout);
    check('check-moves.sh: a record\'s parameters reordered after a two-line comment holding ")": its header named',
        /DIFFERENT type header of P\.V:/.test(r.stdout), r.stdout);
    check('check-moves.sh: two files made one, an initializer now before the static it names: named',
        /DIFFERENT P\.NamesMerge\.A now runs before B, which it names/.test(r.stdout), r.stdout);
    check('check-moves.sh: a /* */ comment line changed: its type not named', !/P\.U\b/.test(r.stdout), r.stdout);
    check('check-moves.sh: an initializer naming a static in another file in base already: not named',
        !/NamesOld/.test(r.stdout), r.stdout);
    check('check-moves.sh: a record\'s parameters reordered after a default string holding ")": its header named',
        /DIFFERENT type header of P\.S:/.test(r.stdout), r.stdout);
    check('check-moves.sh: a member changed in a record whose header holds "(": the member named',
        /DIFFERENT members of P\.R\b[\s\S]*public int A => 1 \+ 2;/.test(r.stdout), r.stdout);
});
