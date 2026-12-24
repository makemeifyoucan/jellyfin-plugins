// tools/npm-current.js and tools/npm-install.sh, which build.sh runs before every other test, on small made-up
// repositories: a lock file of a few packages, their package.json files, and an npm that only notes how it was called.
// Needs nothing installed. Run: node tools/tests/npm.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { onlyScratchGit } = require('../scratch-git');

const tools = path.join(__dirname, '..');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-test-'));
process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));
onlyScratchGit(scratch);

let pass = 0, fail = 0;
function check(name, ok, detail) {
    if (ok) { pass++; } else { fail++; console.log('FAIL', name, detail); }
}

// An npm that only writes its arguments to npm.log in the repository it ran in.
const bin = path.join(scratch, 'bin');
fs.mkdirSync(bin);
fs.writeFileSync(path.join(bin, 'npm'), '#!/bin/sh\necho "$@" >> npm.log\n', { mode: 0o755 });

const LOCK = {
    lockfileVersion: 3,
    packages: {
        '': { devDependencies: { a: '^1.0.0' } },
        'node_modules/a': { version: '1.0.0', dev: true },
        'node_modules/a/node_modules/b': { version: '2.0.0', dev: true },
        'node_modules/c': { version: '3.0.0', dev: true, optional: true },
        'node_modules/d': { resolved: '../d', link: true }
    }
};

const STALE = { installed: { a: '0.9.0', 'a/node_modules/b': '2.0.0' } };
const CI = 'ci --no-audit --no-fund';
const TOOLS = ['npm-current.js', 'npm-install.sh'].map(name => [name, fs.readFileSync(path.join(tools, name))]);

const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const git = (cwd, ...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });

let n = 0;
// A repository with the two tools, a lock file and, unless told otherwise, node_modules as the lock file names it.
function repo({ lock = JSON.stringify(LOCK), installed = { a: '1.0.0', 'a/node_modules/b': '2.0.0' } } = {}) {
    const dir = path.join(scratch, 'repo ' + ++n);
    for (const [name, text] of TOOLS) {
        write(path.join(dir, 'tools', name), text);
        fs.chmodSync(path.join(dir, 'tools', name), 0o755);
    }
    if (lock !== null) write(path.join(dir, 'package-lock.json'), lock);
    if (installed) {
        fs.mkdirSync(path.join(dir, 'node_modules'));
        for (const [name, version] of Object.entries(installed)) {
            write(path.join(dir, 'node_modules', name, 'package.json'), JSON.stringify({ name, version }));
        }
    }
    git(dir, 'init', '-q');
    git(dir, 'commit', '-q', '--allow-empty', '-m', 'start');
    return dir;
}
const current = dir => spawnSync('node', [path.join(dir, 'tools', 'npm-current.js')], { encoding: 'utf8' });
function install(dir, ...args) {
    const run = spawnSync(path.join(dir, 'tools', 'npm-install.sh'), args,
        { encoding: 'utf8', env: { ...process.env, PATH: bin + path.delimiter + process.env.PATH } });
    const log = path.join(dir, 'npm.log');
    return { ...run, npm: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim() : '' };
}

// npm-current.js
{
    const r = current(repo());
    check('current: exit 0', r.status === 0, r.stderr);
}
{
    const r = current(repo({ installed: { a: '1.0.0', 'a/node_modules/b': '1.9.0' } }));
    check('a package installed for another, at another version: exit 1, named',
        r.status === 1 && /node_modules\/a\/node_modules\/b: 1\.9\.0, 2\.0\.0 locked/.test(r.stderr), r.stderr);
}
{
    const r = current(repo({ installed: { a: '1.0.0' } }));
    check('a package missing: exit 1, named', r.status === 1 && /node_modules\/a\/node_modules\/b: missing/.test(r.stderr), r.stderr);
}
{
    const r = current(repo({ installed: { a: '1.0.0', 'a/node_modules/b': '2.0.0', c: '2.9.0' } }));
    check('an optional package left out passes, but at another version: exit 1', r.status === 1 && /node_modules\/c: 2\.9\.0/.test(r.stderr), r.stderr);
}
{
    const r = current(repo({ installed: false }));
    check('no node_modules: exit 1, said in one line', r.status === 1 && r.stderr.trim() === 'node_modules is missing', r.stderr);
}
for (const [name, lock] of [['no lock file', null], ['a lock file that is not JSON', '{'], ['a lock file without "packages"', '{"lockfileVersion":1}']]) {
    const r = current(repo({ lock }));
    check(name + ': exit 2, with the reason', r.status === 2 && /couldn't compare/.test(r.stderr), r.stderr);
}

// npm-install.sh
{
    const r = install(repo());
    check('current: no npm ci', r.status === 0 && r.npm === '', r.stderr + r.npm);
}
{
    const r = install(repo(STALE));
    check('not current: npm ci', r.status === 0 && r.npm === CI, r.stderr + r.npm);
}
{
    const r = install(repo({ lock: '{' }));
    check("couldn't tell: stops, no npm ci", r.status !== 0 && r.npm === '', r.stderr + r.npm);
}
{
    // node missing (127), or the check crashing in a way it doesn't report itself.
    const dir = repo(STALE);
    fs.writeFileSync(path.join(dir, 'tools', 'npm-current.js'), 'process.exit(3);\n');
    const r = install(dir);
    check('the check ending in an unknown way: stops, says so, no npm ci',
        r.status !== 0 && r.npm === '' && /tools\/npm-current\.js ended with 3/.test(r.stderr), r.stderr + r.npm);
}
{
    const main = repo(STALE);
    const worktree = repo({ installed: false });
    fs.symlinkSync(path.join(main, 'node_modules'), path.join(worktree, 'node_modules'));
    const r = install(worktree);
    check('a linked node_modules, not current: stops, names where to install, no npm ci',
        r.status !== 0 && r.npm === '' && r.stderr.includes(fs.realpathSync(path.join(main, 'node_modules'))), r.stderr + r.npm);
}
{
    const main = repo(STALE);
    const worktree = path.join(scratch, 'agent worktree');
    git(main, 'worktree', 'add', '-q', '--detach', worktree);
    fs.symlinkSync(path.join(main, 'node_modules'), path.join(worktree, 'node_modules'));
    let r = install(main);
    check('the main checkout, not current, while a worktree links to it: stops, names the worktree, no npm ci',
        r.status !== 0 && r.npm === '' && r.stderr.includes(worktree), r.stderr + r.npm);
    fs.unlinkSync(path.join(worktree, 'node_modules'));
    r = install(main);
    check('the same once no worktree links to it: npm ci', r.status === 0 && r.npm === CI, r.stderr + r.npm);
}
{
    const r = install(repo(STALE), '/refs');
    check('offline (--refdir), not current: a warning, no npm ci', r.status === 0 && r.npm === '' && /warning: offline/.test(r.stderr), r.stderr + r.npm);
}
{
    const r = install(repo({ installed: false }), '/refs');
    check('offline (--refdir) with no node_modules: npm ci all the same', r.status === 0 && r.npm === CI, r.stderr + r.npm);
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
