// Checks that a plugin's built DLL holds its scripts as devices should get them, without their comments:
// node tools/check-embedded.js <Folder>. build.sh runs it for each plugin it builds and tests, once the plugins are
// built.
//
// The build strips each script marked Strip="true" (tools/strip-scripts.targets), and the plugin's server sends the
// resource as it is. This reads the DLL itself (tools/resources.cs), so a script left unmarked, a strip step that didn't
// run, or a DLL older than its sources fails here, whatever the build believed. What the server sends is the plugin's
// own tests' to check, against the resource.
//
// For each project in the folder (Jellyfin.Plugin.*/ holding a .csproj), its Release DLL's .js resources against the
// scripts tools/check-served.js checks (scripts() in tools/strip.js), paired by manifest name (manifestName(), below).
// - Every script is a resource, holding strip() of it byte for byte (a byte order mark left out first, as the build does).
// - Every .js resource is one of those scripts.
// It prints each finding as <file>: <what>, and a line for the plugin.
// Exit 0: every script passes. Exit 1: a finding. Exit 2: can't check (no plugin folder, not built, dotnet's failure).
'use strict';
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const { strip, withoutBom, scripts } = require('./strip');

// The name MSBuild gives a script's resource (CreateCSharpManifestResourceName), from its path in the plugin's folder:
// the project's name, then its path with dots for slashes, each folder's name made an identifier (the file's own stays
// as it is). A project that sets another name (LogicalName, or a RootNamespace other than its folder's name) isn't
// known here, and its script is a finding.
function manifestName(script) {
    const [project, ...folders] = script.split('/');
    const file = folders.pop();
    const identifier = part => part.replace(/[^\p{L}\p{Nd}\p{Pc}\p{M}]/gu, '_').replace(/^[\p{Nd}\p{M}]/u, '_$&');
    const folder = name => name.split('.').map(identifier).join('.').replace(/^_$/, '__');
    return [project, ...folders.map(folder), file].join('.');
}

// The DLL's .js resources: name → bytes.
function resources(dll) {
    const run = spawnSync('dotnet', ['run', '--file', path.join(__dirname, 'resources.cs'), '--', dll], { encoding: 'utf8', maxBuffer: 1 << 28 });
    if (run.error || run.status !== 0) {
        throw new Error(`tools/resources.cs can't read ${dll}: ${run.error ? run.error.message : `exit ${run.status}\n${run.stdout}${run.stderr}`}`);
    }
    return new Map(run.stdout.split(/\r?\n/).filter(Boolean).map(line => {
        const [name, bytes] = line.split('\t');
        return [name, Buffer.from(bytes, 'base64')];
    }));
}

// What is wrong with a script's resource, or null.
function wrong(held, name, source) {
    if (!held) {
        return `the DLL holds no resource ${name}`;
    }
    const stripped = Buffer.from(strip(withoutBom(source.toString('utf8'))));
    if (held.equals(stripped)) {
        return null;
    }
    return held.equals(source) ? 'embedded with its comments: mark it Strip="true" in its project'
        : `the DLL holds ${held.length} bytes that aren't the ${stripped.length} tools/strip.js leaves of it (a DLL older than the script?)`;
}

function main(args) {
    if (args.length !== 1 || args[0].startsWith('-')) {
        console.error('usage: node tools/check-embedded.js <plugin folder>');
        return 2;
    }
    const folder = args[0].replace(/\/+$/, '');
    if (!fs.existsSync(path.join(folder, 'build.yaml'))) {
        console.error(`no plugin folder ${folder} (one with a build.yaml)`);
        return 2;
    }
    const findings = [];
    let checked = 0;
    // The projects build.sh builds: Jellyfin.Plugin.*/*.csproj.
    const built = name => name.startsWith('Jellyfin.Plugin.') && fs.statSync(path.join(folder, name)).isDirectory()
        && fs.readdirSync(path.join(folder, name)).some(file => file.endsWith('.csproj'));
    for (const project of fs.readdirSync(folder).filter(built)) {
        const dll = path.posix.join(folder, project, 'bin/Release/net10.0', `${project}.dll`);
        if (!fs.existsSync(dll)) {
            console.error(`${dll} is missing: build first`);
            return 2;
        }
        const held = resources(dll);
        for (const script of scripts(folder).filter(file => file.startsWith(`${project}/`))) {
            const name = manifestName(script);
            const what = wrong(held.get(name), name, fs.readFileSync(path.join(folder, script)));
            if (what) {
                findings.push(`${path.posix.join(folder, script)}: ${what}`);
            }
            held.delete(name);
            checked++;
        }
        for (const name of held.keys()) {
            findings.push(`${dll}: its resource ${name} is none of the project's scripts, so nothing holds it to the strip rule`);
        }
    }
    findings.forEach(f => console.log(f));
    console.log(findings.length ? `embedded: ${findings.length} found` : `embedded: ${checked} script${checked === 1 ? '' : 's'}, stripped as tools/strip.js leaves them`);
    return findings.length ? 1 : 0;
}

try {
    process.exitCode = main(process.argv.slice(2));
} catch (e) {
    console.error(e.stack); // the tool's own failure: nothing was checked
    process.exitCode = 2;
}
