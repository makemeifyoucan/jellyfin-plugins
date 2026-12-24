// tools/scratch-git.js: after it, git and the scripts a test runs find only the test's own repositories, though the
// caller's environment names another (as git's does for a hook). And every test here that runs git, or a script that
// does, calls it. Needs git. Run: node tools/tests/scratch-git.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { check, run } = require('../checks').checks();

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-git-test-'));
process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));
const folder = (name) => { const dir = path.join(scratch, name); fs.mkdirSync(dir, { recursive: true }); return dir; };

run(async () => {
    // ---- a hook's environment, naming a made-up "real" repository ----

    const { onlyScratchGit } = require('../scratch-git');
    onlyScratchGit(scratch); // this test's own git, before it names that repository
    const git = (cwd, ...args) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, encoding: 'utf8' });
    const real = folder('real');
    fs.writeFileSync(path.join(real, 'file'), 'real\n');
    git(real, 'init', '-q');
    git(real, 'add', '.');
    git(real, 'commit', '-qm', 'real');
    const state = () => git(real, 'log', '--oneline', '--all').stdout + git(real, 'ls-files', '-s').stdout + git(real, 'status', '-s').stdout;
    const before = state();
    check('the made-up real repository: one commit, clean', before.split('\n').length === 3, before);

    const hook = {
        GIT_DIR: path.join(real, '.git'), GIT_WORK_TREE: real, GIT_COMMON_DIR: path.join(real, '.git'),
        GIT_INDEX_FILE: path.join(real, '.git', 'index'), GIT_OBJECT_DIRECTORY: path.join(real, '.git', 'objects'), GIT_PREFIX: 'x/',
        GIT_CONFIG_PARAMETERS: "'core.bare=true'", JELLYFIN_PLUGINS_BUILD_LOCK: path.join(real, '.git', 'build.lock'),
    };
    Object.assign(process.env, hook);
    const tests = folder('tests');
    onlyScratchGit(tests);
    check('every variable that names a repository, its parts or its lock: gone',
        Object.keys(hook).every((name) => !(name in process.env)), Object.keys(hook).filter((name) => name in process.env));
    const mine = folder('tests/mine');
    fs.writeFileSync(path.join(mine, 'other'), 'mine\n');
    const made = [git(mine, 'init', '-q'), git(mine, 'add', '-A'), git(mine, 'commit', '-qm', 'mine')];
    check('a test\'s own repository: its commit is there', made.every((r) => r.status === 0)
        && git(mine, 'log', '--format=%s').stdout === 'mine\n', made.map((r) => r.stderr));
    check('the real repository: as it was', state() === before, state());
    // Scratch folders are under the system's temporary folder, which could itself be in a repository
    git(scratch, 'init', '-q');
    check('a folder of a test\'s that is no repository: git finds none above it', git(folder('tests/plain'), 'rev-parse', '--git-dir').status !== 0);

    // ---- the tests that need it ----

    const RUNS_GIT = /'(?:git|build\.sh)'|build-lock\.sh|live-server\.sh|dev-check\.sh|npm-install\.sh|check-moves\.sh/;
    const files = fs.readdirSync(__dirname).filter((f) => f.endsWith('.test.js') && f !== path.basename(__filename));
    const code = (f) => fs.readFileSync(path.join(__dirname, f), 'utf8').replace(/^\s*\/\/.*$/gm, '');
    const need = files.filter((f) => RUNS_GIT.test(code(f)));
    const without = need.filter((f) => !/^onlyScratchGit\(scratch\);/m.test(code(f)));
    check('every tools test that runs git, or a script that does, calls onlyScratchGit(scratch)', need.length > 0 && !without.length, without);
});
