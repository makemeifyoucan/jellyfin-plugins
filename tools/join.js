// Prints a script whole, its parts in place (whole() in tools/strip.js), as it is or as it was at a commit:
//
//   node tools/join.js <script.js> [<commit>]
//
// Paths are from the current folder; with a commit, both the script and its parts are read from it. A script with no
// parts is printed as it is.
// Exit 0: printed. Exit 1: nothing printed, as there's no such script or its parts don't fit (said on stderr). Exit 2:
// wrong use.
'use strict';
const path = require('path');
const { spawnSync } = require('child_process');
const { whole } = require('./strip');

// git's output, as bytes; its own words thrown when it fails.
function git(args, input) {
    const run = spawnSync('git', args, { input, maxBuffer: 1 << 28 });
    if (run.error || run.status !== 0) {
        throw new Error(run.error ? run.error.message : run.stderr.toString().trim());
    }
    return run.stdout;
}

// Files as they were at a commit, for whole(): git's own paths, from the current folder.
function atCommit(commit) {
    const here = file => './' + path.relative('.', file).split(path.sep).join('/');
    const texts = new Map(); // by here(): what list() has read, a folder's files in one go
    return {
        read: file => texts.get(here(file)) ?? git(['show', `${commit}:${here(file)}`]).toString('utf8'),
        list: folder => {
            // -z: names as they are, unquoted. Regular files alone, as on disk: no link (mode 120000).
            const found = git(['ls-tree', '-r', '-z', commit, '--', here(folder) + '/']).toString('utf8').split('\0')
                .map(entry => /^100\d+ blob (\w+)\t(.*\.js)$/s.exec(entry)).filter(Boolean)
                .map(([, hash, file]) => ({ hash, file }));
            // For each hash, a line "<hash> blob <size>", then the file and a line break.
            let rest = found.length ? git(['cat-file', '--batch'], found.map(f => f.hash + '\n').join('')) : null;
            for (const { file } of found) {
                const start = rest.indexOf('\n') + 1, end = start + Number(rest.toString('utf8', 0, start).split(' ')[2]);
                texts.set(here(file), rest.toString('utf8', start, end));
                rest = rest.subarray(end + 1);
            }
            return found.map(({ file }) => path.posix.relative(here(folder), file));
        },
    };
}

module.exports = { git, atCommit };

function main(args) {
    if (args.length < 1 || args.length > 2 || args.some(arg => arg.startsWith('-'))) {
        console.error('usage: node tools/join.js <script.js> [<commit>]');
        return 2;
    }
    const [script, commit] = args;
    try {
        process.stdout.write(whole(script, commit === undefined ? undefined : atCommit(commit)).text);
        return 0;
    } catch (e) {
        console.error(`tools/join.js: ${script}: ${e.message}`);
        return 1;
    }
}

if (require.main === module) {
    process.exitCode = main(process.argv.slice(2));
}
