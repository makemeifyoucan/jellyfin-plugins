// tools/security-diff.sh: what it has /security-review read ("git diff origin/HEAD...") is the plugin's C# since the tag
// and nothing else, no file changes, and --done puts the branch and origin/HEAD back. Needs git and bash.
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
    const git = (...args) => spawnSync('git', args, { cwd: repo, encoding: 'utf8' }).stdout.trim();
    const tool = (...args) => spawnSync('bash', ['tools/security-diff.sh', ...args], { cwd: repo, encoding: 'utf8' });
    const read = () => git('diff', '--name-status', 'origin/HEAD...').split('\n').sort().join(' ').replace(/\t/g, ':');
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
    const back = () => git('symbolic-ref', '--short', 'HEAD') === 'release' && git('rev-parse', 'HEAD') === head
        && git('symbolic-ref', 'refs/remotes/origin/HEAD') === 'refs/remotes/origin/main';

    const all = tool('A', 'a-1');
    check('the plugin\'s C# since the tag, added and deleted files too; no script, test or other plugin', all.status === 0
        && read() === `A:${A}Api/New.cs D:${A}Api/Old.cs M:${A}Plugin.cs`, [all.stderr, read()]);
    check('no file changed', git('status', '--porcelain') === '' && git('diff', head) === '', git('status', '--porcelain'));
    check('a part, with no --done between', tool('A', 'a-1', 'Api').status === 0 && read() === `A:${A}Api/New.cs D:${A}Api/Old.cs`, read());
    check('a commit in the tag\'s place', tool('A', git('rev-parse', 'a-1'), 'Api').status === 0 && read() === `A:${A}Api/New.cs D:${A}Api/Old.cs`, read());
    check('one file', tool('A', 'a-1', 'Plugin.cs').status === 0 && read() === `M:${A}Plugin.cs`, read());
    check('before a first release: all of it', tool('A', 'none').status === 0 && read() === `A:${A}Api/New.cs A:${A}Plugin.cs`, read());
    check('--done: on the branch again, origin/HEAD on origin/main', tool('--done').status === 0 && back(), git('status'));

    git('tag', 'a-2');
    const none = tool('A', 'a-2');
    check('no C# changed: exit code 3, and nothing moved', none.status === 3 && back(), [none.status, none.stdout]);
    fs.appendFileSync(path.join(repo, A, 'Plugin.cs'), 'not committed\n');
    const dirty = tool('A', 'a-1');
    check('work not committed: refused', dirty.status === 2 && back(), [dirty.status, dirty.stderr]);
    check('a folder that is no plugin: refused', tool('C', 'a-1').status === 2);
});
