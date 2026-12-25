// tools/strip-scripts.targets and tools/strip.js in a real dotnet build: a throwaway console project in a plugin's
// folder in a temp folder (outside the repository, so none of its Directory.Build files apply) imports temp copies of
// both, embeds two scripts beside a style sheet, and prints its own resources.
// - Each script is embedded as strip() gives it (a byte order mark left out first), under its usual name; the style
//   sheet byte for byte.
// - An edit to a script, whatever the file's date, or to strip.js is in the next build; one with nothing changed keeps
//   the stripped files and the stripped resources; dotnet clean removes the stripped files.
// - A script written in parts is embedded whole, again after an edit to a part alone; a part nothing includes stops the
//   build.
// - A warning node would print on stderr while stripping neither fails the build nor shows in it.
// - From a clean obj/, without node on the path, the build fails with MSB3073 for the node command (exit code 127)
//   rather than embed a script with its comments.
// - A script outside the project's folder, or two that share a manifest name, stop the build, and so do one named .JS,
//   in UTF-16 or that tools/check-served.js doesn't check, with strip.js's reason at build.sh's verbosity.
// - strip.js alone stops on a Node.js without buffer.isUtf8, naming the version it needs.
// - strip.js alone refuses each script check-served doesn't check (in bin/, obj/ or node_modules/, named .JS, outside a
//   plugin's Jellyfin.Plugin.*/ folder or one without a build.yaml, a link or under one) and strips a listed one, also
//   through a link to the folder holding tools/.
// - The repository's own Directory.Build.targets has the step strip a plugin project's scripts, and no other
//   project's (projects in a scratch folder under its obj/).
// Needs dotnet (skipped without it). Run: node tools/tests/strip-build.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { strip } = require('../strip');

// A $ in its path, which sh would read in a command line.
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'strip-build-test-$x-'));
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
// A plugin's folder (a build.yaml in it, beside tools/) holding its project, as tools/strip.js strips only the scripts
// tools/check-served.js checks.
const pluginDir = path.join(scratch, 'Plug');
fs.mkdirSync(pluginDir);
fs.writeFileSync(path.join(pluginDir, 'build.yaml'), 'name: "P"\n');
const project = path.join(pluginDir, 'Jellyfin.Plugin.P');
const web = path.join(project, 'Web');
const csproj = path.join(project, 'P.csproj');
fs.mkdirSync(web, { recursive: true });
fs.writeFileSync(csproj, `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <OutputType>Exe</OutputType>
    <RootNamespace>Jellyfin.Plugin.P</RootNamespace>
    <ImplicitUsings>disable</ImplicitUsings>
    <UseAppHost>false</UseAppHost>
    <!-- So a second item of a script's file may be included (NETSDK1022 otherwise). -->
    <EnableDefaultEmbeddedResourceItems>false</EnableDefaultEmbeddedResourceItems>
  </PropertyGroup>
  <ItemGroup>
    <EmbeddedResource Include="Web\\a.js" />
    <EmbeddedResource Include="Web\\b.js" />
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
    // Not null: the name is one of the assembly's own resources.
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
check('two scripts: each embedded as strip() gives it, its byte order mark left out, under its usual name',
    got[NAME_A] === strip(A.slice(1)) && got[NAME_B] === strip(B), got);
check('...each stripped, not as written', got[NAME_A] !== undefined
    && !got[NAME_A].includes('// why') && got[NAME_B] === 'var b = 2;', got);
check('a style sheet beside them: byte for byte', got[NAME_C] === C, got);
check('no other resource', Object.keys(got).length === 3, Object.keys(got));

// Nothing changed: the stripped file isn't written again (nothing is newer for the compiler), the files and resources stay stripped.
const first = mtime(strippedA);
r = build();
check('a build with nothing changed: the stripped file kept, not written again', r.status === 0 && first !== null
    && mtime(strippedA) === first, { status: r.status, first, now: mtime(strippedA) });
got = resources();
check('...and the resource still stripped', got[NAME_A] === strip(A.slice(1)), got);

// An edit to a script: the next build embeds it, stripped.
const A2 = A.replace('var a = 1;', 'var a = 3;');
fs.writeFileSync(path.join(web, 'a.js'), A2);
r = build();
got = resources();
check('an edit to a script: the next build embeds the new text, stripped', r.status === 0
    && got[NAME_A] === strip(A2.slice(1)), got);

// A script put back as it was, its date with it (older than the stripped file's), as some editors and archives do.
fs.writeFileSync(path.join(web, 'a.js'), A);
fs.utimesSync(path.join(web, 'a.js'), 1, 1);
r = build();
got = resources();
check('an older script put in place of a newer one: the next build embeds it', r.status === 0 && got[NAME_A] === strip(A.slice(1)), got);

// An edit to strip.js: the next build strips by it.
const stripJs = fs.readFileSync(path.join(tools, 'strip.js'), 'utf8');
fs.writeFileSync(path.join(tools, 'strip.js'), stripJs.replace('const text = strip(whole(input).text);', "const text = 'var edited;';"));
r = build();
got = resources();
check('an edit to strip.js: the next build strips by it', r.status === 0 && got[NAME_A] === 'var edited;', got);
fs.writeFileSync(path.join(tools, 'strip.js'), stripJs);

// A warning node prints on stderr while stripping (here from a module preloaded through NODE_OPTIONS) leaves the build
// alone: only strip.js's own errors fail it.
fs.writeFileSync(path.join(scratch, 'warn.js'), "process.emitWarning('a warning');\n");
fs.appendFileSync(path.join(web, 'a.js'), 'var warned;\n');
const unwarned = mtime(strippedA);
r = build({ ...process.env, NODE_OPTIONS: `--require ${path.join(scratch, 'warn.js')}` });
check('a warning from node while stripping: the build passes, strips, and shows no warning', r.status === 0
    && mtime(strippedA) !== unwarned && !/warning/i.test(r.output.replace(/\b0 Warning\(s\)/, '')),
    r.output.slice(-2000));

// A script written in parts (whole() in strip.js): embedded whole, and again after an edit to a part alone, or a part
// added that nothing includes.
fs.mkdirSync(path.join(web, 'b', 'deep'), { recursive: true });
fs.writeFileSync(path.join(web, 'b', 'deep', 'p.js'), '// why\nvar p = 1;\n');
fs.writeFileSync(path.join(web, 'b.js'), '(function () {\n    // @include b/deep/p.js\n})();\n');
r = build();
got = resources();
check('a script cut into parts: embedded whole, stripped, its parts not embedded', r.status === 0
    && got[NAME_B] === '(function () {\nvar p = 1;\n})();' && Object.keys(got).length === 3, { output: r.output.slice(-800), got });
fs.writeFileSync(path.join(web, 'b', 'deep', 'p.js'), '// why\nvar p = 2;\n');
r = build();
got = resources();
check('an edit to a part alone: the next build embeds it', r.status === 0 && got[NAME_B] === '(function () {\nvar p = 2;\n})();',
    { output: r.output.slice(-800), got });
fs.renameSync(path.join(web, 'b', 'deep', 'p.js'), path.join(scratch, 'p.js'));
r = build();
check('a part gone while its line stays: the build stops', r.status !== 0
    && r.output.includes('line 2 includes b/deep/p.js, which isn\'t a .js file in the folder b/ beside it'), r.output.slice(-800));
fs.renameSync(path.join(scratch, 'p.js'), path.join(web, 'b', 'deep', 'p.js'));
fs.writeFileSync(path.join(web, 'b', 'q.js'), 'var q;\n');
r = build();
check('a part no line includes: the build stops, naming it', r.status !== 0
    && r.output.includes('b.js: no line includes its part b/q.js'), r.output.slice(-800));
r = spawnSync(process.execPath, [path.join(tools, 'strip.js')], { encoding: 'utf8',
    env: { ...process.env, STRIP_IN: path.join(web, 'b', 'q.js'), STRIP_OUT: path.join(scratch, 'part.out') } });
check('a part by itself: strip.js refuses it, and writes nothing', r.status === 1 && r.stderr.includes('no part of another script')
    && !fs.existsSync(path.join(scratch, 'part.out')), r);
fs.rmSync(path.join(web, 'b'), { recursive: true });
fs.writeFileSync(path.join(web, 'b.js'), B);
r = build();
check('the script in one file again: the build passes', r.status === 0 && resources()[NAME_B] === strip(B), r.output.slice(-800));

// strip.js run alone on <file>, writing beside the scratch folder's own files.
const stripRun = (file, env = {}) => spawnSync(process.execPath, [path.join(tools, 'strip.js')], { encoding: 'utf8',
    env: { ...process.env, ...env, STRIP_IN: file, STRIP_OUT: path.join(scratch, 'run.out') } });
const noOutput = () => fs.readdirSync(scratch).every((f) => !f.startsWith('run.out'));

// A script that isn't UTF-8 (UTF-16, with its byte order mark): strip.js stops, writing nothing.
fs.writeFileSync(path.join(web, 'utf16.js'), Buffer.from('\uFEFFvar a;\n', 'utf16le'));
let run = stripRun(path.join(web, 'utf16.js'));
check('a script in UTF-16: strip.js stops, saying so, and writes nothing', run.status === 1 && run.stderr.includes(": not UTF-8")
    && noOutput(), run);
fs.rmSync(path.join(web, 'utf16.js'));

// A Node.js without buffer.isUtf8 (before 18.14, or 19.4 in 19; here one with it taken out, by a module preloaded
// through NODE_OPTIONS): strip.js stops, naming the version it needs, and writes nothing.
fs.writeFileSync(path.join(scratch, 'old-node.js'), "delete require('buffer').isUtf8;\n");
run = stripRun(path.join(web, 'b.js'), { NODE_OPTIONS: `--require ${path.join(scratch, 'old-node.js')}` });
check('a Node.js without buffer.isUtf8: strip.js stops, naming the version it needs, and writes nothing', run.status === 2
    && run.stderr === `tools/strip.js : error : needs Node.js 18.14 or later, 19.4 or later in 19 (for buffer.isUtf8): this is ${process.version}\n`
    && noOutput(), run);

// What tools/check-served.js doesn't check (scripts() of a plugin's folder): strip.js refuses it, writing nothing.
// Each file holds a script that strips as any other would.
const another = path.join(scratch, 'elsewhere');
// Each case, and whether its file is written there (a link's is made below).
const refused = [
    ['in bin/', path.join(web, 'bin', 'x.js')], ['in obj/', path.join(web, 'obj', 'x.js')],
    ['in node_modules/', path.join(web, 'node_modules', 'x.js')], ['in an obj/ deeper down', path.join(web, 'deep', 'obj', 'x.js')],
    ['named .JS', path.join(web, 'd.JS')], ['in a test project', path.join(pluginDir, 'tests', 'js', 'x.js')],
    ['in the plugin\'s folder, outside Jellyfin.Plugin.*/', path.join(pluginDir, 'x.js')],
    ['in a folder with no build.yaml', path.join(another, 'Jellyfin.Plugin.Q', 'x.js')],
    ['outside any plugin\'s folder', path.join(scratch, 'x.js')], ['that is a link', path.join(web, 'linked.js'), 'link'],
    ['under a linked folder', path.join(web, 'linked', 'x.js'), 'link'],
];
for (const [, file, link] of refused) {
    if (!link) {
        fs.mkdirSync(path.dirname(file), { recursive: true });
        fs.writeFileSync(file, B);
    }
}
fs.mkdirSync(path.join(scratch, 'real'));
fs.writeFileSync(path.join(scratch, 'real', 'x.js'), B);
fs.symlinkSync(path.join(web, 'b.js'), path.join(web, 'linked.js'));
fs.symlinkSync(path.join(scratch, 'real'), path.join(web, 'linked'));
for (const [what, file] of refused) {
    run = stripRun(file);
    check(`a script ${what}: strip.js refuses it, saying why, and writes nothing`, run.status === 1
        && run.stderr === `tools/strip.js : error : ${file} isn't a script tools/check-served.js checks (a .js file under a `
            + 'plugin\'s Jellyfin.Plugin.*/ folder, outside bin/, obj/ and node_modules/, no part of another '
            + 'script, found walking no link)\n'
        && noOutput(), run);
}
// ...and a listed one, matched as the same file on disk rather than by name (as a filesystem that ignores case finds
// it under a name written in another case, which MSBuild's path keeps): by its path as written, through a link to the
// scratch folder, and through a linked folder that is a listed one.
const alias = path.join(os.tmpdir(), `${path.basename(scratch)}-alias`);
fs.symlinkSync(scratch, alias);
process.on('exit', () => fs.rmSync(alias, { force: true }));
fs.symlinkSync(web, path.join(project, 'WebAlias'));
for (const [what, file] of [['as written', path.join(web, 'b.js')],
    ['through a link to the folder holding tools/', path.join(alias, 'Plug', 'Jellyfin.Plugin.P', 'Web', 'b.js')],
    ['through a linked folder that is a listed one', path.join(project, 'WebAlias', 'b.js')]]) {
    run = stripRun(file);
    check(`a listed script, ${what}: strip.js strips it`, run.status === 0
        && fs.readFileSync(path.join(scratch, 'run.out'), 'utf8') === strip(B), run);
    fs.rmSync(path.join(scratch, 'run.out'), { force: true });
}

r = dotnet(['clean', '-c', 'Release', '-nologo', '-v', 'quiet', '-o', out]);
check('dotnet clean: the stripped files go', r.status === 0 && (!fs.existsSync(stripped) || fs.readdirSync(stripped).length === 0),
    fs.existsSync(stripped) ? fs.readdirSync(stripped) : 'no folder');

// From a clean obj/, without node: every folder on the path but those holding node, and a folder of links to the sh
// those held (MSBuild runs Exec through sh, found on the path).
const nodeDirs = pathDirs.filter((d) => which('node', [d]));
const links = path.join(scratch, 'links');
fs.mkdirSync(links);
fs.symlinkSync(path.join(which('sh', pathDirs), 'sh'), path.join(links, 'sh'));
fs.rmSync(path.join(project, 'obj', 'Release'), { recursive: true, force: true });
fs.rmSync(out, { recursive: true, force: true });
r = build({ ...process.env, PATH: [links, ...pathDirs.filter((d) => !nodeDirs.includes(d))].join(path.delimiter) });
check('without node: the build fails with MSB3073 for the node command, which exited with code 127', r.status !== 0
    && r.output.split('\n').some((l) => l.includes('MSB3073') && l.includes('node ') && l.includes('exited with code 127'))
    && !fs.existsSync(path.join(out, 'P.dll')), r.output.slice(-2000));

// What a plugin may not embed: a script outside the project's folder, two resources of one manifest name (a language's
// copy is named as the script it translates), each in one build whose error names every one, and what strip.js refuses.
const asItWas = fs.readFileSync(csproj, 'utf8');
// A sibling folder whose name is the project's and a zero-width space, which a comparison by culture can ignore.
const sibling = `${project}\u200b`;
fs.mkdirSync(sibling);
for (const [file, text] of [[path.join(web, 'a.de.js'), A], [path.join(web, 'd.JS'), B], [path.join(scratch, 'outside.js'), B],
    [path.join(sibling, 'e.js'), B], [path.join(web, 'u.js'), Buffer.from('\uFEFFvar u;\n', 'utf16le')]]) {
    fs.writeFileSync(file, text);
}
for (const [what, items, says] of [
    ['two scripts outside the project\'s folder', ['..\\outside.js', `..\\${path.basename(sibling)}\\e.js`]
        .map((file) => `<EmbeddedResource Include="${file}" />`),
        // Both, in any order (MSBuild's batches set it).
        /^(?=.*embeds .*\.\..outside\.js)(?=.*embeds .*\.\..Jellyfin\.Plugin\.P\u200b.e\.js).* from outside its folder/m],
    ['a language\'s copy beside its script, and one script twice, once under a name of its own',
        ['<EmbeddedResource Include="Web\\a.de.js" />', '<EmbeddedResource Include="Web\\b.js" LogicalName="b.again.js" />'],
        /^(?=.*embeds .*Jellyfin\.Plugin\.P\.Web\.a\.js)(?=.*embeds .*Jellyfin\.Plugin\.P\.Web\.b\.js).* \(names compared ignoring case\):/m],
    // What strip.js says shows at build.sh's verbosity (quiet), which hides what a command prints but its errors.
    ['a script in UTF-16', ['<EmbeddedResource Include="Web\\u.js" />'], /strip\.js : error : \S*Web.u\.js: not UTF-8/],
    ['a script named .JS', ['<EmbeddedResource Include="Web\\d.JS" />'],
        /strip\.js : error : \S*Web.d\.JS isn't a script tools\/check-served\.js checks/],
    ['a script tools/check-served.js doesn\'t check', ['<EmbeddedResource Include="Web\\node_modules\\x.js" />'],
        /strip\.js : error : \S*Web.node_modules.x\.js isn't a script tools\/check-served\.js checks/],
]) {
    fs.writeFileSync(csproj, asItWas.replace('  </ItemGroup>', `${items.map((i) => `    ${i}\n`).join('')}  </ItemGroup>`));
    r = build();
    check(`embedded, ${what}: the build stops, naming each`, r.status !== 0 && says.test(r.output), r.output.slice(-2000));
}
fs.writeFileSync(csproj, asItWas.replace(/<EmbeddedResource Include="[^"]*\.js" *\/>/g, ''));
r = build();
got = resources();
check('a project that embeds no script builds', r.status === 0 && Object.keys(got).join() === NAME_C, { output: r.output.slice(-800), got });
fs.writeFileSync(csproj, asItWas);

// The repository's own Directory.Build.targets: in scratch folders under its obj/ (ignored by git), where its
// Directory.Build files apply, a plugin's project and another's run the step alone, the resources named first (no
// build; a target it lacks is MSB4057, as the other project does). strip.js is given the plugin's script, and refuses
// it for being under obj/.
const rootObj = path.join(__dirname, '..', '..', 'obj');
const madeRootObj = !fs.existsSync(rootObj);
fs.mkdirSync(rootObj, { recursive: true });
const inRepo = fs.mkdtempSync(path.join(rootObj, 'strip-build-test-'));
process.on('exit', () => {
    fs.rmSync(inRepo, { recursive: true, force: true });
    // The repository's obj/ too, when this made it (rmdirSync leaves it when anything else is in it).
    if (madeRootObj) try { fs.rmdirSync(rootObj); } catch { /* not empty */ }
});
for (const [name, strips] of [['Jellyfin.Plugin.Strip', true], ['Tests', false]]) {
    const file = path.join(inRepo, name, `${name}.csproj`);
    fs.mkdirSync(path.dirname(file));
    fs.writeFileSync(path.join(path.dirname(file), 'x.js'), B);
    fs.writeFileSync(file, '<Project Sdk="Microsoft.NET.Sdk"><PropertyGroup><TargetFramework>net10.0</TargetFramework></PropertyGroup>'
        + '<ItemGroup><EmbeddedResource Include="x.js" /></ItemGroup></Project>\n');
    r = dotnet(['msbuild', file, '-nologo', '-v:q', '-t:PrepareResourceNames;_ScriptsToStrip']);
    check(`the repository's Directory.Build.targets, a project named ${name}: ${strips ? 'its script goes to strip.js' : 'without the step'}`,
        (strips ? /strip\.js : error : \S*x\.js isn't a script tools\/check-served\.js checks/ : /MSB4057/).test(r.output), r.output);
}

console.log(`strip-build: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
