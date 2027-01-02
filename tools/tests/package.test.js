// tools/package.py, on small made-up repositories: plugin folders with a build.yaml and a stand-in DLL, and a
// manifest.json. Needs Python 3, nothing else. Run: node tools/tests/package.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'package-test-'));
process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));
const TOOL = fs.readFileSync(path.join(__dirname, '..', 'package.py'));

let pass = 0, fail = 0;
function check(name, ok, detail) {
    if (ok) { pass++; } else { fail++; console.log('FAIL', name, detail); }
}

const write = (file, text) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); };
const REPO = 'owner/plugins';
let repos = 0;

// A repository of plugins, each { version, listed }: listed is the version manifest.json already has, with a
// checksum that matches the build ('same') or not ('other'); no listed, a version never released.
function repository(plugins) {
    const root = path.join(scratch, 'repo-' + repos++);
    write(path.join(root, 'tools', 'package.py'), TOOL);
    const manifest = [];
    Object.entries(plugins).forEach(([folder, p], i) => {
        const guid = `00000000-0000-0000-0000-00000000000${i}`, dll = `Jellyfin.Plugin.${folder}.dll`;
        write(path.join(root, folder, 'build.yaml'), [
            `name: "${folder}"`, `guid: "${guid}"`, `version: "${p.version}"`, 'targetAbi: "10.11.0.0"',
            'framework: "net10.0"', 'owner: "o"', 'overview: "x"', 'description: "x"', 'category: "General"',
            'artifacts:', `  - "${dll}"`, `changelog: "${p.version}: a change"`, ''].join('\n'));
        write(path.join(root, folder, `Jellyfin.Plugin.${folder}`, 'bin', 'Release', 'net10.0', dll), folder + p.version);
        if (p.listed) {
            manifest.push({ guid, name: folder, versions: [{ version: p.version, checksum: '0'.repeat(32),
                timestamp: '2026-01-01T00:00:00Z', sourceUrl: `https://github.com/${REPO}/releases/download/x/y.zip` }] });
        }
    });
    write(path.join(root, 'manifest.json'), JSON.stringify(manifest));
    if (Object.values(plugins).some(p => p.listed === 'same')) {
        // The listed checksum is the build's own: package once to learn it.
        const zips = run(root, []);
        const md5s = Object.fromEntries([...zips.stdout.matchAll(/artifacts\/(\w+)_\S+\.zip\s+md5 (\w+)/g)].map(m => [m[1], m[2]]));
        manifest.forEach(entry => {
            if (plugins[entry.name].listed === 'same') entry.versions[0].checksum = md5s[entry.name.toLowerCase()];
        });
        write(path.join(root, 'manifest.json'), JSON.stringify(manifest));
    }
    return root;
}
function run(root, args) {
    return spawnSync('python3', [path.join(root, 'tools', 'package.py'), ...args], { cwd: root, encoding: 'utf8' });
}
const listed = (root, name) => JSON.parse(fs.readFileSync(path.join(root, 'manifest.json'), 'utf8'))
    .find(p => p.name === name)?.versions ?? [];
const versions = (root, name) => listed(root, name).map(v => v.version);

// ---- Which versions --manifest refuses

{
    // The plugin released has a new version; another plugin's code changed after its own release, as it does until it
    // sets its next version.
    const root = repository({ Alpha: { version: '1.1.0.0' }, Beta: { version: '2.0.0.0', listed: 'other' } });
    const r = run(root, ['--manifest']);
    check('another plugin CHANGED: the release goes on, exit 0', r.status === 0, r.status + ' ' + r.stderr);
    check('another plugin CHANGED: the new version is listed', versions(root, 'Alpha').join() === '1.1.0.0', versions(root, 'Alpha'));
    check('another plugin CHANGED: its listed version keeps its checksum', listed(root, 'Beta')[0].checksum === '0'.repeat(32));
    check('another plugin CHANGED: a warning on stderr, as not released', /^WARNING: not released/m.test(r.stderr) && /Beta 2\.0\.0\.0/.test(r.stderr), r.stderr);
    check('another plugin CHANGED: the release to create is printed', /Release to create: alpha-1\.1\.0\.0/.test(r.stdout), r.stdout);
    check('its command makes a pre-release, and not on main', /gh release create .* --target <full head SHA> .* --prerelease$/m.test(r.stdout), r.stdout);
}
{
    // No version is new: the change was meant to be released and its version wasn't bumped.
    const root = repository({ Alpha: { version: '1.0.0.0', listed: 'other' }, Beta: { version: '2.0.0.0', listed: 'same' } });
    const r = run(root, ['--manifest']);
    check('CHANGED and nothing new (a forgotten bump): refused, exit 1', r.status === 1, r.status);
    check('CHANGED and nothing new: says to bump the version', /Alpha 1\.0\.0\.0/.test(r.stderr) && /Bump the version/.test(r.stderr), r.stderr);
}
{
    // A refused run writes nothing: run again after the bump, and the manifest is the one before.
    const root = repository({ Alpha: { version: '1.0.0.0', listed: 'other' } });
    const before = fs.readFileSync(path.join(root, 'manifest.json'), 'utf8');
    const r = run(root, ['--manifest']);
    check('refused: manifest.json left as it was', r.status === 1 && fs.readFileSync(path.join(root, 'manifest.json'), 'utf8') === before, r.status);
}
{
    const root = repository({ Alpha: { version: '1.0.0.0', listed: 'other' } });
    const r = run(root, ['--manifest', '--replace']);
    check('--replace: a CHANGED version takes the new build, exit 0', r.status === 0 && /Release to create: alpha-1\.0\.0\.0/.test(r.stdout), r.status + ' ' + r.stdout + r.stderr);
}
{
    const root = repository({ Alpha: { version: '1.0.0.0', listed: 'same' } });
    const r = run(root, ['--manifest']);
    check('everything unchanged: exit 0, no new versions', r.status === 0 && /no new versions/.test(r.stdout), r.status + ' ' + r.stdout);
}
{
    const root = repository({ Alpha: { version: '1.0.0.0', listed: 'other' } });
    const r = run(root, []);
    check('without --manifest: CHANGED is only reported, exit 0', r.status === 0 && /\(CHANGED\)/.test(r.stdout), r.status + ' ' + r.stdout);
}

// ---- --release: the plugins this run releases, named

{
    // Spelled as a path: still the folder, so its forgotten bump is refused.
    const root = repository({ Alpha: { version: '1.0.0.0', listed: 'other' }, Beta: { version: '2.1.0.0' } });
    const r = run(root, ['--manifest', '--release', './Alpha']);
    check('--release ./Alpha: the folder Alpha, its forgotten bump refused', r.status === 1 && /Alpha 1\.0\.0\.0/.test(r.stderr), r.status + ' ' + r.stderr);
}
{
    // --replace is for the plugin released: another plugin's listed version may be published.
    const root = repository({ Alpha: { version: '1.1.0.0', listed: 'other' }, Beta: { version: '2.0.0.0', listed: 'other' } });
    const r = run(root, ['--manifest', '--release', 'Alpha', '--replace']);
    check('--release with --replace: the named plugin takes the new build', r.status === 0 && /Release to create: alpha-1\.1\.0\.0/.test(r.stdout), r.status + ' ' + r.stdout + r.stderr);
    check('--release with --replace: another plugin keeps its listed checksum, only warned of',
        listed(root, 'Beta')[0].checksum === '0'.repeat(32) && !/beta-2\.0\.0\.0/.test(r.stdout) && /^WARNING/m.test(r.stderr), r.stdout + r.stderr);
}
{
    const root = repository({ Alpha: { version: '1.1.0.0' }, Beta: { version: '2.0.0.0', listed: 'other' } });
    const r = run(root, ['--manifest']);
    check('no --release: the warning points to it', /--release <Folder>/.test(r.stderr), r.stderr);
}

{
    // Two plugins released together, one bump forgotten: the guess would take Beta's change as another plugin's.
    const root = repository({ Alpha: { version: '1.1.0.0' }, Beta: { version: '2.0.0.0', listed: 'other' } });
    const before = fs.readFileSync(path.join(root, 'manifest.json'), 'utf8');
    const r = run(root, ['--manifest', '--release', 'Alpha', '--release', 'Beta']);
    check('--release, one of them CHANGED: refused, exit 1', r.status === 1 && /Beta 2\.0\.0\.0/.test(r.stderr) && /Bump the version/.test(r.stderr), r.status + ' ' + r.stderr);
    check('--release, one of them CHANGED: manifest.json left as it was', fs.readFileSync(path.join(root, 'manifest.json'), 'utf8') === before);
}
{
    const root = repository({ Alpha: { version: '1.1.0.0' }, Beta: { version: '2.0.0.0', listed: 'other' } });
    const r = run(root, ['--manifest', '--release', 'Alpha']);
    check('--release, another plugin CHANGED: released with a warning, exit 0',
        r.status === 0 && versions(root, 'Alpha').join() === '1.1.0.0' && /^WARNING: not released/m.test(r.stderr) && /Beta 2\.0\.0\.0/.test(r.stderr), r.status + ' ' + r.stderr);
}
{
    // Nothing else is new: without --release that is a forgotten bump; named, Beta's change is another plugin's.
    const root = repository({ Alpha: { version: '1.1.0.0' }, Beta: { version: '2.0.0.0', listed: 'other' }, Gamma: { version: '3.0.0.0', listed: 'same' } });
    const r = run(root, ['--manifest', '--release', 'Alpha']);
    check('--release: the named plugin new, the others unchanged or CHANGED: exit 0', r.status === 0, r.status + ' ' + r.stderr);
}
{
    const root = repository({ Alpha: { version: '1.0.0.0', listed: 'same' } });
    const r = run(root, ['--manifest', '--release', 'Alpha']);
    check('--release, the plugin unchanged under its listed version: refused, exit 1', r.status === 1 && /already listed/.test(r.stderr), r.status + ' ' + r.stderr);
}
{
    const root = repository({ Alpha: { version: '1.1.0.0' } });
    const missing = run(root, ['--manifest', '--release', 'Nope']), bare = run(root, ['--release', 'Alpha']);
    check('--release of no plugin folder: refused', missing.status !== 0 && /no plugin folder/.test(missing.stderr), missing.stderr);
    for (const name of ['alpha', 'Alpha/x', '../Alpha']) {
        const r = run(root, ['--manifest', '--release', name]);
        check(`--release ${name}: not a plugin folder's own name, refused`, r.status !== 0 && /no plugin folder/.test(r.stderr), r.status + ' ' + r.stderr);
    }
    check('--release without --manifest: refused', bare.status !== 0 && /add --manifest/.test(bare.stderr), bare.stderr);
}

console.log(`${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
