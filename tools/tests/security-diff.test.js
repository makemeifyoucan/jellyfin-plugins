// tools/security-diff.sh: what it has /security-review read ("git diff origin/HEAD...", in the copy it makes) is the
// plugin's C# since a commit and nothing else, and the checkout stays as it was. Needs git and bash.
// Run: node tools/tests/security-diff.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { onlyScratchGit } = require('../scratch-git');
const { check, run } = require('../checks').checks();

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'security-diff-test-'));
process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));
onlyScratchGit(scratch);

run(async () => {
    const repo = path.join(scratch, 'repo');
    const write = (file, text) => {
        fs.mkdirSync(path.dirname(path.join(repo, file)), { recursive: true });
        fs.writeFileSync(path.join(repo, file), text);
    };
    Object.assign(process.env, { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' });
    const copy = path.join(scratch, 'security-review-A');
    const gitIn = (cwd) => (...args) => spawnSync('git', args, { cwd, encoding: 'utf8' }).stdout.trim();
    const git = gitIn(repo), there = gitIn(copy);
    const tool = (...args) => spawnSync('bash', ['tools/security-diff.sh', ...args], { cwd: repo, encoding: 'utf8' });
    const read = () => there('diff', '--name-status', 'origin/HEAD...').split('\n').sort().join(' ').replace(/\t/g, ':');
    const A = 'A/Jellyfin.Plugin.A/';

    fs.mkdirSync(repo);
    git('init', '-q', '-b', 'main');
    write('tools/security-diff.sh', fs.readFileSync(path.join(__dirname, '..', 'security-diff.sh'), 'utf8'));
    write(A + 'Plugin.cs', 'one\n');
    write(A + 'Api/Old.cs', 'old\n');
    write(A + 'Web/a.js', 'one\n');
    write('B/Jellyfin.Plugin.B/Plugin.cs', 'one\n');
    git('add', '-A');
    git('commit', '-qm', 'released');
    git('tag', 'a-1');
    write(A + 'Plugin.cs', 'two\n');
    write(A + 'Api/New.cs', 'new\n');
    fs.rmSync(path.join(repo, A, 'Api/Old.cs'));
    write(A + 'Web/a.js', 'two\n');
    write('A/tests/T.cs', 'test\n');
    write('B/Jellyfin.Plugin.B/Plugin.cs', 'two\n');
    git('add', '-A');
    git('commit', '-qm', 'merged since');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD'); // all of it is on main, as most of a release is
    git('checkout', '-q', '-b', 'release');
    const head = git('rev-parse', 'HEAD');
    const state = () => git('for-each-ref') + git('symbolic-ref', 'HEAD') + git('rev-parse', 'HEAD') + git('status', '--porcelain');
    const before = state();

    const all = tool('A', 'a-1');
    check('the plugin\'s C# since the tag, added and deleted files too; no script, test or other plugin', all.status === 0
        && read() === `A:${A}Api/New.cs D:${A}Api/Old.cs M:${A}Plugin.cs`, [all.stderr, read()]);
    check('the copy has HEAD\'s files', there('rev-parse', 'HEAD^{tree}') === git('rev-parse', 'HEAD^{tree}') && there('status', '--porcelain') === '');
    check('the line for the manifest commit names this HEAD', all.stdout.includes(`Security-Reviewed: A ${head}\n`), all.stdout);
    check('a part: a folder', tool('A', 'a-1', 'Api').status === 0 && read() === `A:${A}Api/New.cs D:${A}Api/Old.cs`, read());
    check('a part: a file', tool('A', 'a-1', 'Plugin.cs').status === 0 && read() === `M:${A}Plugin.cs`, read());
    check('a commit in the tag\'s place', tool('A', git('rev-parse', 'a-1'), 'Api').status === 0 && read() === `A:${A}Api/New.cs D:${A}Api/Old.cs`, read());
    check('none: all of it', tool('A', 'none').status === 0 && read() === `A:${A}Api/New.cs A:${A}Plugin.cs`, read());
    const wrong = tool('A', 'a-1', 'Plugin.cs', 'api');
    check('a path with no C#: refused, not "nothing changed"', wrong.status === 2 && /api/.test(wrong.stderr), [wrong.status, wrong.stderr]);
    check('a folder that is no plugin: refused', tool('C', 'a-1').status === 2);
    const never = tool('A', 'last');
    check('last, with no review yet: refused, and it says what to give', never.status === 2 && /tag/.test(never.stderr), never.stderr);
    check('the checkout, its branch and its refs: as they were', state() === before, state());

    git('commit', '-q', '--allow-empty', '-m', `manifest\n\nSecurity-Reviewed: B ${head}\nSecurity-Reviewed: A ${git('rev-parse', 'a-1')}`);
    git('commit', '-q', '--allow-empty', '-m', 'later');
    check('last: the commit that line names', tool('A', 'last', 'Plugin.cs').status === 0 && read() === `M:${A}Plugin.cs`, read());
    const same = tool('B', 'last');
    check('no C# changed since: exit code 3', same.status === 3, [same.status, same.stderr]);
    write(A + 'Api/Forgotten.cs', 'new\n');
    const dirty = tool('A', 'a-1');
    check('C# not committed, a new file too: refused', dirty.status === 2 && /commit/.test(dirty.stderr), [dirty.status, dirty.stderr]);
    fs.rmSync(path.join(repo, A, 'Api/Forgotten.cs'));

    const cut = path.join(scratch, 'cut');
    git('clone', '-q', '--depth', '1', 'file://' + repo, cut);
    const short = spawnSync('bash', ['tools/security-diff.sh', 'A', 'last'], { cwd: cut, encoding: 'utf8' });
    check('last, in a history cut short: refused', short.status === 2 && /unshallow/.test(short.stderr), [short.status, short.stderr]);
    check('a tag from before the cut, fetched: read all the same', spawnSync('bash', ['tools/security-diff.sh', 'A', 'a-1'], { cwd: cut }).status === 0
        && read() === `A:${A}Api/New.cs D:${A}Api/Old.cs M:${A}Plugin.cs`, read());
});
