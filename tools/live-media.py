#!/usr/bin/env python3
# Test media for the live checks: short files made with ffmpeg under $JELLYFIN_LIVE_DIR/media, a library for each set
# on the server tools/live-server.sh runs, a wait for the scan, and a map of the items' ids for probes to read.
#
#   ./tools/live-media.py                      movies, shows, music and books
#   ./tools/live-media.py --sets movies,livetv
#   ./tools/live-media.py --files-only         the files alone, no server
#
# With a server, in the same check as its start, inside the build lock (CLAUDE.md, The lock):
#   flock -o "$(tools/lock-path.sh)" bash -c \
#       'trap "./tools/live-server.sh stop" EXIT; ./tools/live-server.sh && ./tools/live-media.py && <the checks>'
#
# Run it again at any time: it makes only the files that are missing, adds only the libraries that are missing, and
# scans only when a library lacks a file or lists one that is gone. A missing file another live folder beside this one
# already has (the stable server's /tmp/jellyfin-live, or a development build's /tmp/jellyfin-live-<build>:
# live-server.sh's names) is hard-linked from there instead of made again, so a new build's folder takes seconds; a
# file is matched by its path, so after changing how one is made, remove it from every jellyfin-live* folder. The
# names and folders stay the same from run to run, and Jellyfin's item ids follow the path, so they do too.
# $JELLYFIN_LIVE_DIR/media/items.json maps each item's path under media/ (a Live TV channel's is livetv/<its name>) to
# its { "Id", "Name", "Type" }, for every set on the server.
#
# The sets, and what they are for:
# - movies: Alpha, Bravo and Charlie (2020-2022), 20 s mp4s with a poster, for home rows, resume and cards; Alpha has
#   an external English subtitle. Delta (2023), 60 s of mkv with two audio tracks (English, French): Direct Play gives
#   way to a transcode, and an audio change makes a new stream.
# - shows: Test Show (2022), Season 01, six 8 s episodes: episode ends, Next Up, several episodes in a row.
# - music: Test Artist, Test Album: Test Track (180 s) and Tracks One to Three (40 s each), numbered 1 to 4.
# - books: DogEar's live check (DogEar/tools/live-player.js) finds them by title. Live Author: Long Book (two 165 s
#   MP3s), Multi Book (two 60 s MP3s) and Live Book (one 60 s .m4b with chapters at 0, 20 and 45 s, the last titled
#   "Afterword").
# - livetv (only when named): 24 channels from an M3U tuner and an XMLTV guide of 40 programmes each, from 3 hours ago,
#   rewritten on every run so the guide always has programmes on both sides of now; then Jellyfin's guide refresh.
#
# JELLYFIN_LIVE_DIR (default /tmp/jellyfin-live) and JELLYFIN_LIVE_PASSWORD (default "live-test"), as live-server.sh.
import argparse
import concurrent.futures
import datetime
import json
import os
import pathlib
import shutil
import subprocess
import time
import urllib.error
import urllib.parse
import urllib.request

# Absolute: Jellyfin reads a library's path from its own working folder, and its items' paths are compared with these.
DIR = pathlib.Path(os.environ.get('JELLYFIN_LIVE_DIR', '/tmp/jellyfin-live')).resolve()
MEDIA = DIR / 'media'
PASSWORD = os.environ.get('JELLYFIN_LIVE_PASSWORD', 'live-test')
BASE = 'http://127.0.0.1:8096'
AUTH = 'MediaBrowser Client="live-media", Device="container", DeviceId="jellyfin-plugins-media", Version="1.0"'
LIBRARIES = {'movies': ('Movies', 'movies'), 'shows': ('Shows', 'tvshows'), 'music': ('Music', 'music'),
             'books': ('Books', 'books')}
DEFAULT_SETS = list(LIBRARIES)
SETS = [*LIBRARIES, 'livetv']
MEDIA_SUFFIXES = {'.mp4', '.mkv', '.mp3', '.m4b'}
CHANNELS = 24


# ==== The files =======================================================================================================

# -nostdin: several run at once, and each would otherwise read the terminal (a "q" typed there ends an encode early).
def ffmpeg(*args):
    return ['ffmpeg', '-nostdin', '-loglevel', 'error', '-y', *args]


def tone(hz, seconds):
    return ['-f', 'lavfi', '-i', f'sine=frequency={hz}:sample_rate=22050:duration={seconds}']


def tags(**values):
    return [arg for key, value in values.items() for arg in ('-metadata', f'{key}={value}')]


def video(size, rate, seconds, hz):
    return ['-f', 'lavfi', '-i', f'testsrc=size={size}:rate={rate}:duration={seconds}', *tone(hz, seconds)]


H264 = ['-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac']


def text(*lines):
    return '\n'.join(lines) + '\n'


# Each set's files: (path under media/<set>/, how to make it). A list is ffmpeg's arguments ahead of its output; a
# string is the file's text; a function writes the file itself.
def movie_files():
    out = []
    for i, title in enumerate(['Alpha (2020)', 'Bravo (2021)', 'Charlie (2022)']):
        out.append((f'{title}/{title}.mp4', ffmpeg(*video('320x240', 10, 20, 440 + 110 * i), *H264)))
        out.append((f'{title}/poster.jpg', ffmpeg('-f', 'lavfi', '-i', f'color=c=0x{0x335577 + 0x101000 * i:06x}:size=400x600',
                                                   '-frames:v', '1')))
    out.append(('Alpha (2020)/Alpha (2020).en.srt', text('1', '00:00:01,000 --> 00:00:19,000', 'Hello subtitles', '')))
    out.append(('Delta (2023)/Delta (2023).mkv', ffmpeg(
        *video('640x360', 25, 60, 440), *tone(660, 60), '-map', '0', '-map', '1', '-map', '2', *H264,
        '-metadata:s:a:0', 'language=eng', '-metadata:s:a:0', 'title=English',
        '-metadata:s:a:1', 'language=fre', '-metadata:s:a:1', 'title=French')))
    return out


def show_files():
    return [(f'Test Show (2022)/Season 01/Test Show (2022) - S01E0{e}.mp4',
             ffmpeg(*video('640x360', 24, 8, 400 + 50 * e), *H264, '-shortest')) for e in range(1, 7)]


def music_files():
    album = dict(artist='Test Artist', album_artist='Test Artist', album='Test Album')
    tracks = [('Test Track', 180, 440)] + [(f'Track {t}', 40, 300 + 100 * i) for i, t in enumerate(['One', 'Two', 'Three'], 1)]
    return [(f'Test Artist/Test Album/0{n} - {title}.mp3',
             ffmpeg(*tone(hz, seconds), '-ac', '2', '-b:a', '64k', *tags(title=title, track=n, **album)))
            for n, (title, seconds, hz) in enumerate(tracks, 1)]


def book_part(book, n, title, seconds, hz):
    return (f'Live Author/{book}/0{n} {title}.mp3', ffmpeg(*tone(hz, seconds), '-ac', '1', '-b:a', '32k', *tags(
        title=title, album=book, artist='Live Author', album_artist='Live Author', track=n)))


# Live Book: one file with chapters, from an ffmetadata file beside it (ffmpeg doesn't know .m4b: -f mp4).
def live_book(path):
    meta = path.with_name('.chapters-' + path.name + '.txt')
    lines = [';FFMETADATA1', 'title=Live Book', 'artist=Live Author', 'album_artist=Live Author', 'album=Live Book']
    for start, end, title in [(0, 20000, 'Chapter 1'), (20000, 45000, 'Chapter 2'), (45000, 60000, 'Afterword')]:
        lines += ['[CHAPTER]', 'TIMEBASE=1/1000', f'START={start}', f'END={end}', f'title={title}']
    meta.write_text(text(*lines))
    try:
        run(ffmpeg(*tone(500, 60), '-i', str(meta), '-map', '0', '-map_metadata', '1', '-map_chapters', '1',
                   '-ac', '1', '-c:a', 'aac', '-b:a', '32k', '-f', 'mp4', str(path)))
    finally:
        meta.unlink(missing_ok=True)


def book_files():
    return [book_part('Long Book', 1, 'Part One', 165, 330), book_part('Long Book', 2, 'Part Two', 165, 440),
            book_part('Multi Book', 1, 'First', 60, 550), book_part('Multi Book', 2, 'Second', 60, 660),
            ('Live Author/Live Book/Live Book.m4b', live_book)]


def livetv_files():
    lines = ['#EXTM3U']
    for n in range(1, CHANNELS + 1):
        lines += [f'#EXTINF:-1 tvg-id="ch{n}" tvg-chno="{n}" tvg-name="Channel {n}",Channel {n}', f'{BASE}/none{n}.ts']
    return [('channels.m3u', text(*lines))]


FILES = {'movies': movie_files, 'shows': show_files, 'music': music_files, 'books': book_files, 'livetv': livetv_files}


def stamp(t):
    return t.strftime('%Y%m%d%H%M%S +0000')


# Rewritten on every run: programmes of 30 or 60 minutes from 3 hours ago, in UTC with +0000 (other offsets have left
# the guide empty around now). Jellyfin reads it afresh when the guide is added, and otherwise once its own copy is an
# hour old (XmlTvListingsProvider.cs:71): either way, a guide that runs from 3 hours back to over a day ahead.
def guide_xml():
    start = datetime.datetime.now(datetime.timezone.utc).replace(minute=0, second=0, microsecond=0) - datetime.timedelta(hours=3)
    lines = ['<?xml version="1.0" encoding="UTF-8"?>', '<tv generator-info-name="live-media">']
    lines += [f'  <channel id="ch{n}"><display-name>Channel {n}</display-name></channel>' for n in range(1, CHANNELS + 1)]
    for n in range(1, CHANNELS + 1):
        t = start
        for p in range(1, 41):
            end = t + datetime.timedelta(minutes=30 if (n + p) % 3 else 60)
            lines.append(f'  <programme start="{stamp(t)}" stop="{stamp(end)}" channel="ch{n}">'
                         f'<title>Programme {p} on {n}</title><desc>A programme for the guide.</desc></programme>')
            t = end
    lines.append('</tv>')
    write_atomically(MEDIA / 'livetv' / 'guide.xml', text(*lines))


def run(cmd):
    result = subprocess.run(cmd, capture_output=True, text=True)
    if result.returncode:
        raise SystemExit(f'ffmpeg failed ({result.returncode}): {" ".join(cmd)}\n{result.stderr.strip()}')


# Made under a hidden name in the same folder (Jellyfin skips those) and then renamed, so a run cut short leaves no
# half-made file that the next run would take as done.
def write_atomically(path, make):
    path.parent.mkdir(parents=True, exist_ok=True)
    part = path.with_name('.part-' + path.name)
    try:
        if isinstance(make, str):
            part.write_text(make)
        elif callable(make):
            make(part)
        else:
            run(make + [str(part)])
        os.replace(part, path)
    finally:
        part.unlink(missing_ok=True)


# A missing file from one of the other live folders (the jellyfin-live* folders beside this one), hard-linked: each
# was made by this script, under the same name, and only ever appears whole (write_atomically). Returns the folder it
# came from, or None.
def link_from_other(path, others):
    rel = path.relative_to(MEDIA)
    for other in others:
        source = other / 'media' / rel
        if source.is_file():
            path.parent.mkdir(parents=True, exist_ok=True)
            try:
                os.link(source, path)
                return other
            except OSError:  # another file system, or the file came meanwhile: made or kept as usual
                break
    return None


# The sets' missing files, linked from another live folder where it has them (above), and the rest made side by side
# (each ffmpeg run is short and mostly start-up, and libx264 adds threads of its own, so a few at a time: the CPUs this
# process may use, at most 4); returns each set's paths made, and the folder each link came from. The first failure
# cancels the runs still waiting.
def make_sets(names):
    others = [other for other in sorted(DIR.parent.glob('jellyfin-live*')) if other != DIR]
    links, jobs = {name: [] for name in names}, []
    for name, path, make in [(name, MEDIA / name / rel, make) for name in names for rel, make in FILES[name]()]:
        if path.exists():
            continue
        source = link_from_other(path, others)
        if source:
            links[name].append(source)
        else:
            jobs.append((name, path, make))
    cpus = len(os.sched_getaffinity(0)) if hasattr(os, 'sched_getaffinity') else os.cpu_count() or 1  # Linux has it
    pool = concurrent.futures.ThreadPoolExecutor(min(4, cpus))
    futures = [pool.submit(write_atomically, path, make) for _, path, make in jobs]
    try:
        concurrent.futures.wait(futures, return_when=concurrent.futures.FIRST_EXCEPTION)
        for future in futures:
            if future.done():
                future.result()
    finally:
        pool.shutdown(cancel_futures=True)
    if 'livetv' in names:
        guide_xml()
    return {name: [path for n, path, _ in jobs if n == name] for name in names}, links


# ==== The server ======================================================================================================

def call(method, path, token=None, body=None):
    headers = {'Authorization': AUTH + (f', Token="{token}"' if token else '')}
    data = None
    if body is not None:
        data = json.dumps(body).encode()
        headers['Content-Type'] = 'application/json'
    req = urllib.request.Request(BASE + path, data=data, method=method, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=60) as res:
            answer = res.read()
    except urllib.error.HTTPError as e:
        raise SystemExit(f'{method} {path}: HTTP {e.code} {e.read().decode(errors="replace")[:300]}')
    except urllib.error.URLError as e:
        raise SystemExit(f'{method} {path}: {e.reason} (is ./tools/live-server.sh running?)')
    return json.loads(answer) if answer.strip() else None


def sign_in():
    return call('POST', '/Users/AuthenticateByName', body={'Username': 'admin', 'Pw': PASSWORD})['AccessToken']


def wait(what, done, timeout=120, step=2):
    deadline = time.monotonic() + timeout
    while True:
        result = done()
        if result:
            return result
        if time.monotonic() > deadline:
            raise SystemExit(f'{what}: not done after {timeout} s')
        time.sleep(step)


def folders(token):
    return {f['Name']: f for f in call('GET', '/Library/VirtualFolders', token)}


def items(token, parent):
    q = urllib.parse.urlencode({'ParentId': parent, 'Recursive': 'true', 'Fields': 'Path,MediaStreams'})
    return call('GET', f'/Items?{q}', token)['Items']


# The library's media files that Jellyfin has as items (the library's own folder, and an album's or a series', aren't).
def scanned(token, parent):
    return {i['Path']: i for i in items(token, parent) if pathlib.PurePath(i.get('Path') or '').suffix in MEDIA_SUFFIXES}


# Now as UTC text to the microsecond, as Jellyfin's times compare (it writes seven digits of a second: compare [:26]).
def utc_text():
    return datetime.datetime.now(datetime.timezone.utc).strftime('%Y-%m-%dT%H:%M:%S.%f')


# A scheduled task (by its key), run, and waited for until a run that started after this request has completed.
# Jellyfin ignores a request to run a task while it runs (one it queued itself, a guide refresh when the tuner or the
# guide was added, say, reading the guide as it was) and answers 204 all the same (ScheduledTaskWorker.ExecuteInternal,
# ScheduledTaskWorker.cs:304), and adding the guide cancels a run the tuner's addition started (CancelIfRunningAndQueue,
# ListingsManager.cs:81): so the request is made again whenever the task is idle without such a run. Jellyfin runs on
# this container's clock. A run that fails three times stops with its error.
def run_task(token, key, what, timeout=180):
    task = next((t for t in call('GET', '/ScheduledTasks', token) if t.get('Key') == key), None)
    if not task:
        raise SystemExit(f'{what}: Jellyfin lists no scheduled task {key}')
    asked, failed = utc_text(), {}

    def done():
        state = call('GET', f'/ScheduledTasks/{task["Id"]}', token)
        if state['State'] != 'Idle':
            return False
        last = state.get('LastExecutionResult') or {}
        if (last.get('StartTimeUtc') or '')[:26] >= asked:
            if last.get('Status') == 'Completed':
                return True
            if last.get('Status') == 'Failed':
                failed[last['StartTimeUtc']] = last
                if len(failed) >= 3:
                    raise SystemExit(f'{what}: failed three times: {last.get("ErrorMessage") or "(no message)"}')
        call('POST', f'/ScheduledTasks/Running/{task["Id"]}', token)
        return False
    wait(what, done, timeout)


def media_files(name):
    return {str(p) for p in (MEDIA / name).rglob('*') if p.suffix in MEDIA_SUFFIXES and not p.name.startswith('.')}


# The sets' libraries, added when missing, then one scan of every library when any lacks a file, or still lists one a
# check removed (Jellyfin drops an item whose file is gone only in a scan). Added without their own scan: Jellyfin
# drops a library's scan while another runs, even one only finishing its post-scan tasks, so a second library added
# right after the first is never scanned (LibraryManager.StartScanInBackground, LibraryManager.cs:3939). The scan is
# waited for to its end, not only until the items exist: Jellyfin saves new items first and reads their streams,
# lengths and chapters later in the same scan.
def libraries(token, names):
    have = folders(token)
    for name in names:
        title, kind = LIBRARIES[name]
        path = str(MEDIA / name)
        if title in have and path not in have[title].get('Locations', []):
            raise SystemExit(f'library {title} exists without {path}: remove it, or use another JELLYFIN_LIVE_DIR')
        if title not in have:
            q = urllib.parse.urlencode({'name': title, 'collectionType': kind, 'refreshLibrary': 'false'})
            call('POST', f'/Library/VirtualFolders?{q}', token, {'LibraryOptions': {'PathInfos': [{'Path': path}]}})
            print(f'added library {title}')
    ids = {name: wait(f'library {LIBRARIES[name][0]}', lambda: folders(token).get(LIBRARIES[name][0], {}).get('ItemId'))
           for name in names}
    if any(media_files(name) != scanned(token, ids[name]).keys() for name in names):
        run_task(token, 'RefreshLibrary', 'the library scan')
    for name in names:
        title, want = LIBRARIES[name][0], media_files(name)
        # Only what is on disk: a scan that can't read a folder keeps its items (Folder.cs:440-444, v12.4).
        found = {path: item for path, item in scanned(token, ids[name]).items() if path in want}
        if len(found) < len(want):
            raise SystemExit(f'scan of {title}: {len(want) - len(found)} of its {len(want)} files not found')
        sidecars(token, found)
        print(f'{title}: {len(found)} files scanned')


# What an item lacks of the files beside it: a subtitle it doesn't list among its streams, a poster without its image.
def unlisted(item):
    folder = pathlib.Path(item['Path']).parent
    subtitles = {s.get('Path') for s in item.get('MediaStreams') or [] if s.get('IsExternal')}
    return [p.name for p in folder.iterdir() if not p.name.startswith('.') and (
        p.suffix == '.srt' and str(p) not in subtitles or p.name == 'poster.jpg' and 'Primary' not in (item.get('ImageTags') or {}))]


# A file beside an item it already has (Alpha's subtitle, a poster) shows only after that item's own refresh, which a
# library scan doesn't do: refreshed, and waited for until the item lists it. Decided from what Jellyfin lists, so a
# file an earlier run made (--files-only, or with the server down) counts too.
def sidecars(token, found):
    stale = {item['Id']: item['Path'] for item in found.values() if unlisted(item)}
    if not stale:
        return
    q = urllib.parse.urlencode({'MetadataRefreshMode': 'Default', 'ImageRefreshMode': 'Default'})
    for item_id in stale:
        call('POST', f'/Items/{item_id}/Refresh?{q}', token)

    def done():
        q = urllib.parse.urlencode({'Ids': ','.join(stale), 'Fields': 'Path,MediaStreams'})
        return not any(unlisted(item) for item in call('GET', f'/Items?{q}', token)['Items'])
    wait(f'the refresh of {", ".join(sorted(pathlib.PurePath(p).name for p in stale.values()))}', done)


def livetv(token):
    config = call('GET', '/System/Configuration/livetv', token)
    m3u = str(MEDIA / 'livetv' / 'channels.m3u')
    xml = str(MEDIA / 'livetv' / 'guide.xml')
    if not any(t.get('Url') == m3u for t in config.get('TunerHosts', [])):
        call('POST', '/LiveTv/TunerHosts', token, {'Type': 'm3u', 'Url': m3u, 'FriendlyName': 'Live test channels'})
        print('added the M3U tuner')
    if not any(p.get('Path') == xml for p in config.get('ListingProviders', [])):
        call('POST', '/LiveTv/ListingProviders?validateListings=false&validateLogin=false', token,
             {'Type': 'xmltv', 'Path': xml, 'EnableAllTuners': True})
        print('added the XMLTV guide')
    run_task(token, 'RefreshGuide', 'the guide refresh')
    channels = call('GET', '/LiveTv/Channels?Limit=0', token)['TotalRecordCount']
    upcoming = call('GET', '/LiveTv/Programs?HasAired=false&Limit=0', token)['TotalRecordCount']
    if channels < CHANNELS or not upcoming:
        raise SystemExit(f'Live TV: {channels} channels, {upcoming} programmes to come after the guide refresh')
    print(f'Live TV: {channels} channels, {upcoming} programmes to come')


# media/items.json: every item in this tool's libraries (whichever sets this run named), by its path under media/,
# and each Live TV channel as livetv/<its name>. An item whose file is gone is left out: a set this run didn't name may
# still list one.
def item_map(token):
    media = str(MEDIA) + '/'
    out = {}
    have = folders(token)
    for title in (title for title, _ in LIBRARIES.values() if title in have):
        for item in items(token, have[title]['ItemId']):
            if (item.get('Path') or '').startswith(media) and os.path.exists(item['Path']):
                out[item['Path'][len(media):]] = {'Id': item['Id'], 'Name': item['Name'], 'Type': item['Type']}
    for channel in call('GET', '/LiveTv/Channels', token)['Items']:
        out[f'livetv/{channel["Name"]}'] = {'Id': channel['Id'], 'Name': channel['Name'], 'Type': channel['Type']}
    path = MEDIA / 'items.json'
    write_atomically(path, json.dumps(dict(sorted(out.items())), indent=2) + '\n')
    print(f'{len(out)} items: {path}')


# ==== The run =========================================================================================================

def main():
    ap = argparse.ArgumentParser(description='Test media for the live checks (tools/live-server.sh).')
    ap.add_argument('--sets', default=','.join(DEFAULT_SETS),
                    help=f'comma-separated, of {", ".join(SETS)} (default: {",".join(DEFAULT_SETS)})')
    ap.add_argument('--files-only', action='store_true', help='make the files, and leave the server alone')
    args = ap.parse_args()
    sets = list(dict.fromkeys(s for s in args.sets.split(',') if s))
    unknown = [s for s in sets if s not in SETS]
    if unknown or not sets:
        ap.error(f'--sets: unknown {", ".join(unknown) or "(none given)"}; the sets are {", ".join(SETS)}')
    if not shutil.which('ffmpeg'):
        raise SystemExit('needs ffmpeg')

    made, links = make_sets(sets)
    for name in sets:
        sources = sorted({str(source) for source in links[name]})
        print(f'{name}: {len(made[name])} files made'
              + (f', {len(links[name])} linked from {", ".join(sources)}' if links[name] else '')
              + (', the guide rewritten' if name == 'livetv' else ''))
    if args.files_only:
        return

    token = sign_in()
    libraries(token, [name for name in sets if name in LIBRARIES])
    if 'livetv' in sets:
        livetv(token)
    item_map(token)


if __name__ == '__main__':
    main()
