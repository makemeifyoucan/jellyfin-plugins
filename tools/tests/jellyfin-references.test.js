// Directory.Build.targets' --refdir references (-p:JellyfinRefDir, build.sh --refdir, tools/dev-check.sh): every
// plugin project and every test project compiles against the same Jellyfin DLLs from the folder, whatever its own
// project lists.
// - The list is the NuGet graph of Jellyfin.Controller (12.x, from the local package cache; skipped when it isn't
//   there): the 8 packages, their DLLs and the framework reference they bring.
// - A made-up fifth plugin and a test project, in a scratch folder under the repository's obj/ (ignored by git; inside
//   the repository, as the tests folder is found from it) importing its Directory.Build files, each with only its own
//   NuGet reference, are evaluated by dotnet (no build): in --refdir mode they get the DLLs, the framework and no
//   Jellyfin package; in the default mode, nothing changes; a folder without Jellyfin's DLLs stops restore with an
//   error naming it, and one without one of them compiles without it, with a warning naming it. The real plugins aren't
//   evaluated, so no plugin's build depends on another's project.
// - The same projects: .NET's code analyzers run in a plugin's compile, and not in a test project's.
// Needs dotnet for the second part (skipped without it). Run: node tools/tests/jellyfin-references.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFile, spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..', '..');
const TARGETS = fs.readFileSync(path.join(ROOT, 'Directory.Build.targets'), 'utf8');
fs.mkdirSync(path.join(ROOT, 'obj'), { recursive: true });
const scratch = fs.mkdtempSync(path.join(ROOT, 'obj', 'jellyfin-references-test-'));
process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));
// Interrupted (Ctrl-C, a timeout), it still removes its folder from the checkout.
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(130));

let pass = 0, fail = 0;
function check(name, ok, detail) {
    if (ok) { pass++; } else { fail++; console.log('FAIL', name, detail === undefined ? '' : JSON.stringify(detail)); }
}
const sorted = (list) => [...new Set(list)].sort();
const same = (a, b) => JSON.stringify(sorted(a)) === JSON.stringify(sorted(b));

// What Directory.Build.targets names: the packages it removes, and the DLLs it gives, in --refdir mode.
const list = (tag, attribute) => (TARGETS.match(new RegExp(`<${tag} ${attribute}="([^"]+)"`)) || [, ''])[1].split(';').filter(Boolean);
const removed = list('PackageReference', 'Remove');
const given = list('_JellyfinRefDll', 'Include');
const framework = [...TARGETS.matchAll(/<FrameworkReference Include="([^"]+)"/g)].map((m) => m[1]);

// ---- The list is Jellyfin.Controller's NuGet graph ----

const cache = process.env.NUGET_PACKAGES || path.join(os.homedir(), '.nuget', 'packages');
const versions = fs.existsSync(path.join(cache, 'jellyfin.controller'))
    ? fs.readdirSync(path.join(cache, 'jellyfin.controller')).filter((v) => /^12\./.test(v)) : [];
if (!versions.length) console.log('jellyfin-references: no Jellyfin.Controller 12.x in the package cache, the graph not checked');
for (const version of versions) {
    // Every Jellyfin.* package it depends on, at the version named, and the DLLs each gives (lib/<framework>/).
    const packages = new Set(), dlls = new Set(), frameworks = new Set(), missing = [];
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
        const spec = fs.readFileSync(path.join(dir, nuspec), 'utf8');
        for (const m of spec.matchAll(/<frameworkReference name="([^"]+)"/g)) frameworks.add(m[1]);
        for (const m of spec.matchAll(/<dependency id="(Jellyfin\.[^"]+)" version="\[?([^,\]")]+)/g)) {
            walk(m[1], m[2]);
        }
    })('Jellyfin.Controller', version);
    check(`Jellyfin.Controller ${version}: every package of its graph is cached`, !missing.length, missing);
    check(`Jellyfin.Controller ${version}: its packages are the ones --refdir removes`, same([...packages], removed), { packages: sorted([...packages]), removed });
    check(`Jellyfin.Controller ${version}: its DLLs are the ones --refdir gives`, same([...dlls], given), { dlls: sorted([...dlls]), given });
    check(`Jellyfin.Controller ${version}: the framework it brings is the one --refdir gives`, frameworks.size > 0 && same([...frameworks], framework),
        { frameworks: sorted([...frameworks]), framework });
}

// ---- A new plugin and a test project, evaluated ----

if (spawnSync('dotnet', ['--version']).status !== 0) {
    console.log(`jellyfin-references: ${pass} passed, ${fail} failed (dotnet missing: the projects not evaluated)`);
    process.exit(fail ? 1 : 0);
}
// The repository's Directory.Build files, imported as if the projects were in it.
for (const file of ['Directory.Build.props', 'Directory.Build.targets']) {
    fs.writeFileSync(path.join(scratch, file), `<Project><Import Project="${path.join(ROOT, file)}" /></Project>\n`);
}
// Each with only the NuGet reference a new project might copy, unconditional, and what else it is given (`own`): a
// framework reference and a Reference that isn't Jellyfin's, or an old --refdir block of its own.
function project(rel, own = '') {
    const file = path.join(scratch, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup><TargetFramework>net10.0</TargetFramework><Nullable>enable</Nullable></PropertyGroup>
  <ItemGroup><PackageReference Include="Jellyfin.Controller" Version="12.0.0" /></ItemGroup>
${own}</Project>
`);
    return file;
}
const plugin = project('Fifth/Jellyfin.Plugin.Fifth/Jellyfin.Plugin.Fifth.csproj');
const tests = project('Fifth/tests/Tests/Tests.csproj');
const other = project('Fifth/Tools/Tools.csproj');
const older = project('Sixth/Jellyfin.Plugin.Sixth/Jellyfin.Plugin.Sixth.csproj', `  <ItemGroup>
    <FrameworkReference Include="Microsoft.AspNetCore.App" />
    <Reference Include="Other.Library"><HintPath>lib/Other.Library.dll</HintPath></Reference>
  </ItemGroup>
`);
const blocky = project('Seventh/Jellyfin.Plugin.Seventh/Jellyfin.Plugin.Seventh.csproj', `  <ItemGroup Condition="'$(JellyfinRefDir)' != ''">
    <Reference Include="MediaBrowser.Controller"><HintPath>$(JellyfinRefDir)/../elsewhere/MediaBrowser.Controller.dll</HintPath><Private>true</Private></Reference>
    <Reference Include="Jellyfin.Data"><HintPath>$(JellyfinRefDir)/../elsewhere/Jellyfin.Data.dll</HintPath></Reference>
  </ItemGroup>
`);
// The restores write the project's obj/: each on a project of its own, apart from the ones evaluated.
const wrongProject = project('Restore/Jellyfin.Plugin.Wrong/Jellyfin.Plugin.Wrong.csproj');
const shortProject = project('Restore/Jellyfin.Plugin.Short/Jellyfin.Plugin.Short.csproj');
// A folder that looks like Jellyfin's DLLs: evaluation only checks the names.
const refdir = path.join(scratch, 'jellyfin');
fs.mkdirSync(refdir);
for (const name of given) fs.writeFileSync(path.join(refdir, name + '.dll'), '');
// One without the last of them (a development build that renamed it, say).
const short = path.join(scratch, 'jellyfin-short');
fs.mkdirSync(short);
for (const name of given.slice(0, -1)) fs.writeFileSync(path.join(short, name + '.dll'), '');

// Each dotnet run is a cold start of a second or two, and none depends on another: they run at once.
const dotnet = (args) => new Promise((resolve) => execFile('dotnet', args, { cwd: scratch, maxBuffer: 1 << 24 },
    (error, stdout, stderr) => resolve({ status: error ? error.code || 1 : 0, stdout, stderr })));
async function items(csproj, props, target = []) {
    const r = await dotnet(['msbuild', csproj, '-nologo', '-getItem:PackageReference', '-getItem:Reference', '-getItem:FrameworkReference', '-getItem:CoreCompileCache', '-getProperty:RunAnalyzers', '-getProperty:Nullable', ...target, ...props]);
    try {
        const { Items: parsed, Properties: { RunAnalyzers: analyzers, Nullable: nullable } } = JSON.parse(r.stdout.slice(r.stdout.indexOf('{')));
        return { packages: (parsed.PackageReference || []).map((p) => p.Identity), references: parsed.Reference || [],
            frameworks: (parsed.FrameworkReference || []).map((p) => p.Identity), analyzers, nullable,
            compiledAgainBy: (parsed.CoreCompileCache || []).map((p) => p.Identity) };
    } catch {
        return { error: r.stdout + r.stderr, packages: [], references: [], frameworks: [] };
    }
}
const dir = ['-p:JellyfinRefDir=' + refdir];
const hints = (refs) => refs.every((r) => path.normalize(r.HintPath) === path.join(refdir, r.Identity + '.dll'));
// A folder without Jellyfin's DLLs (a typo, or a path relative to somewhere else) stops before restore, naming it.
const wrong = path.join(scratch, 'not-jellyfin');

(async () => {
    const [inPlugin, inTests, inOlder, inOther, defPlugin, defTests, restore, restoreShort, inShort, inShortTests, checkShort,
        checkBlocky, defBlocky] = await Promise.all([
        items(plugin, dir), items(tests, dir), items(older, dir), items(other, dir), items(plugin, []), items(tests, []),
        dotnet(['restore', wrongProject, '-nologo', '-p:JellyfinRefDir=' + wrong]),
        dotnet(['restore', shortProject, '-nologo', '-p:JellyfinRefDir=' + short]),
        items(plugin, ['-p:JellyfinRefDir=' + short], ['-t:_JellyfinRefDirCheck']),
        items(tests, ['-p:JellyfinRefDir=' + short], ['-t:_JellyfinRefDirCheck']),
        dotnet(['msbuild', shortProject, '-nologo', '-t:_JellyfinRefDirCheck', '-p:JellyfinRefDir=' + short]),
        dotnet(['msbuild', blocky, '-nologo', '-t:_JellyfinRefDirCheck', ...dir]),
        dotnet(['msbuild', blocky, '-nologo', '-t:_JellyfinRefDirCheck'])]);
    for (const [name, r, copied] of [
        ['a new plugin, --refdir: the DLLs, from the folder, not copied beside it', inPlugin, 'false'],
        ['a test project, --refdir: the DLLs, copied beside its build (it runs Jellyfin\'s code)', inTests, 'true']]) {
        check(name, r.references.length === given.length && same(r.references.map((x) => x.Identity), given)
            && hints(r.references) && r.references.every((x) => x.Private === copied), r);
    }
    const ours = inOlder.references.filter((x) => x.Identity !== 'Other.Library');
    check('a plugin with a Reference of its own that isn\'t Jellyfin\'s, --refdir: it stays, beside the DLLs',
        inOlder.references.length === given.length + 1 && same(ours.map((x) => x.Identity), given) && hints(ours), inOlder);
    check('a plugin with --refdir References of its own: the build stops, naming the project and those DLLs',
        checkBlocky.status !== 0 && checkBlocky.stdout.split('\n').some((l) => l.includes('error')
            && l.includes('Jellyfin.Plugin.Seventh.csproj lists Jellyfin\'s MediaBrowser.Controller, Jellyfin.Data itself')),
        checkBlocky.stdout.slice(-1500));
    check('a plugin with --refdir References of its own, default mode: no error (the block is off)', defBlocky.status === 0,
        defBlocky.stdout.slice(-1500));
    for (const [name, r] of [['a new plugin', inPlugin], ['a test project', inTests], ['a plugin with its own framework reference', inOlder]]) {
        check(`${name}, --refdir: the framework Jellyfin's packages brought, once`,
            framework.length > 0 && framework.every((f) => r.frameworks.filter((x) => x === f).length === 1), r);
    }
    check('a new plugin, --refdir: no Jellyfin package', inPlugin.packages.length === 0, inPlugin);
    check('a test project, --refdir: no Jellyfin package', inTests.packages.length === 0, inTests);
    check('another project, --refdir: left as it is', same(inOther.packages, ['Jellyfin.Controller']) && inOther.references.length === 0, inOther);
    for (const [name, r] of [['a new plugin', defPlugin], ['a test project', defTests]]) {
        check(`${name}, default mode: its own package, nothing added`, same(r.packages, ['Jellyfin.Controller']) && r.references.length === 0, r);
    }
    check('--refdir without Jellyfin\'s DLLs: restore stops, naming the folder', restore.status !== 0
        && restore.stdout.includes(path.join(wrong, 'MediaBrowser.Controller.dll')), restore.stdout.slice(-1500));
    const lacking = given[given.length - 1];
    const warning = `has no ${lacking}.dll, compiling without it`;
    check('--refdir without one of Jellyfin\'s DLLs: restore goes on, without the warning (the build gives it)',
        restoreShort.status === 0 && !restoreShort.stdout.includes(warning), restoreShort.stdout.slice(-1500));
    check('--refdir without one of Jellyfin\'s DLLs: the build warns, with its name', checkShort.status === 0
        && checkShort.stdout.split('\n').filter((l) => l.includes(warning)).length === 1, checkShort.stdout.slice(-1500));
    for (const [name, r, copied] of [['a plugin', inShort, 'false'], ['a test project', inShortTests, 'true']]) {
        check(`--refdir without one of Jellyfin's DLLs, ${name}: the others, without it`, same(r.references.map((x) => x.Identity),
            given.filter((g) => g !== lacking)) && r.references.every((x) => x.Private === copied), r);
    }
    check('a plugin compiles with .NET\'s code analyzers', defPlugin.analyzers === '', defPlugin);
    check('a test project compiles without them', defTests.analyzers === 'false', defTests);
    check('a plugin compiles with the null checks, a test project without them', defPlugin.nullable === 'enable'
        && defTests.nullable === 'annotations', [defPlugin, defTests]);
    check('... and a switch that brings them back compiles one already built again',
        defTests.compiledAgainBy.includes('Nullable=annotations'), defTests);

    console.log(`jellyfin-references: ${pass} passed, ${fail} failed`);
    process.exit(fail ? 1 : 0);
})();
