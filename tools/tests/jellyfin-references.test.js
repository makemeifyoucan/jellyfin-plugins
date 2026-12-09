// Directory.Build.targets' --refdir references (-p:JellyfinRefDir, build.sh --refdir, tools/dev-check.sh): every
// plugin project and every test project compiles against the same Jellyfin DLLs from the folder, whatever its own
// project lists.
// - The list is the NuGet graph of Jellyfin.Controller (12.x, from the local package cache; skipped when it isn't
//   there): the 8 packages and their DLLs.
// - A made-up fifth plugin and a test project, in the OS temp folder and importing the repository's Directory.Build
//   files, each with only its own NuGet reference, are evaluated by dotnet (no build): in --refdir mode they get the
//   DLLs and no Jellyfin package; in the default mode, nothing changes; a folder without Jellyfin's DLLs stops restore
//   with an error naming it. The real plugins aren't evaluated, so no plugin's build depends on another's project.
// Needs dotnet for the second part (skipped without it). Run: node tools/tests/jellyfin-references.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const TARGETS = fs.readFileSync(path.join(ROOT, 'Directory.Build.targets'), 'utf8');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'jellyfin-references-test-'));
process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));

let pass = 0, fail = 0;
function check(name, ok, detail) {
    if (ok) { pass++; } else { fail++; console.log('FAIL', name, detail === undefined ? '' : JSON.stringify(detail)); }
}
const sorted = (list) => [...new Set(list)].sort();
const same = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

// What Directory.Build.targets names: the packages it removes, and the DLLs it gives, in --refdir mode.
const removed = sorted((TARGETS.match(/<PackageReference Remove="([^"]+)"/) || [, ''])[1].split(';').filter(Boolean));
const given = sorted([...TARGETS.matchAll(/<Reference Include="([^"]+)" HintPath="\$\(JellyfinRefDir\)\/\1\.dll"/g)].map((m) => m[1]));
const referenceRemoved = sorted((TARGETS.match(/<Reference Remove="([^"]+)"/) || [, ''])[1].split(';').filter(Boolean));

// ---- The list is Jellyfin.Controller's NuGet graph ----

const cache = process.env.NUGET_PACKAGES || path.join(os.homedir(), '.nuget', 'packages');
const versions = fs.existsSync(path.join(cache, 'jellyfin.controller'))
    ? fs.readdirSync(path.join(cache, 'jellyfin.controller')).filter((v) => /^12\./.test(v)) : [];
if (!versions.length) console.log('jellyfin-references: no Jellyfin.Controller 12.x in the package cache, the graph not checked');
for (const version of versions) {
    // Every Jellyfin.* package it depends on, at the version named, and the DLLs each gives (lib/<framework>/).
    const packages = new Set(), dlls = new Set(), missing = [];
    (function walk(id, at) {
        if (packages.has(id)) return;
        packages.add(id);
        const dir = path.join(cache, id.toLowerCase(), at);
        const nuspec = fs.existsSync(dir) && fs.readdirSync(dir).find((f) => f.endsWith('.nuspec'));
        if (!nuspec) { missing.push(`${id} ${at}`); return; }
        const lib = path.join(dir, 'lib');
        for (const framework of fs.existsSync(lib) ? fs.readdirSync(lib) : []) {
            for (const f of fs.readdirSync(path.join(lib, framework))) if (f.endsWith('.dll')) dlls.add(f.slice(0, -4));
        }
        for (const m of fs.readFileSync(path.join(dir, nuspec), 'utf8').matchAll(/<dependency id="(Jellyfin\.[^"]+)" version="\[?([^,\]")]+)/g)) {
            walk(m[1], m[2]);
        }
    })('Jellyfin.Controller', version);
    check(`Jellyfin.Controller ${version}: every package of its graph is cached`, !missing.length, missing);
    check(`Jellyfin.Controller ${version}: its packages are the ones --refdir removes`, same([...packages], removed), { packages: sorted([...packages]), removed });
    check(`Jellyfin.Controller ${version}: its DLLs are the ones --refdir gives`, same([...dlls], given), { dlls: sorted([...dlls]), given });
}
check('the DLLs --refdir gives are the References it removes first', given.length > 0 && same(given, referenceRemoved), { given, referenceRemoved });

// ---- A new plugin and a test project, evaluated ----

if (spawnSync('dotnet', ['--version']).status !== 0) {
    console.log(`jellyfin-references: ${pass} passed, ${fail} failed (dotnet missing: the projects not evaluated)`);
    process.exit(fail ? 1 : 0);
}
// The repository's Directory.Build files, imported as if the projects were in it.
for (const file of ['Directory.Build.props', 'Directory.Build.targets']) {
    fs.writeFileSync(path.join(scratch, file), `<Project><Import Project="${path.join(ROOT, file)}" /></Project>\n`);
}
// Each with only the NuGet reference a new project might copy, unconditional (no --refdir block of its own), or also
// such a block (`own`), as the plugins had.
function project(rel, own = '') {
    const file = path.join(scratch, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>
  <ItemGroup><PackageReference Include="Jellyfin.Controller" Version="12.0.0" /></ItemGroup>
${own}</Project>
`);
    return file;
}
const plugin = project('Fifth/Jellyfin.Plugin.Fifth/Jellyfin.Plugin.Fifth.csproj');
const tests = project('Fifth/tests/Tests/Tests.csproj');
const other = project('Fifth/Tools/Tools.csproj');
const older = project('Sixth/Jellyfin.Plugin.Sixth/Jellyfin.Plugin.Sixth.csproj', `  <ItemGroup Condition="'$(JellyfinRefDir)' != ''">
    <Reference Include="MediaBrowser.Controller"><HintPath>$(JellyfinRefDir)/../elsewhere/MediaBrowser.Controller.dll</HintPath><Private>true</Private></Reference>
    <Reference Include="Jellyfin.Data"><HintPath>$(JellyfinRefDir)/../elsewhere/Jellyfin.Data.dll</HintPath></Reference>
  </ItemGroup>
`);
// A folder that looks like Jellyfin's DLLs: evaluation only checks the names.
const refdir = path.join(scratch, 'jellyfin');
fs.mkdirSync(refdir);
for (const name of given) fs.writeFileSync(path.join(refdir, name + '.dll'), '');

function items(csproj, props) {
    const r = spawnSync('dotnet', ['msbuild', csproj, '-nologo', '-getItem:PackageReference', '-getItem:Reference', ...props],
        { encoding: 'utf8', cwd: scratch });
    const out = r.stdout || '';
    try {
        const parsed = JSON.parse(out.slice(out.indexOf('{'))).Items;
        return { packages: (parsed.PackageReference || []).map((p) => p.Identity), references: parsed.Reference || [] };
    } catch {
        return { error: out + (r.stderr || ''), packages: [], references: [] };
    }
}
const dir = ['-p:JellyfinRefDir=' + refdir];
const hints = (refs) => refs.every((r) => path.normalize(r.HintPath) === path.join(refdir, r.Identity + '.dll'));

let r = items(plugin, dir);
check('a new plugin, --refdir: the DLLs, from the folder, not copied beside it', same(r.references.map((x) => x.Identity), given)
    && hints(r.references) && r.references.every((x) => x.Private === 'false'), r);
check('a new plugin, --refdir: no Jellyfin package', r.packages.length === 0, r);
r = items(tests, dir);
check('a test project, --refdir: the DLLs, copied beside its build (it runs Jellyfin\'s code)', same(r.references.map((x) => x.Identity), given)
    && hints(r.references) && r.references.every((x) => x.Private === 'true'), r);
check('a test project, --refdir: no Jellyfin package', r.packages.length === 0, r);
r = items(older, dir);
check('a plugin with --refdir References of its own: the DLLs once each, from the folder, not copied beside it',
    r.references.length === given.length && same(r.references.map((x) => x.Identity), given)
    && hints(r.references) && r.references.every((x) => x.Private === 'false'), r);
r = items(other, dir);
check('another project, --refdir: left as it is', same(r.packages, ['Jellyfin.Controller']) && r.references.length === 0, r);
for (const [name, csproj] of [['a new plugin', plugin], ['a test project', tests]]) {
    r = items(csproj, []);
    check(`${name}, default mode: its own package, nothing added`, same(r.packages, ['Jellyfin.Controller']) && r.references.length === 0, r);
}

// A folder without Jellyfin's DLLs (a typo, or a path relative to somewhere else) stops before restore, naming it.
const wrong = path.join(scratch, 'not-jellyfin');
const restore = spawnSync('dotnet', ['restore', plugin, '-nologo', '-p:JellyfinRefDir=' + wrong], { encoding: 'utf8', cwd: scratch });
check('--refdir without Jellyfin\'s DLLs: restore stops, naming the folder', restore.status !== 0
    && restore.stdout.includes(path.join(wrong, 'MediaBrowser.Controller.dll')), restore.stdout.slice(-1500));

console.log(`jellyfin-references: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
