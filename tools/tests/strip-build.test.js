// tools/strip-scripts.targets and tools/strip.js in a real dotnet build: a throwaway console project in a temp folder
// (outside the repository, so none of its Directory.Build files apply) imports temp copies of both, marks two scripts
// Strip="true" beside an unmarked resource, and prints its own resources.
// - Each marked script is embedded as strip() gives it (a byte order mark left out first), under the name it would have
//   unmarked; the unmarked one byte for byte.
// - An edit to a marked script, or to strip.js, strips again; a build with nothing changed doesn't, and keeps the
//   stripped files and the stripped resources; dotnet clean removes the stripped files.
// - From a clean obj/, without node on the path, the build fails with MSB3073 for the node command (exit code 127)
//   rather than embed a script with its comments.
// Needs dotnet (skipped without it). Run: node tools/tests/strip-build.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { strip } = require('../strip');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'strip-build-test-'));
process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(130));

let pass = 0, fail = 0;
function check(name, ok, detail) {
    if (ok) { pass++; } else { fail++; console.log('FAIL', name, detail === undefined ? '' : JSON.stringify(detail)); }
}

// dotnet, found once, so a run with node taken off the path still finds it.
const which = (name, dirs) => dirs.find((d) => { try { fs.accessSync(path.join(d, name), fs.constants.X_OK); return true; } catch { return false; } });
const pathDirs = (process.env.PATH || '').split(path.delimiter).filter(Boolean);
const dotnetDir = which('dotnet', pathDirs);
if (!dotnetDir || spawnSync(path.join(dotnetDir, 'dotnet'), ['--version']).status !== 0) {
    console.log('strip-build: 0 passed, 0 failed (dotnet missing: nothing built)');
    process.exit(0);
}
const DOTNET = path.join(dotnetDir, 'dotnet');

// The repository's two files, copied, so an edit to strip.js here leaves the real one alone.
const tools = path.join(scratch, 'tools');
fs.mkdirSync(tools);
for (const file of ['strip.js', 'strip-scripts.targets']) fs.copyFileSync(path.join(__dirname, '..', file), path.join(tools, file));
fs.writeFileSync(path.join(scratch, 'Directory.Build.props'), '<Project />\n');
fs.writeFileSync(path.join(scratch, 'Directory.Build.targets'),
    '<Project><Import Project="$(MSBuildThisFileDirectory)tools/strip-scripts.targets" /></Project>\n');
const project = path.join(scratch, 'P');
const web = path.join(project, 'Web');
fs.mkdirSync(web, { recursive: true });
fs.writeFileSync(path.join(project, 'P.csproj'), `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <OutputType>Exe</OutputType>
    <RootNamespace>Jellyfin.Plugin.P</RootNamespace>
    <ImplicitUsings>disable</ImplicitUsings>
    <UseAppHost>false</UseAppHost>
  </PropertyGroup>
  <ItemGroup>
    <EmbeddedResource Include="Web\\a.js" Strip="true" />
    <EmbeddedResource Include="Web\\b.js" Strip="true" />
    <EmbeddedResource Include="Web\\c.css" />
  </ItemGroup>
</Project>
`);
// Each resource on a line of its own: its name, then its bytes in base64.
fs.writeFileSync(path.join(project, 'Program.cs'), `using System;
using System.IO;
using System.Reflection;

var assembly = Assembly.GetExecutingAssembly();
foreach (var name in assembly.GetManifestResourceNames())
{
    using var stream = assembly.GetManifestResourceStream(name)!;
    using var copy = new MemoryStream();
    stream.CopyTo(copy);
    Console.WriteLine(name + " " + Convert.ToBase64String(copy.ToArray()));
}
`);
const A = '\uFEFF/*\n * The map.\n */\n(function () {\n    // why\n    var a = 1; // kept\n\n\tif (a) {\n        b();\n    }\n})();\n';
const B = '// b\nvar b = 2;\n';
const C = '/* a style sheet */\n  body { color: red; }\n';
fs.writeFileSync(path.join(web, 'a.js'), A);
fs.writeFileSync(path.join(web, 'b.js'), B);
fs.writeFileSync(path.join(web, 'c.css'), C);

const out = path.join(project, 'out');
const stripped = path.join(project, 'obj', 'Release', 'net10.0', 'stripped');
const strippedA = path.join(stripped, 'Jellyfin.Plugin.P.Web.a.js');
const [NAME_A, NAME_B, NAME_C] = ['a.js', 'b.js', 'c.css'].map((f) => `Jellyfin.Plugin.P.Web.${f}`);
function dotnet(args, env = process.env) {
    const r = spawnSync(DOTNET, args, { cwd: project, env, encoding: 'utf8', maxBuffer: 1 << 24 });
    return { status: r.status, output: (r.stdout || '') + (r.stderr || '') };
}
// The first build restores; the project takes no package, so the others needn't.
const build = (env, restore = false) => dotnet(['build', '-c', 'Release', '-nologo', '-v', 'quiet', '-o', out,
    ...(restore ? [] : ['--no-restore'])], env);
function resources() {
    const r = dotnet([path.join(out, 'P.dll')]);
    return Object.fromEntries(r.output.trim().split('\n').filter(Boolean)
        .map((l) => l.split(' ')).map(([name, bytes]) => [name, Buffer.from(bytes || '', 'base64').toString('utf8')]));
}
const mtime = (file) => (fs.existsSync(file) ? fs.statSync(file).mtimeMs : null);

let r = build(process.env, true);
check('a first build passes', r.status === 0, r.output.slice(-2000));
let got = resources();
check('two marked scripts: each embedded as strip() gives it, its byte order mark left out, under its usual name',
    got[NAME_A] === strip(A.slice(1)) && got[NAME_B] === strip(B), got);
check('...each stripped, not as written', got[NAME_A] !== undefined
    && !got[NAME_A].includes('// why') && got[NAME_B] === 'var b = 2;', got);
check('an unmarked resource beside them: byte for byte', got[NAME_C] === C, got);
check('no other resource', Object.keys(got).length === 3, Object.keys(got));

// Nothing changed: the strip step is skipped (its file isn't written again), the files and resources stay stripped.
const first = mtime(strippedA);
r = build();
check('a build with nothing changed: the stripped file kept, not written again', r.status === 0 && first !== null
    && mtime(strippedA) === first, { status: r.status, first, now: mtime(strippedA) });
got = resources();
check('...and the resource still stripped', got[NAME_A] === strip(A.slice(1)), got);

// An edit to a marked script: the next build embeds it, stripped.
const A2 = A.replace('var a = 1;', 'var a = 3;');
fs.writeFileSync(path.join(web, 'a.js'), A2);
r = build();
got = resources();
check('an edit to a marked script: the next build embeds the new text, stripped', r.status === 0
    && got[NAME_A] === strip(A2.slice(1)), got);

// An edit to strip.js: the next build strips again.
const before = mtime(strippedA);
fs.appendFileSync(path.join(tools, 'strip.js'), '// an edit\n');
r = build();
check('an edit to strip.js: the next build strips again', r.status === 0 && mtime(strippedA) !== before,
    { status: r.status, before, now: mtime(strippedA) });

r = dotnet(['clean', '-c', 'Release', '-nologo', '-v', 'quiet', '-o', out]);
check('dotnet clean: the stripped files go', r.status === 0 && (!fs.existsSync(stripped) || fs.readdirSync(stripped).length === 0),
    fs.existsSync(stripped) ? fs.readdirSync(stripped) : 'no folder');

// From a clean obj/, without node: every folder on the path but those holding node. MSBuild runs Exec through sh, so
// sh stays: the check is skipped where node shares a folder with sh or dotnet.
const nodeDirs = pathDirs.filter((d) => which('node', [d]));
if (nodeDirs.some((d) => which('sh', [d]) || d === dotnetDir)) {
    console.log(`strip-build: node shares a folder with sh or dotnet (${nodeDirs.join(', ')}): the build without node not checked`);
} else {
    fs.rmSync(path.join(project, 'obj', 'Release'), { recursive: true, force: true });
    fs.rmSync(out, { recursive: true, force: true });
    r = build({ ...process.env, PATH: pathDirs.filter((d) => !nodeDirs.includes(d)).join(path.delimiter) });
    check('without node: the build fails with MSB3073 for the node command, which exited with code 127', r.status !== 0
        && r.output.split('\n').some((l) => l.includes('MSB3073') && l.includes('node ') && l.includes('exited with code 127'))
        && !fs.existsSync(path.join(out, 'P.dll')), r.output.slice(-2000));
}

console.log(`strip-build: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
