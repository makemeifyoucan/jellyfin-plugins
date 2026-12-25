// tools/check-embedded.js and tools/resources.cs, on a throwaway plugin folder whose DLL is built once, by dotnet, with
// resources written here; each case then changes the scripts beside it, or takes them away. Needs dotnet (skipped
// without it). Run: node tools/tests/check-embedded.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const tool = path.join(__dirname, '..', 'check-embedded.js');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'embedded-test-'));
process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));
for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => process.exit(130));

let pass = 0, fail = 0;
function check(name, ok, detail) {
    if (ok) { pass++; } else { fail++; console.log('FAIL', name, detail === undefined ? '' : JSON.stringify(detail)); }
}
if (spawnSync('dotnet', ['--version']).status !== 0) {
    console.log('check-embedded: 0 passed, 0 failed (dotnet missing: nothing built)');
    process.exit(0);
}

const project = path.join(scratch, 'Plug', 'Jellyfin.Plugin.P');
const write = (file, text) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, text);
};
const run = (folder = 'Plug') => {
    const r = spawnSync(process.execPath, [tool, ...(folder ? [folder] : [])], { cwd: scratch, encoding: 'utf8' });
    return { status: r.status, lines: r.stdout.trim().split('\n').filter(Boolean), err: r.stderr };
};

// One case that can't be checked: exit 2, and what stderr says.
function refused(name, folder, says) {
    const r = run(folder);
    check(name, r.status === 2 && r.err.includes(says), r);
}
refused('no folder given: exit 2, the usage', null, 'usage: node tools/check-embedded.js');
write(path.join(scratch, 'Other', 'readme.txt'), '');
refused('a folder without a build.yaml: exit 2', 'Other', 'no plugin folder Other');
write(path.join(scratch, 'Plug', 'build.yaml'), 'name: "P"\n');

// The DLL: two scripts as the build strips them, one in a folder of its own, beside a style sheet.
const A = '\uFEFF/*\n * a map\n */\n(function () {\n    // why\n    var a = \'é\';\n})();\n';
const A_STRIPPED = '(function () {\nvar a = \'é\';\n})();';
// Stripped once from '/* 1 */' then this text; this text itself, as a script, would lose its first line too.
const B_STRIPPED = '/* 2 */\nvar b;';
const B = '/* 1 */\n' + B_STRIPPED;
write(path.join(project, 'Program.cs'), 'System.Console.WriteLine();\n');
write(path.join(project, 'res', 'a.txt'), A_STRIPPED);
write(path.join(project, 'res', 'b.txt'), B_STRIPPED);
write(path.join(project, 'res', 'c.txt'), '/* a style sheet */\n  p { color: red; }\n');
// One under its own path, so MSBuild names it: a folder's name made an identifier (my-lib is my_lib, 3rd is _3rd). It
// holds nothing to strip.
write(path.join(project, 'Web', 'my-lib', '3rd', '1-e.js'), 'var e;');
write(path.join(project, 'Jellyfin.Plugin.P.csproj'), `<Project Sdk="Microsoft.NET.Sdk">
  <PropertyGroup>
    <TargetFramework>net10.0</TargetFramework>
    <OutputType>Exe</OutputType>
    <UseAppHost>false</UseAppHost>
  </PropertyGroup>
  <ItemGroup>
    <EmbeddedResource Include="res/a.txt" LogicalName="Jellyfin.Plugin.P.Web.a.js" />
    <EmbeddedResource Include="res/b.txt" LogicalName="Jellyfin.Plugin.P.Web.sub.b.js" />
    <EmbeddedResource Include="Web/my-lib/3rd/1-e.js" />
    <EmbeddedResource Include="res/c.txt" LogicalName="Jellyfin.Plugin.P.Web.c.css" />
  </ItemGroup>
</Project>
`);
const [a, b] = [path.join(project, 'Web', 'a.js'), path.join(project, 'Web', 'sub', 'b.js')];
write(a, A);
write(b, B);
refused('a plugin not built: exit 2, naming the DLL', 'Plug',
    'Plug/Jellyfin.Plugin.P/bin/Release/net10.0/Jellyfin.Plugin.P.dll is missing: build first');
const built = spawnSync('dotnet', ['build', '-c', 'Release', '-nologo', '-v', 'quiet'], { cwd: project, encoding: 'utf8' });
check('the throwaway plugin builds', built.status === 0, (built.stdout + built.stderr).slice(-2000));

// One case: the scripts as given, what the tool then prints, and its exit code.
function found(name, status, expected) {
    const r = run();
    check(name, r.status === status && JSON.stringify(r.lines) === JSON.stringify(expected), r);
}
found('each script held stripped, one with a byte order mark, two in folders: exit 0; the style sheet left alone', 0,
    ['embedded: 3 scripts, stripped as tools/strip.js leaves them']);

// What git leaves of a project's folder once it is renamed: its build output, no project.
write(path.join(scratch, 'Plug', 'Jellyfin.Plugin.Old', 'obj', 'project.assets.json'), '{}');
found('a folder an old project left, with no .csproj in it: passed over, as build.sh does', 0,
    ['embedded: 3 scripts, stripped as tools/strip.js leaves them']);

write(a, A.replace('var a', 'var x'));
found('a script edited since the build: a finding', 1, ['Plug/Jellyfin.Plugin.P/Web/a.js: the DLL holds 34 bytes that aren\'t the 34 '
    + 'tools/strip.js leaves of it (a DLL older than the script, or a build that didn\'t strip it?)', 'embedded: 1 found']);
write(a, A);

write(a, A.replace("    // why\n    var a = 'é';", '    // @include a/p.js'));
write(path.join(project, 'Web', 'a', 'p.js'), "// why\nvar a = 'é';\n");
found('a script cut into parts since the build, the same whole: exit 0, no part counted', 0,
    ['embedded: 3 scripts, stripped as tools/strip.js leaves them']);
fs.rmSync(path.join(project, 'Web', 'a'), { recursive: true });
write(a, A);

write(path.join(project, 'Web', 'd.js'), 'var d;\n');
found('a script the DLL doesn\'t hold: a finding', 1, ['Plug/Jellyfin.Plugin.P/Web/d.js: the DLL holds no resource '
    + 'Jellyfin.Plugin.P.Web.d.js', 'embedded: 1 found']);
fs.rmSync(path.join(project, 'Web', 'd.js'));

fs.rmSync(a);
found('a .js resource that is none of the project\'s scripts: a finding', 1, ['Plug/Jellyfin.Plugin.P/bin/Release/net10.0/Jellyfin.Plugin.P.dll: '
    + 'its resource Jellyfin.Plugin.P.Web.a.js is none of the project\'s scripts, so nothing holds it to the strip rule', 'embedded: 1 found']);
write(a, A);

fs.writeFileSync(path.join(project, 'bin', 'Release', 'net10.0', 'Jellyfin.Plugin.P.dll'), 'not a DLL');
refused('a file that is no DLL: exit 2, tools/resources.cs named', 'Plug', "tools/resources.cs can't read");

console.log(`check-embedded: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
