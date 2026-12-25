// build.sh's test runs, on a copy of build.sh in a made-up repository: a plugin with stand-in suites, and stand-ins
// for dotnet, tools/npm-install.sh, tools/check-organization.js, tools/check-served.js, tools/check-embedded.js and
// tools/package.py, each of which logs its call. A failing suite shows its FAIL lines (or, with none, the end of its output) and names its kept
// log; the suites after it still run; the build exits 1 before packaging. A one-plugin build skips the tools' own suites
// when they already passed with the same shared files (in a git repository). Several suites run at once. Run: node tools/tests/build.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawn, spawnSync } = require('child_process');
const { onlyScratchGit } = require('../scratch-git');
const { check, run } = require('../checks').checks();

const ROOT = path.join(__dirname, '..', '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'build-test-'));
process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));
onlyScratchGit(scratch);
// The copies may skip the tools' suites, whatever the caller's environment (not with FAKE_JELLYFIN or without a HOME).
delete process.env.FAKE_JELLYFIN;
process.env.HOME = scratch;

const write = (file, text, mode) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text, { mode: mode || 0o644 });
};

// Exits 0 after printing `lines`, as a suite whose async chain never settles would (Node exits 0 with nothing left to
// run, before the summary line).
const quiet = (name, lines) => `const log = require('fs').appendFileSync;
log(${JSON.stringify(path.join(scratch, 'calls.log'))}, 'suite ${name}\\n');
${lines.map((l) => `console.log(${JSON.stringify(l)});`).join('\n')}
`;

// A suite that prints `lines`, then "N passed, M failed", and exits non-zero when any line is a FAIL.
const suite = (name, lines, crash) => quiet(name, lines) + `${crash ? 'throw new Error("crashed");' : ''}
const failed = ${lines.filter((l) => l.startsWith('FAIL')).length};
console.log('${name}: ' + (${lines.length} - failed) + ' passed, ' + failed + ' failed');
process.exit(failed ? 1 : 0);
`;

let runs = 0;
// A fresh repository: build.sh as it is now, one plugin (Fake), and the given suites (path → source).
function repo(suites) {
    const dir = path.join(scratch, 'repo-' + runs++);
    write(path.join(dir, 'build.sh'), fs.readFileSync(path.join(ROOT, 'build.sh'), 'utf8'), 0o755);
    write(path.join(dir, 'tools', 'build-lock.sh'), fs.readFileSync(path.join(ROOT, 'tools', 'build-lock.sh'), 'utf8'));
    write(path.join(dir, 'Fake', 'build.yaml'), 'name: Fake\n');
    write(path.join(dir, 'tools', 'npm-install.sh'), '#!/bin/bash\n', 0o755);
    write(path.join(dir, 'tools', 'check-organization.js'),
        `require('fs').appendFileSync(${JSON.stringify(path.join(scratch, 'calls.log'))}, 'organization\\n');\n`);
    // The served check fails with FAKE_SERVED_FAIL set, as on a script with a string over lines.
    write(path.join(dir, 'tools', 'check-served.js'),
        `require('fs').appendFileSync(${JSON.stringify(path.join(scratch, 'calls.log'))}, 'served\\n');\n`
        + 'if (process.env.FAKE_SERVED_FAIL) {\n'
        + '    console.log("x.js:2: a template literal over lines");\n    process.exit(1);\n}\n');
    // The embedded check fails with FAKE_EMBEDDED_FAIL set, as on a DLL older than its script.
    write(path.join(dir, 'tools', 'check-embedded.js'),
        `require('fs').appendFileSync(${JSON.stringify(path.join(scratch, 'calls.log'))}, 'embedded\\n');\n`
        + 'if (process.env.FAKE_EMBEDDED_FAIL) {\n'
        + '    console.log("x.js: the DLL holds other bytes");\n    process.exit(1);\n}\n');
    write(path.join(dir, 'tools', 'package.py'),
        `open(${JSON.stringify(path.join(scratch, 'calls.log'))}, 'a').write('package\\n')\n`);
    write(path.join(dir, 'Fake', 'Jellyfin.Plugin.Fake', 'Fake.csproj'), '');
    for (const [rel, text] of Object.entries(suites)) write(path.join(dir, rel), text);
    return dir;
}
// The stand-in dotnet: build is logged (and fails with FAKE_BUILD_FAIL set); run runs the folder's suite.js, as a test
// program would.
const bin = path.join(scratch, 'bin');
write(path.join(bin, 'dotnet'), `#!/bin/bash
echo "dotnet $1 \${2:-}" >> "${path.join(scratch, 'calls.log')}"
[ "$1" = run ] && exec node suite.js
[ -z "\${FAKE_BUILD_FAIL:-}" ]
`, 0o755);
const logs = path.join(scratch, 'tmp');
fs.mkdirSync(logs);
const buildEnv = (env) => ({ ...process.env, PATH: bin + ':' + process.env.PATH, TMPDIR: logs, ...env });
function build(dir, env, args = ['--plugin', 'Fake']) {
    fs.rmSync(path.join(scratch, 'calls.log'), { force: true });
    const r = spawnSync('bash', ['build.sh', ...args], { cwd: dir, encoding: 'utf8',
        env: buildEnv(env), input: 'typed at the terminal' });
    const calls = fs.existsSync(path.join(scratch, 'calls.log'))
        ? fs.readFileSync(path.join(scratch, 'calls.log'), 'utf8').trim().split('\n') : [];
    return { status: r.status, out: r.stdout, err: r.stderr, calls, logs: fs.readdirSync(logs) };
}
const keptLog = (out, name) => (out.match(new RegExp(`its stdout: (\\S*${name}\\S*)`)) || [])[1];

// ---- every suite passes ----

let r = build(repo({
    'tools/tests/a.test.js': suite('tools-a', ['ok line']),
    'Fake/tests/Tests/Tests.csproj': '', 'Fake/tests/Tests/suite.js': suite('cs', ['cs ok']),
    'Fake/tests/js/b.test.js': suite('js-b', []),
}));
check('all pass: exit 0, each suite shows only its last line, packaged', r.status === 0 &&
    r.out.includes('tools-a: 1 passed, 0 failed') && !r.out.includes('ok line') && r.out.includes('cs: 1 passed') &&
    r.out.includes('js-b: 0 passed') && r.calls[r.calls.length - 1] === 'package', r);
check('all pass: no log is left behind', r.logs.length === 0, r.logs);
check('all pass: the organization and served checks run, in that order, before anything is built',
    r.calls.indexOf('organization') >= 0 && r.calls.indexOf('served') === r.calls.indexOf('organization') + 1 &&
    r.calls.indexOf('served') < r.calls.findIndex((c) => c.startsWith('dotnet')), r.calls);
check('all pass: the embedded check runs once the plugin is built, before its suites',
    r.calls.indexOf('embedded') === r.calls.findIndex((c) => c.startsWith('dotnet build')) + 1 &&
    r.calls.indexOf('embedded') < r.calls.findIndex((c) => c.startsWith('dotnet run')), r.calls);

// ---- plugin suites: a failure is shown, the rest still run, nothing is packaged ----

r = build(repo({
    'Fake/tests/Tests/Tests.csproj': '',
    'Fake/tests/Tests/suite.js': suite('cs', ['noise 1', 'FAIL cs check one', 'noise 2', 'FAIL cs check two']),
    'Fake/tests/js/a.test.js': suite('js-a', ['FAIL js-a check']),
    'Fake/tests/js/b.test.js': suite('js-b', ['fine']),
}));
check('a failing suite: its FAIL lines and its last line, not its other output', r.out.includes('FAIL cs check one') &&
    r.out.includes('FAIL cs check two') && r.out.includes('cs: 2 passed, 2 failed') && !r.out.includes('noise'), r);
check('the suites after a failing one still run', r.calls.includes('suite js-a') && r.calls.includes('suite js-b') &&
    r.out.includes('js-b: 1 passed, 0 failed'), r);
check('failures: exit 1, nothing packaged, each failing suite named at the end', r.status === 1 &&
    !r.calls.includes('package') && /Fake\/tests\/Tests\n/.test(r.err) && r.err.includes('Fake/tests/js/a.test.js') &&
    !r.err.includes('b.test.js'), r);
const kept = keptLog(r.out, 'Fake_tests_Tests');
check('a failing suite\'s whole stdout is kept in the log it names', kept && fs.existsSync(kept) &&
    fs.readFileSync(kept, 'utf8').includes('noise 1'), { kept, out: r.out });
check('only the failing suites\' logs are kept', kept && JSON.stringify(fs.readdirSync(path.dirname(kept)).sort()) ===
    JSON.stringify(['Fake_tests_Tests.log', 'Fake_tests_js_a.test.js.log']), kept && fs.readdirSync(path.dirname(kept)));

// ---- a long list of FAIL lines is cut at 40; FAIL lines and then a crash: no summary line ----

r = build(repo({
    'Fake/tests/js/a.test.js': suite('many', Array.from({ length: 50 }, (_, i) => `FAIL check ${i + 1}`)),
    'Fake/tests/js/b.test.js': suite('early', ['FAIL before the crash', 'loading page 3'], true),
}));
check('50 FAIL lines: the first 40, and how many more are in the log', r.out.includes('FAIL check 40\n') &&
    !r.out.includes('FAIL check 41') && r.out.includes('and 10 more FAIL lines in its log') &&
    r.out.includes('many: 0 passed, 50 failed'), r.out);
check('FAIL lines and then a crash: says it stopped early, not its last line as the summary',
    r.out.includes('FAIL before the crash') && r.out.includes('it stopped early') && !r.out.includes('loading page 3'),
    r.out);

// ---- a crash prints no FAIL line: the end of its output is shown ----

r = build(repo({
    'Fake/tests/js/a.test.js': suite('crash', ['before the crash'], true),
}));
check('a suite that fails with no FAIL line: the end of its output, exit 1', r.status === 1 &&
    r.out.includes('before the crash') && /exit 1; its stdout: /.test(r.out) && r.err.includes('crashed'), r);

// ---- a suite that exits 0 must still end with "N passed, 0 failed" ----

r = build(repo({
    'Fake/tests/js/a.test.js': quiet('stopped', ['loading page 1']),
    'Fake/tests/js/b.test.js': quiet('miscounted', ['2 passed, 1 failed']),
    'Fake/tests/js/c.test.js': quiet('bare', ['3 passed, 0 failed · 41 KB']),
    'Fake/tests/js/d.test.js': quiet('glued', ['3 passed, 0 failedness']),
    'Fake/tests/js/e.test.js': quiet('skips', ['4 passed, 0 failed, 1 skipped']),
    'Fake/tests/js/f.test.js': quiet('underscored', ['3 passed, 0 failed_x']),
    'Fake/tests/js/g.test.js': quiet('blank after', ['5 passed, 0 failed', '', '  ']),
    'Fake/tests/js/h.test.js': quiet('binary', ['a byte \u0000 in its output', '6 passed, 0 failed']),
}));
check('exit 0 with no summary line: fails, says it stopped early, nothing packaged', r.status === 1 &&
    r.out.includes('loading page 1') && /exit 0, with no "N passed, 0 failed" line/.test(r.out) &&
    r.err.includes('Fake/tests/js/a.test.js') && !r.calls.includes('package'), r);
check('exit 0 with failures in its summary line: fails', r.err.includes('Fake/tests/js/b.test.js'), r);
check('a summary line with no name before it, and more after it, passes',
    r.out.includes('3 passed, 0 failed · 41 KB') && !r.err.includes('c.test.js') &&
    r.out.includes('4 passed, 0 failed, 1 skipped') && !r.err.includes('e.test.js'), r);
check('a summary line with more glued to it fails', r.err.includes('Fake/tests/js/d.test.js') &&
    r.err.includes('Fake/tests/js/f.test.js'), r);
check('blank lines after the summary: it still passes, showing the summary', r.out.includes('5 passed, 0 failed') &&
    !r.err.includes('g.test.js'), r);
check('a NUL byte before the summary: it still passes (grep would take the log for binary)',
    r.out.includes('6 passed, 0 failed') && !r.err.includes('h.test.js'), r);

r = build(repo({ 'Fake/tests/js/a.test.js': quiet('sized', ['FAIL one check', '1 passed, 1 failed · 41 KB']) +
    'process.exit(1);\n' }));
check('a failing suite whose summary has more after it: that summary, not "stopped early"', r.status === 1 &&
    r.out.includes('1 passed, 1 failed · 41 KB') && !r.out.includes('stopped early'), r.out);

// ---- the tools' suites: all run, and a failure stops the build before it builds anything ----

r = build(repo({
    'tools/tests/a.test.js': suite('tools-a', ['FAIL tools check']),
    'tools/tests/b.test.js': suite('tools-b', []),
    'Fake/tests/js/c.test.js': suite('js-c', []),
}));
check('a failing tools suite: shown, the next tools suite runs, then the build stops before building', r.status === 1 &&
    r.out.includes('FAIL tools check') && r.calls.includes('suite tools-b') &&
    !r.calls.some((c) => c.startsWith('dotnet')) && !r.calls.includes('suite js-c') && !r.calls.includes('package'), r);
check('a failing tools suite: the organization and served checks don\'t run either',
    !r.calls.includes('organization') && !r.calls.includes('served'), r.calls);

// ---- a one-plugin build skips the tools' suites that passed with the same shared files ----

const ran = (result) => result.calls.includes('suite tools-a');
const shared = {
    '.gitignore': fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8'), 'tools/some-tool.js': '// a tool\n', 'README.md': 'About\n',
    // it fails with FAKE_TOOLS_FAIL set, as a test that fails now and then
    'tools/tests/a.test.js': `if (process.env.FAKE_TOOLS_FAIL) process.exit(1);\n` + suite('tools-a', ['fine']),
    'Fake/tests/js/b.test.js': suite('js-b', ['fine']),
};
let dir = repo(shared);
check('outside git: the tools\' suites run every time', ran(build(dir)) && ran(build(dir)));
dir = repo(shared);
spawnSync('git', ['init', '-q'], { cwd: dir });
check('a first one-plugin build: the tools\' suites run', ran(build(dir)));
r = build(dir);
check('the next: skipped, and it says so; the rest of the build is the same', r.status === 0 && !ran(r) &&
    /tools\/tests: skipped/.test(r.out) && r.calls.includes('organization') && r.calls.includes('suite js-b') &&
    r.calls[r.calls.length - 1] === 'package', r);
write(path.join(dir, 'Fake', 'Jellyfin.Plugin.Fake', 'Plugin.cs'), '// changed\n');
check('a plugin\'s file changed: still skipped', !ran(build(dir)));
check('a build of every plugin: they run, whatever passed before', ran(build(dir, {}, [])));
for (const [what, change] of [
    ['a tool changed', () => write(path.join(dir, 'tools', 'some-tool.js'), '// changed\n')],
    ['a new shared file', () => write(path.join(dir, 'tools', 'new-tool.js'), '')],
    ['a shared file at the root changed', () => write(path.join(dir, 'README.md'), 'More\n')],
    ['a shared file gone', () => fs.rmSync(path.join(dir, 'tools', 'new-tool.js'))],
    ['another Node.js', () => write(path.join(bin, 'node'),
        `#!/bin/bash\n[ "$1" = --version ] && echo v0.0.0 && exit\nexec "${process.execPath}" "$@"\n`, 0o755)],
]) {
    change();
    check(`${what}: they run, once`, ran(build(dir)) && !ran(build(dir)));
}
fs.rmSync(path.join(bin, 'node'));
// Behind a script that runs it, which stays as it was
const version = path.join(scratch, 'python-version');
write(version, 'Python 3.98');
write(path.join(bin, 'python3'), `#!/bin/bash\n[ "$1" = --version ] && cat "${version}" && exit\nPATH="\${PATH#*:}" exec python3 "$@"\n`, 0o755);
build(dir);
write(version, 'Python 3.99');
check('another Python in the same place: they run, once', ran(build(dir)) && !ran(build(dir)));
fs.rmSync(path.join(bin, 'python3'));
check('they fail with the same files, in a build of every plugin: they run again', build(dir, { FAKE_TOOLS_FAIL: '1' }, []).status === 1
    && ran(build(dir)) && !ran(build(dir)));
write(path.join(dir, 'README.md'), 'Changed\n');
check('they fail after a change: never taken as passed', build(dir, { FAKE_TOOLS_FAIL: '1' }).status === 1 && ran(build(dir)));
write(path.join(dir, 'README.md'), 'More\n');
check('a change undone: skipped, as they passed with it', !ran(build(dir)));
const git = (...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd: dir });
git('add', '.');
git('commit', '-qm', 'all');
const worktree = path.join(dir, 'worktrees', 'one');
git('worktree', 'add', '-q', worktree);
fs.symlinkSync(bin, path.join(worktree, 'node_modules'));
check('another worktree with the same files, its node_modules a link: skipped', !ran(build(worktree)));
check('a worktree inside the checkout: no change to it', !ran(build(dir)));
write(path.join(dir, 'node_modules', '.package-lock.json'), '{}');
check('other npm packages installed: they run, once', ran(build(dir)) && !ran(build(dir)));
const android = path.join(scratch, 'android');
write(path.join(android, 'app', 'src', 'main', 'assets', 'native', 'nativeshell.js'), '// the app\n');
check('FAKE_JELLYFIN (the tests load the fake it names): they run every time, and it isn\'t taken as passed',
    ran(build(dir, { FAKE_JELLYFIN: 'x.js' })) && ran(build(dir, { FAKE_JELLYFIN: 'x.js' })));
const withApp = { JELLYFIN_ANDROID: android };
check('jellyfin-android\'s nativeshell.js there: they run, once', ran(build(dir, withApp)) && !ran(build(dir, withApp)));
const noHome = { HOME: undefined, NUGET_PACKAGES: undefined };
check('no HOME (the package cache is looked for there): they run every time', ran(build(dir, noHome)) && ran(build(dir, noHome)));
write(path.join(dir, 'README.md'), 'Changed again\n');
write(path.join(dir, 'tools', 'tests', 'b.test.js'), `require('fs').writeFileSync('README.md', 'Edited meanwhile\\n');\n` + suite('tools-b', []));
build(dir);
write(path.join(dir, 'README.md'), 'Changed again\n');
check('a shared file edited while they ran: not taken as passed, before the edit or after', ran(build(dir)));
fs.rmSync(path.join(dir, 'tools', 'tests', 'b.test.js'));
// A folder where the records go that can't be made or written (a file there, as root can write anywhere).
const records = path.join(dir, '.git', 'tools-tests-passed');
fs.rmSync(records, { recursive: true, force: true });
write(records, '');
r = build(dir);
check('nowhere to keep the record: they run every time, and the build goes on', r.status === 0 && ran(r) && ran(build(dir)) && !r.err, r);
fs.rmSync(records);
fs.writeFileSync(path.join(dir, '.git', 'index'), 'broken');
check('git can\'t list the files: they run every time', ran(build(dir)) && ran(build(dir)));

// ---- a script that isn't the same code served stripped stops the build before it builds anything ----

r = build(repo({ 'Fake/tests/js/a.test.js': suite('js-a', []) }), { FAKE_SERVED_FAIL: '1' });
check('a failing served check: its finding shown, and the build stops before building, testing or packaging',
    r.status !== 0 && r.out.includes('== served: Fake') && r.out.includes('x.js:2: a template literal over lines') &&
    !r.calls.some((c) => c.startsWith('dotnet')) && !r.calls.includes('suite js-a') && !r.calls.includes('package'), r);

// ---- a DLL that holds a script with its comments stops the build before its suites ----

r = build(repo({ 'Fake/tests/js/a.test.js': suite('js-a', []) }), { FAKE_EMBEDDED_FAIL: '1' });
check('a failing embedded check: its finding shown, and the build stops before testing or packaging',
    r.status !== 0 && r.out.includes('== embedded: Fake') && r.out.includes('x.js: the DLL holds other bytes') &&
    !r.calls.includes('suite js-a') && !r.calls.includes('package'), r);

// ---- a build that fails (set -e stops it) leaves no log behind ----

const before = fs.readdirSync(logs).length;
r = build(repo({ 'Fake/tests/js/a.test.js': suite('js-a', []) }), { FAKE_BUILD_FAIL: '1' });
check('a failing dotnet build: stops before the suites and packaging, no log left', r.status !== 0 &&
    !r.calls.includes('suite js-a') && !r.calls.includes('package') && fs.readdirSync(logs).length === before, r);

// ---- suites run at once, up to --jobs of them, and show their results in their own order ----

// A suite that runs `body` (with note(text): a line of calls.log), then passes.
const timed = (name, body) => `const fs = require('fs');
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const note = (text) => fs.appendFileSync(${JSON.stringify(path.join(scratch, 'calls.log'))}, text + '\\n');
${body}
console.log('${name}: 1 passed, 0 failed');
`;
// The first waits for the second to start, at most 10 s: only a build that runs both at once shows it.
const meet = path.join(scratch, 'second-started');
r = build(repo({
    'Fake/tests/js/a.test.js': timed('first', `
        for (let i = 0; i < 100 && !fs.existsSync(${JSON.stringify(meet)}); i++) sleep(100);
        console.error('first\\'s stderr');
        if (!fs.existsSync(${JSON.stringify(meet)})) { console.log('FAIL alone'); process.exit(1); }
        sleep(300);`),
    'Fake/tests/js/b.test.js': timed('second', `fs.writeFileSync(${JSON.stringify(meet)}, ''); console.error('second\\'s stderr');`),
}), {}, ['--plugin', 'Fake', '--jobs', '2']);
check('two at once: both run together, and the first\'s result and stderr come first though it ends last', r.status === 0 &&
    /first: 1 passed[^]*b\.test\.js\nsecond: 1 passed/.test(r.out) && /first's stderr\nsecond's stderr/.test(r.err), r);
const counted = Object.fromEntries(['a', 'b', 'c', 'd', 'e'].map((n) =>
    [`Fake/tests/js/${n}.test.js`, timed(n, "note('jobs ' + process.env.BUILD_JOBS); note('+'); sleep(150); note('-');")]));
const most = (calls) => { let now = 0, top = 0; for (const c of calls) { now += c === '+' ? 1 : c === '-' ? -1 : 0; top = Math.max(top, now); } return top; };
for (const jobs of [1, 3]) {
    r = build(repo(counted), {}, ['--plugin', 'Fake', '--jobs', String(jobs)]);
    check(`--jobs ${jobs}: five suites, never more than ${jobs} at once`, r.status === 0 && most(r.calls) <= jobs
        && r.calls.filter((c) => c === '-').length === 5, r.calls);
    check(`--jobs ${jobs}: each suite is told, for the tests it runs at once itself`, r.calls.filter((c) => c === `jobs ${jobs}`).length === 5, r.calls);
}
for (const jobs of ['0', 'two', '']) {
    r = build(repo({}), {}, ['--jobs', jobs]);
    check(`--jobs "${jobs}": refused before anything runs, exit 2`, r.status === 2 && !r.calls.includes('organization'), r);
}

r = build(repo({ 'Fake/tests/js/a.test.js': timed('reads', "note('read ' + fs.readFileSync(0, 'utf8').length);") }));
check('a suite has nothing to read: one in the background that reads the terminal, or sets it (ffmpeg), would be stopped',
    r.calls.includes('read 0'), r.calls);
r = build(repo({ 'Fake/tests/js/a.test.js': timed('once', "note('ran');") }), {}, ['--plugin', 'Fake', '--plugin', 'Fake/']);
check('a plugin named twice: built and tested once', r.status === 0 && r.calls.filter((c) => c === 'ran').length === 1 &&
    r.calls.filter((c) => c.startsWith('dotnet build')).length === 1, r);

// ---- a build that is stopped ends the suites it runs ----

const alive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (is) => { for (let i = 0; i < 200 && !is(); i++) await new Promise((done) => setTimeout(done, 50)); return is(); };
// A build in the background, its logs in the folder given: what it printed so far, and whether it has ended.
function start(suites, jobs, own = logs) {
    const run = spawn('bash', ['build.sh', '--plugin', 'Fake', '--jobs', jobs],
        { cwd: repo(suites), stdio: ['ignore', 'pipe', 'pipe'], env: buildEnv({ TMPDIR: own }) });
    const now = { out: '', run, ended: () => run.exitCode !== null || run.signalCode !== null };
    for (const from of [run.stdout, run.stderr]) from.on('data', (text) => { now.out += text; });
    return now;
}
run(async () => {
    const go = path.join(scratch, 'go-on');
    const b = start({
        'Fake/tests/js/a.test.js': suite('quick', ['fine']),
        'Fake/tests/js/b.test.js': timed('slow', `for (let i = 0; i < 100 && !fs.existsSync(${JSON.stringify(go)}); i++) sleep(100);`),
        'Fake/tests/js/c.test.js': suite('last', []),
    }, '1');
    check('while a suite runs: the results before it are shown, and its name', await until(() => /quick: 1 passed[^]*b\.test\.js\n$/.test(b.out)), b.out);
    fs.writeFileSync(go, '');
    check('then its own, and the rest', await until(b.ended) && b.run.exitCode === 0 &&
        /b\.test\.js\nslow: 1 passed[^]*c\.test\.js\nlast: 0 passed/.test(b.out), b.out);

    // All at once, each with a folder of its own for the logs: every one waits seconds for a build to end.
    await Promise.all([
        ['SIGINT', (build) => build.kill('SIGINT')], ['SIGHUP', (build) => build.kill('SIGHUP')],
        ['SIGTERM', (build) => build.kill('SIGTERM')],
        ['SIGTERM twice', (build) => { build.kill('SIGTERM'); setTimeout(() => build.kill('SIGTERM'), 300); }],
        ['SIGKILL', (build) => build.kill('SIGKILL')],
        ['Ctrl+C with its output in a pipe, whose reader ends too', (build) => { build.stdout.destroy(); build.stderr.destroy(); build.kill('SIGINT'); }],
    ].map(async ([what, stop]) => {
        const own = path.join(scratch, what);
        fs.mkdirSync(own);
        const files = ['a', 'b'].map((n) => path.join(scratch, `${what}-${n}`));
        // After a SIGTERM the second goes on, as a .NET program with a web host does (which the build waits 2 s for).
        const goesOn = !['SIGINT', 'SIGHUP'].includes(what);
        const suites = files.map((file, i) => [`Fake/tests/js/${i}.test.js`, timed('hangs', `
            if (${i && goesOn}) process.on('SIGTERM', () => {});
            fs.writeFileSync(${JSON.stringify(file)}, String(process.pid));
            ${i ? 'setTimeout(() => {}, 30000);' : 'sleep(30000);'}`)]);
        const pids = () => files.filter((f) => fs.existsSync(f)).map((f) => Number(fs.readFileSync(f, 'utf8'))).filter(Boolean);
        const b = start({ ...Object.fromEntries(suites), 'Fake/tests/js/2.test.js': suite('fails', ['FAIL a check']) }, '3', own);
        const kept = () => fs.readdirSync(own).map((d) => path.join(own, d));
        const failed = () => kept().some((d) => { try { return fs.readFileSync(path.join(d, 'Fake_tests_js_2.test.js.log.status'), 'utf8'); } catch { return false; } });
        const started = await until(() => pids().length === 2 && failed());
        stop(b.run);
        const ended = await until(b.ended);
        await until(() => !pids().some(alive)); // killed, but still to be reaped
        const left = pids().filter(alive);
        check(`${what}: once the build has ended, so have its suites`, started && ended && !left.length, { started, ended, left });
        const log = kept().length === 1 && path.join(kept()[0], 'Fake_tests_js_2.test.js.log');
        check(`${what}: what a suite behind them printed is kept`, log && fs.readFileSync(log, 'utf8').includes('FAIL a check'), kept());
        if (!what.includes('pipe') && what !== 'SIGKILL') {
            check(`${what}: names the suites whose results it hadn't shown, and that folder`, b.out.includes(`in ${kept()[0]}:\n`) &&
                /:\n {2}Fake\/tests\/js\/0\.test\.js\n {2}Fake\/tests\/js\/1\.test\.js\n {2}Fake\/tests\/js\/2\.test\.js\n$/.test(b.out), b.out);
        }
        for (const pid of left) process.kill(pid, 'SIGKILL');
    }));
});
