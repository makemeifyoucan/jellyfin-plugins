#!/usr/bin/env python3
"""Packages each plugin's Release build as artifacts/<plugin>_<version>.zip (the DLL and a meta.json) and prints the
MD5 checksums Jellyfin checks. A plugin is any top-level folder with a build.yaml; its project is the folder named
after the DLL in build.yaml's artifacts (DogEar/Jellyfin.Plugin.DogEar).

With --manifest it also records new versions in manifest.json, the plugin repository Jellyfin reads. Every plugin
version is its own GitHub release, tagged <plugin>-<version> (for example dogear-0.5.0.0), with the zip as its only
asset; for each new version the script writes the release notes next to the zip and prints the release to create.
The GitHub repository is the one manifest.json already points at, or --repo OWNER/NAME. Older versions stay listed.

The zips are reproducible: an unchanged version rebuilds to the same bytes and checksum (the DLL is deterministic, and
the zip's dates come from the version's timestamp). A listed version whose build no longer matches its checksum is
refused, since a published zip can't change under the same version number: bump the version, or, if that version was
never published, pass --replace. --release <Folder> names the plugins this run releases: one of them changed under its
listed version, or not changed at all, is refused, and another plugin's changed version is only warned of, as not
released (a plugin changes after its release until it sets its next version). Without --release, a changed version is
refused when no version is new, and only warned of when one is. Standard library only."""
import argparse, datetime, hashlib, json, pathlib, re, sys, urllib.parse, zipfile

ROOT = pathlib.Path(__file__).resolve().parent.parent
MANIFEST = ROOT / 'manifest.json'


def read_build_yaml(path):
    """The small subset of YAML build.yaml uses: key: "value", key: > (folded lines), and a list of "- item"."""
    data, key, folded, items = {}, None, [], None
    def close():
        if key and folded:
            data[key] = ' '.join(folded)
        elif key and items is not None:
            data[key] = items
    for line in path.read_text().splitlines():
        if line.startswith((' ', '\t')) and key:
            s = line.strip()
            if s.startswith('- ') and not folded:
                items = (items or []) + [s[2:].strip().strip('"')]
            elif s:
                folded.append(s)
            continue
        close()
        key, folded, items = None, [], None
        m = re.match(r'^(\w+):\s*(.*)$', line)
        if not m:
            continue
        k, v = m.group(1), m.group(2).strip()
        if v in ('>', '|', ''):
            key, items = k, ([] if v == '' else None)
        else:
            data[k] = v.strip('"')
    close()
    return data


def latest_entry(changelog, version):
    """The current version's line of the changelog (entries start with "<version>: ")."""
    m = re.search(re.escape(version) + r':\s*(.*?)(?=\s(?:\w+ )?\d+\.\d+\.\d+\.\d+: |$)', changelog)
    return m.group(1).strip() if m else changelog


def version_key(v):
    return tuple(int(x) for x in v.split('.'))


def listed(manifest, guid, version):
    entry = next((p for p in manifest if p['guid'] == guid), None)
    return next((v for v in entry['versions'] if v['version'] == version), None) if entry else None


def repo_from(manifest):
    for p in manifest:
        for v in p.get('versions', []):
            m = re.match(r'https://github\.com/([^/]+/[^/]+)/releases/download/', v.get('sourceUrl', ''))
            if m:
                return m.group(1)
    return None


def image_url(repo, folder, y):
    """The plugin's picture on Jellyfin's plugin pages: build.yaml's image (a 16:9 PNG in the plugin's folder, drawn by
    tools/plugin-images.js), served from the main branch, where Jellyfin reads manifest.json too. Jellyfin shows it in
    the Catalog and saves it next to the plugin when it installs one from the repository, so the zips don't carry it
    (and a picture can change without a new version). Empty without one."""
    image = y.get('image', '')
    if not image:
        return ''
    if not (ROOT / folder / image).is_file():
        raise SystemExit(f'{folder}/build.yaml names the image {image}, which is missing')
    return f'https://raw.githubusercontent.com/{repo}/main/' + urllib.parse.quote(f'{folder}/{image}')


def package(folder, y, timestamp):
    """Writes the zip; the same inputs always give the same bytes."""
    version, dll_name = y['version'], y['artifacts'][0]
    dll = ROOT / folder / pathlib.Path(dll_name).stem / 'bin' / 'Release' / y.get('framework', 'net10.0') / dll_name
    if not dll.exists():
        raise SystemExit(f'{dll.relative_to(ROOT)} is missing: build first')
    changelog = latest_entry(y.get('changelog', ''), version)
    meta = {'category': y['category'], 'changelog': changelog, 'description': y['description'], 'guid': y['guid'],
            'name': y['name'], 'overview': y['overview'], 'owner': y['owner'], 'targetAbi': y['targetAbi'],
            'timestamp': timestamp, 'version': version, 'status': 'Active', 'autoUpdate': False, 'imagePath': '',
            'assemblies': []}
    when = datetime.datetime.strptime(timestamp, '%Y-%m-%dT%H:%M:%SZ').timetuple()[:6]
    zip_path = ROOT / 'artifacts' / f'{folder.lower()}_{version}.zip'
    with zipfile.ZipFile(zip_path, 'w') as z:
        for name, data in ((dll_name, dll.read_bytes()), ('meta.json', (json.dumps(meta, indent=2, ensure_ascii=True) + '\n').encode())):
            info = zipfile.ZipInfo(name, date_time=when)
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o644 << 16
            z.writestr(info, data)
    return zip_path, changelog, hashlib.md5(zip_path.read_bytes()).hexdigest()


def main():
    ap = argparse.ArgumentParser(description=__doc__.split('\n\n')[0])
    ap.add_argument('--manifest', action='store_true', help='record new versions in manifest.json')
    ap.add_argument('--repo', help='GitHub OWNER/NAME of this repository (implies --manifest)')
    ap.add_argument('--replace', action='store_true', help='let a listed version that was never published take the new build')
    ap.add_argument('--plugin', action='append', default=[], help='only this plugin folder (repeatable); not with --manifest')
    ap.add_argument('--release', action='append', default=[], help='with --manifest: a plugin folder this run releases (repeatable)')
    args = ap.parse_args()
    update = args.manifest or bool(args.repo)
    if update and args.plugin:
        raise SystemExit('--manifest packages every plugin together (the final check before a release): leave out --plugin')
    if args.release and not update:
        raise SystemExit('--release names a plugin that --manifest releases: add --manifest')
    # Each name as the folder itself (./DogEar is DogEar), since it is matched by name below: one that isn't a plugin
    # folder's exact name would match nothing and skip its checks.
    folders = {yaml.parent.name for yaml in ROOT.glob('*/build.yaml')}
    for i, folder in enumerate(args.release):
        parts = pathlib.PurePath(folder).parts
        if len(parts) != 1 or parts[0] not in folders:
            raise SystemExit(f'--release {folder}: no plugin folder (one with a build.yaml)')
        args.release[i] = parts[0]
    (ROOT / 'artifacts').mkdir(exist_ok=True)
    manifest = json.loads(MANIFEST.read_text()) if MANIFEST.exists() else []
    now = datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%SZ')
    repo = args.repo or repo_from(manifest)
    if update and not repo:
        raise SystemExit('manifest.json names no GitHub repository yet: pass --repo OWNER/NAME')

    new, refused, unchanged = [], {}, []
    for yaml in sorted(ROOT.glob('*/build.yaml')):
        if args.plugin and yaml.parent.name not in args.plugin:
            continue
        folder, y = yaml.parent.name, read_build_yaml(yaml)
        old = listed(manifest, y['guid'], y['version'])
        zip_path, changelog, md5 = package(folder, y, old['timestamp'] if old else now)
        state = 'new' if old is None else 'unchanged' if old['checksum'] == md5 else 'CHANGED'
        print(f'{zip_path.relative_to(ROOT)}  md5 {md5}  ({state})')
        if state == 'unchanged':
            unchanged.append(folder)
        if not update or state == 'unchanged':
            continue
        # With --release, --replace is for the plugins it names: another plugin's listed version may be published.
        if state == 'CHANGED' and not (args.replace and (not args.release or folder in args.release)):
            refused[folder] = f"{y['name']} {y['version']}: the build no longer matches the listed checksum {old['checksum']}"
            continue
        tag = f"{folder.lower()}-{y['version']}"
        version = {'version': y['version'], 'changelog': changelog, 'targetAbi': y['targetAbi'],
                   'sourceUrl': f'https://github.com/{repo}/releases/download/{tag}/{zip_path.name}',
                   'checksum': md5, 'timestamp': old['timestamp'] if old else now}
        entry = next((p for p in manifest if p['guid'] == y['guid']), None)
        if entry is None:
            entry = {'guid': y['guid'], 'versions': []}
            manifest.append(entry)
        entry.update(name=y['name'], description=y['description'], overview=y['overview'], owner=y['owner'],
                     category=y['category'], imageUrl=image_url(repo, folder, y))
        entry['versions'] = sorted([version] + [v for v in entry['versions'] if v['version'] != y['version']],
                                   key=lambda v: version_key(v['version']), reverse=True)
        notes = zip_path.with_name(f'{tag}.notes.md')
        notes.write_text(changelog + '\n')
        new.append((tag, f"{y['name']} {y['version']}", zip_path, notes))

    # A version meant for release that wasn't bumped: the plugins --release names, or without it, any changed one when
    # nothing is new. Stopped before manifest.json is written, so the run after the bump starts from the same manifest.
    meant = [refused[f] for f in args.release if f in refused] if args.release else [] if new else list(refused.values())
    meant += [f'{f}: its version is already listed, unchanged: nothing to release' for f in args.release if f in unchanged]
    if meant:
        print('\n'.join(meant) + '\nBump the version in build.yaml and the csproj; if that version was never published, run again with --replace.', file=sys.stderr)
        sys.exit(1)

    images = []
    if update:
        # Pictures belong to the plugin, not a version: kept current for every plugin, released or not.
        for yaml in sorted(ROOT.glob('*/build.yaml')):
            folder, y = yaml.parent.name, read_build_yaml(yaml)
            entry = next((p for p in manifest if p['guid'] == y['guid']), None)
            url = image_url(repo, folder, y)
            if entry is not None and entry.get('imageUrl', '') != url:
                entry['imageUrl'] = url
                images.append(y['name'])
        MANIFEST.write_text(json.dumps(manifest, indent=2, ensure_ascii=False) + '\n')
        for tag, title, zip_path, notes in new:
            print(f'Release to create: {tag}\n  gh release create {tag} {zip_path.relative_to(ROOT)} --repo {repo} '
                  f'--target <full head SHA> --title "{title}" --notes-file {notes.relative_to(ROOT)} --prerelease')
        if images:
            print('manifest.json: new picture for ' + ', '.join(images) + ' (shown once it is on the main branch)')
        if not new and not images:
            print('manifest.json: no new versions')
    if refused:
        # Another plugin's code changes after its release until it sets its next version (CLAUDE.md, Releasing): this run
        # releases the new versions, and that plugin's listed version stays as it is. Without --release, which plugins the
        # run means to release isn't known, so a bump forgotten beside another plugin's new version lands here too: on
        # stderr, last.
        print('WARNING: not released, changed since its release (expected until its next version is set; if one of these '
              'was meant for this release, bump its version). Its zip in artifacts/ is not the published one:\n  '
              + '\n  '.join(refused.values())
              + ('' if args.release else '\n(--release <Folder>, naming the plugins released, refuses a bump forgotten in one of them.)'),
              file=sys.stderr)


if __name__ == '__main__':
    main()
