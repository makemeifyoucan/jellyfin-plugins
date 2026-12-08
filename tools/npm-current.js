#!/usr/bin/env node
// Says whether node_modules holds every package package-lock.json names, each at the locked version, so build.sh
// installs again when it doesn't (a checkout whose packages were installed before the lock file changed, say).
// Every package in the lock file counts, the ones installed for another package included, so a lock-only update
// counts too. It compares versions rather than file dates: an agent's worktree whose node_modules links to the main
// checkout's would get different dates from the same packages.
//
//   node tools/npm-current.js [dir]   exit 0: current; 1: not current (prints what differs); 2: couldn't tell (prints why)
"use strict";
const fs = require("fs");
const path = require("path");

const root = path.resolve(process.argv[2] || path.join(__dirname, ".."));

function installedVersion(dir) {
    const file = path.join(root, dir, "package.json");
    return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")).version : undefined;
}

if (!fs.existsSync(path.join(root, "node_modules"))) {
    console.error("node_modules is missing");
    process.exit(1);
}
let differs;
try {
    const lock = JSON.parse(fs.readFileSync(path.join(root, "package-lock.json"), "utf8"));
    if (!lock.packages) throw new Error("package-lock.json has no \"packages\" (lockfileVersion 2 or later is needed)");
    differs = Object.entries(lock.packages)
        // "" is the repository itself. A link has no version of its own. An optional package (one for another
        // platform, say) may be left out, but is compared when it is there.
        .filter(([dir, entry]) => dir.startsWith("node_modules/") && !entry.link)
        .flatMap(([dir, entry]) => {
            const installed = installedVersion(dir);
            if (installed === undefined) return entry.optional ? [] : [dir + ": missing, " + entry.version + " locked"];
            return installed === entry.version ? [] : [dir + ": " + installed + ", " + entry.version + " locked"];
        });
} catch (error) {
    console.error("tools/npm-current.js couldn't compare node_modules with package-lock.json: " + error.message);
    process.exit(2);
}
if (differs.length) {
    console.error("node_modules isn't what package-lock.json names:\n  " + differs.slice(0, 10).join("\n  ") +
        (differs.length > 10 ? "\n  and " + (differs.length - 10) + " more" : ""));
    process.exit(1);
}
