'use strict';
// For a test that runs git, or a script that does, in repositories of its own under a scratch folder: git then finds
// only those, and the scripts take only their locks.
//   const { onlyScratchGit } = require('../scratch-git');
//   onlyScratchGit(scratch);   // before the test runs anything or copies process.env
// Git gives a hook GIT_DIR, GIT_INDEX_FILE and others that name the repository it runs for, and git follows them
// whatever folder it runs in: a test run from a hook would add, commit and make worktrees in the real repository.
const { spawnSync } = require('child_process');

function onlyScratchGit(scratch) {
    // git's own list of the variables that say which repository, and how to read it
    const names = spawnSync('git', ['rev-parse', '--local-env-vars'], { encoding: 'utf8' }).stdout || '';
    // the build lock's (tools/build-lock.sh) names the real repository's too
    for (const name of [...names.split('\n').filter(Boolean), 'JELLYFIN_PLUGINS_BUILD_LOCK']) delete process.env[name];
    // no repository above the scratch folder
    process.env.GIT_CEILING_DIRECTORIES = scratch;
}

module.exports = { onlyScratchGit };
