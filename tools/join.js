// Prints a script whole, its parts in place (whole() in tools/strip.js), as it is or as it was at a commit:
//
//   node tools/join.js <script.js> [<commit>]
//
// Paths are from the current folder; with a commit, both the script and its parts are read from it. A script with no parts
// is printed as it is. tools/check-moves.sh compares two versions of a script this way, and a plugin's tests can run an
// older one (its notes say how).
// Exit 0: printed. Exit 1: nothing printed, as there's no such script or its parts don't fit (said on stderr). Exit 2:
// wrong use.
'use strict';
const path = require('path');
const { spawnSync } = require('child_process');
const { whole } = require('./strip');

// Files as they were at a commit (whole()'s files): git's own paths, from the current folder.
function at(commit) {
    const git = (...args) => {
        const run = spawnSync('git', args, { encoding: 'utf8', maxBuffer: 1 << 28 });
        if (run.error || run.status !== 0) {
            throw new Error(run.error ? run.error.message : run.stderr.trim());
        }
        return run.stdout;
    };
    const here = file => './' + path.relative('.', file).split(path.sep).join('/');
    return {
        read: file => git('show', `${commit}:${here(file)}`),
        // -z: names as they are, unquoted. Regular files alone, as whole() reads them on disk: no link (mode 120000).
        list: folder => git('ls-tree', '-r', '-z', commit, '--', here(folder) + '/').split('\0').filter(Boolean)
            .map(entry => /^(\d+) \w+ \w+\t(.*)$/s.exec(entry)).filter(([, mode]) => mode.startsWith('100'))
            .map(([, , file]) => path.posix.relative(here(folder), file)).filter(file => file.endsWith('.js')),
    };
}

const args = process.argv.slice(2);
if (args.length < 1 || args.length > 2 || args.some(arg => arg.startsWith('-'))) {
    console.error('usage: node tools/join.js <script.js> [<commit>]');
    process.exitCode = 2;
} else {
    try {
        process.stdout.write(whole(args[0], args[1] === undefined ? undefined : at(args[1])).text);
    } catch (e) {
        console.error(`tools/join.js: ${args[0]}: ${e.message}`);
        process.exitCode = 1;
    }
}
