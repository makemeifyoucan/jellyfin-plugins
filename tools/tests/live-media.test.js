// tools/live-media.py --files-only: the files each set makes, what's in them, and a rerun making nothing; the server's
// side (libraries, the scan, Live TV, items.json) is checked live, except for files a check removed, on a stand-in for
// the server's answers. Needs Python 3 and ffmpeg (ffprobe): without them it
// says so and passes. Run: node tools/tests/live-media.test.js
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const TOOL = path.join(__dirname, '..', 'live-media.py');
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'live-media-test-'));
process.on('exit', () => fs.rmSync(scratch, { recursive: true, force: true }));

let pass = 0, fail = 0;
function check(name, ok, detail) {
    if (ok) { pass++; } else { fail++; console.log('FAIL', name, detail === undefined ? '' : JSON.stringify(detail)); }
}

if ([['ffmpeg', '-version'], ['ffprobe', '-version'], ['python3', '--version']].some(([tool, arg]) => spawnSync(tool, [arg]).status !== 0)) {
    console.log('live-media: 0 passed, 0 failed (skipped: needs python3 and ffmpeg)');
    process.exit(0);
}

let dirs = 0;
function run(args, dir, env) {
    dir = dir || path.join(scratch, 'live-' + dirs++);
    const r = spawnSync('python3', [TOOL, ...args], { env: { ...process.env, JELLYFIN_LIVE_DIR: dir, ...env }, encoding: 'utf8' });
    return { dir, media: path.join(dir, 'media'), status: r.status, out: r.stdout + r.stderr };
}
const list = (root) => fs.existsSync(root)
    ? fs.readdirSync(root, { recursive: true }).filter((f) => fs.statSync(path.join(root, f)).isFile()).sort() : [];
const near = (probed, seconds) => Math.abs(Number(probed.format.duration) - seconds) < 1;
const probe = (file, ...args) => JSON.parse(spawnSync('ffprobe', ['-v', 'error', '-of', 'json', ...args, file],
    { encoding: 'utf8' }).stdout);

// ---- Every set, made once ----

const all = run(['--files-only', '--sets', 'movies,shows,music,books,livetv']);
check('every set: exits 0', all.status === 0, all.out);
// A set's folder holds exactly these files.
function listed(name, set, expected) {
    const found = list(path.join(all.media, set));
    check(name, JSON.stringify(found) === JSON.stringify(expected), found);
}
listed('movies: the four films, three posters and Alpha\'s subtitle', 'movies', [
    'Alpha (2020)/Alpha (2020).en.srt', 'Alpha (2020)/Alpha (2020).mp4', 'Alpha (2020)/poster.jpg',
    'Bravo (2021)/Bravo (2021).mp4', 'Bravo (2021)/poster.jpg', 'Charlie (2022)/Charlie (2022).mp4', 'Charlie (2022)/poster.jpg',
    'Delta (2023)/Delta (2023).mkv']);
listed('shows: six episodes of Season 01', 'shows', [1, 2, 3, 4, 5, 6].map((e) => `Test Show (2022)/Season 01/Test Show (2022) - S01E0${e}.mp4`));
listed('music: four tracks, numbered 1 to 4', 'music',
    ['01 - Test Track', '02 - Track One', '03 - Track Two', '04 - Track Three'].map((t) => `Test Artist/Test Album/${t}.mp3`));
listed('books: the titles DogEar\'s live check finds', 'books', [
    'Live Author/Live Book/Live Book.m4b', 'Live Author/Long Book/01 Part One.mp3', 'Live Author/Long Book/02 Part Two.mp3',
    'Live Author/Multi Book/01 First.mp3', 'Live Author/Multi Book/02 Second.mp3']);
listed('livetv: the M3U and the guide', 'livetv', ['channels.m3u', 'guide.xml']);
check('no part-made file is left behind', list(all.media).every((f) => !path.basename(f).startsWith('.')), list(all.media));

// ---- What's in them ----

const delta = probe(path.join(all.media, 'movies/Delta (2023)/Delta (2023).mkv'), '-show_streams', '-show_format');
const audio = delta.streams.filter((s) => s.codec_type === 'audio');
check('Delta: h264 video and two audio tracks, English and French', delta.streams[0].codec_name === 'h264' && audio.length === 2
    && audio[0].tags.language === 'eng' && audio[1].tags.language === 'fre', delta.streams.map((s) => [s.codec_type, s.tags]));
check('Delta: about 60 s', near(delta, 60), delta.format.duration);
const alpha = probe(path.join(all.media, 'movies/Alpha (2020)/Alpha (2020).mp4'), '-show_format');
check('Alpha: about 20 s', near(alpha, 20), alpha.format.duration);
// A poster's colour, as one averaged pixel (JPEG moves it a little).
const colour = (file) => [...spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-vf', 'scale=1:1', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-'])
    .stdout];
const posters = ['Alpha (2020)', 'Bravo (2021)', 'Charlie (2022)'].map((m) => colour(path.join(all.media, 'movies', m, 'poster.jpg')));
check('the posters: #335577, #436577 and #537577', posters.every((rgb, i) => [0x33 + 0x10 * i, 0x55 + 0x10 * i, 0x77]
    .every((want, c) => Math.abs(rgb[c] - want) <= 6)), posters);
const episode = probe(path.join(all.media, 'shows/Test Show (2022)/Season 01/Test Show (2022) - S01E03.mp4'), '-show_format');
check('an episode: about 8 s', near(episode, 8), episode.format.duration);

const book = probe(path.join(all.media, 'books/Live Author/Live Book/Live Book.m4b'), '-show_chapters', '-show_format');
check('Live Book: three chapters, at 0, 20 and 45 s, the last "Afterword"',
    JSON.stringify(book.chapters.map((c) => [Number(c.start_time), c.tags.title])) === JSON.stringify([[0, 'Chapter 1'], [20, 'Chapter 2'], [45, 'Afterword']]),
    book.chapters);
check('Live Book: an mp4 file, titled', book.format.format_name.includes('mp4') && book.format.tags.title === 'Live Book', book.format);
const part = probe(path.join(all.media, 'books/Live Author/Long Book/02 Part Two.mp3'), '-show_format');
check('Long Book, part two: 165 s, tagged as the book\'s second track', near(part, 165)
    && part.format.tags.album === 'Long Book' && part.format.tags.track === '2' && part.format.tags.artist === 'Live Author', part.format);
const track = probe(path.join(all.media, 'music/Test Artist/Test Album/01 - Test Track.mp3'), '-show_format');
check('Test Track: 180 s, with its album artist', near(track, 180)
    && track.format.tags.album_artist === 'Test Artist' && track.format.tags.track === '1', track.format);

const m3u = fs.readFileSync(path.join(all.media, 'livetv/channels.m3u'), 'utf8');
const urls = m3u.split('\n').filter((l) => l.startsWith('http'));
check('the M3U: 24 channels, each at its own URL', urls.length === 24 && new Set(urls).size === 24, urls.length);
const guide = fs.readFileSync(path.join(all.media, 'livetv/guide.xml'), 'utf8');
const starts = [...guide.matchAll(/<programme start="(\d{14}) \+0000" stop="(\d{14}) \+0000" channel="ch1"/g)]
    .map((m) => m.slice(1).map((t) => Date.UTC(+t.slice(0, 4), +t.slice(4, 6) - 1, +t.slice(6, 8), +t.slice(8, 10), +t.slice(10, 12))));
check('the guide: 40 programmes a channel, in UTC', starts.length === 40, starts.length);
check('the guide: programmes on both sides of now', starts[0][0] < Date.now() && starts[39][1] > Date.now() + 3600e3,
    [starts[0] && new Date(starts[0][0]), starts[39] && new Date(starts[39][1])]);
check('the guide: each programme starts where the one before it stops', starts.every((s, i) => !i || s[0] === starts[i - 1][1]));

// ---- A rerun ----

const before = Object.fromEntries(list(all.media).map((f) => [f, fs.statSync(path.join(all.media, f)).mtimeMs]));
const again = run(['--files-only', '--sets', 'movies,shows,music,books,livetv'], all.dir);
check('a rerun: exits 0, making nothing', again.status === 0 && /movies: 0 files made/.test(again.out) && /books: 0 files made/.test(again.out), again.out);
check('a rerun: keeps every file, but rewrites the guide', list(all.media).every((f) =>
    (f === 'livetv/guide.xml') !== (fs.statSync(path.join(all.media, f)).mtimeMs === before[f])), again.out);

// A file missing (a set grew, or one was deleted) is made again, and a half-made one left by a run cut short isn't
// taken as done.
fs.rmSync(path.join(all.media, 'movies/Alpha (2020)/Alpha (2020).en.srt'));
fs.writeFileSync(path.join(all.media, 'music/Test Artist/Test Album/.part-03 - Track Two.mp3'), 'cut short');
fs.rmSync(path.join(all.media, 'music/Test Artist/Test Album/03 - Track Two.mp3'));
const mend = run(['--files-only', '--sets', 'movies,music'], all.dir);
check('a missing file: made again, alone', mend.status === 0 && /movies: 1 files made/.test(mend.out) && /music: 1 files made/.test(mend.out), mend.out);
check('a missing track: a real 40 s MP3, and no part-made file left',
    near(probe(path.join(all.media, 'music/Test Artist/Test Album/03 - Track Two.mp3'), '-show_format'), 40)
    && !fs.existsSync(path.join(all.media, 'music/Test Artist/Test Album/.part-03 - Track Two.mp3')));

// ---- The sets chosen ----

// Run where every set is made already: the lines it prints say which sets it looked at.
const sets = (out) => [...out.matchAll(/^(\w+): \d+ files made/gm)].map((m) => m[1]);
const defaults = run(['--files-only'], all.dir);
check('no --sets: movies, shows, music and books, without Live TV', defaults.status === 0
    && JSON.stringify(sets(defaults.out)) === JSON.stringify(['movies', 'shows', 'music', 'books']), defaults.out);
fs.rmSync(path.join(all.media, 'shows/Test Show (2022)/Season 01/Test Show (2022) - S01E04.mp4'));
const one = run(['--files-only', '--sets', 'shows'], all.dir);
check('--sets shows: that set alone', one.status === 0 && JSON.stringify(sets(one.out)) === JSON.stringify(['shows'])
    && /shows: 1 files made/.test(one.out), one.out);
const bad = run(['--files-only', '--sets', 'movies,video']);
check('an unknown set: refused (exit 2), naming it, and nothing made', bad.status === 2 && /unknown video/.test(bad.out)
    && !fs.existsSync(bad.media), bad.out);
const none = run(['--files-only', '--sets', ',']);
check('no set at all: refused (exit 2)', none.status === 2 && /none given/.test(none.out), none.out);

// ---- Files made side by side ----

// Keys on the terminal don't reach ffmpeg: a "q" there would end an encode early.
const keys = path.join(scratch, 'keys');
const typed = spawnSync('python3', [TOOL, '--files-only', '--sets', 'music'],
    { input: 'q'.repeat(1000) + '\n', env: { ...process.env, JELLYFIN_LIVE_DIR: keys }, encoding: 'utf8' });
check('"q" on stdin: every track made, whole', typed.status === 0
    && near(probe(path.join(keys, 'media/music/Test Artist/Test Album/01 - Test Track.mp3'), '-show_format'), 180), typed.stderr);

const twice = run(['--files-only', '--sets', 'livetv,shows,livetv']);
check('a set named twice: made once, and reported once', twice.status === 0
    && JSON.stringify(sets(twice.out)) === JSON.stringify(['livetv', 'shows']) && /livetv: 1 files made/.test(twice.out), twice.out);

// A failing ffmpeg: a stand-in that logs each run, and fails, the first after 2 s, the second at once, the others after
// 1 s. The run stops with the second's error as it comes, not when the first is done, and the encodes still waiting
// are cancelled: the four the pool started, and the one the second's worker picks up before the cancel.
const bin = path.join(scratch, 'bin');
fs.mkdirSync(bin);
const mark = (n) => path.join(scratch, `run-${n}`);
fs.writeFileSync(path.join(bin, 'ffmpeg'), [
    '#!/bin/sh', `echo run >> "${path.join(scratch, 'ffmpeg.log')}"`,
    `if mkdir "${mark(1)}" 2>/dev/null; then sleep 2; elif mkdir "${mark(2)}" 2>/dev/null; then :; else sleep 1; fi`,
    'echo broken >&2', 'exit 1', ''].join('\n'), { mode: 0o755 });
const broken = spawnSync('python3', [TOOL, '--files-only'], {
    env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, JELLYFIN_LIVE_DIR: path.join(scratch, 'broken') }, encoding: 'utf8' });
const runs = fs.readFileSync(path.join(scratch, 'ffmpeg.log'), 'utf8').split('\n').filter(Boolean).length;
check('a failing ffmpeg: exits 1 with its error', broken.status === 1 && /ffmpeg failed \(1\)/.test(broken.stderr) && /broken/.test(broken.stderr),
    broken.stderr);
check('a failing ffmpeg: stopped at the first failure, with no more than a pool of runs and one', runs <= 5, runs);
check('a failing ffmpeg: nothing from ffmpeg kept, and nothing part-made', list(path.join(scratch, 'broken'))
    .every((f) => !/\.(mp4|mkv|mp3|m4b|jpg)$/.test(f) && !path.basename(f).startsWith('.')), list(path.join(scratch, 'broken')));

// ---- Files from another build's folder ----

// A development build's folder (tools/live-server.sh's /tmp/jellyfin-live-<build>) takes the files another live folder
// beside it already has, as hard links: the failing ffmpeg above is never run. The guide is still written afresh.
const share = path.join(scratch, 'share');
const stable = path.join(share, 'jellyfin-live');
fs.mkdirSync(stable, { recursive: true });
check('the stable folder\'s files: copied as links for the tests', spawnSync('cp', ['-al', all.media, stable]).status === 0);
const rc = path.join(share, 'jellyfin-live-13.0-rc1');
const linked = run(['--files-only', '--sets', 'movies,shows,music,books,livetv'], rc, { PATH: `${bin}:${process.env.PATH}` });
const ino = (dir, f) => fs.statSync(path.join(dir, 'media', f)).ino;
const madeHere = list(path.join(rc, 'media'));
const from = (set, n) => new RegExp(`^${set}: 0 files made, ${n} linked from ${stable}(, the guide rewritten)?$`, 'm');
check('another build\'s folder: every file linked from the stable one, no ffmpeg run', linked.status === 0
    && [['movies', 8], ['shows', 6], ['music', 4], ['books', 5], ['livetv', 1]].every(([set, n]) => from(set, n).test(linked.out)), linked.out);
check('another build\'s folder: the same files, the guide its own', JSON.stringify(madeHere) === JSON.stringify(list(all.media))
    && madeHere.every((f) => (f === 'livetv/guide.xml') !== (ino(rc, f) === ino(stable, f))), madeHere);
// What no other folder has is made; the rest comes from whichever has it.
for (const dir of [stable, rc]) fs.rmSync(path.join(dir, 'media', 'movies/Bravo (2021)/poster.jpg'));
const unstable = path.join(share, 'jellyfin-live-unstable-2026120716');
const partly = run(['--files-only', '--sets', 'movies'], unstable);
check('a file no other folder has: made, the rest linked', partly.status === 0 && /movies: 1 files made, 7 linked from /.test(partly.out)
    && fs.statSync(path.join(unstable, 'media', 'movies/Bravo (2021)/poster.jpg')).nlink === 1, partly.out);

// ---- Files a check removed ----

// A check adds books and films of its own and removes them, and Jellyfin lists them until a scan. The tool's server side
// runs on a stand-in for its calls: a list of items per library, which a scan makes that of the files on disk (all but
// the items it is told to keep, as for a folder it can't read).
const standIn = path.join(scratch, 'stand-in.py');
fs.writeFileSync(standIn, `
import importlib.util, json, pathlib, sys
spec = importlib.util.spec_from_file_location('live_media', sys.argv[1])
tool = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tool)
gone, keep, sets = json.loads(sys.argv[2]), json.loads(sys.argv[3]), json.loads(sys.argv[4])
kinds = ['movies', 'books']
ids = {tool.LIBRARIES[k][0]: k for k in kinds}
def item(path):
    return {'Id': path, 'Name': pathlib.PurePath(path).stem, 'Type': 'File', 'Path': path, 'ImageTags': {'Primary': 'x'},
            'MediaStreams': [{'IsExternal': True, 'Path': str(p)} for p in pathlib.Path(path).parent.glob('*.srt')]}
disk = {k: sorted(tool.media_files(k)) for k in kinds}
listed = {k: disk[k] + [str(tool.MEDIA / g) for g in gone if g.startswith(k + '/')] for k in kinds}
def call(method, path, token=None, body=None):
    if path == '/Library/VirtualFolders':
        return [{'Name': n, 'ItemId': k, 'Locations': [str(tool.MEDIA / k)]} for n, k in ids.items()]
    if path == '/LiveTv/Channels':
        return {'Items': []}
    query = tool.urllib.parse.parse_qs(path.partition('?')[2])
    if method == 'GET' and path.startswith('/Items?'):
        return {'Items': [item(p) for p in listed[query['ParentId'][0]]]}
    raise SystemExit(f'not expected: {method} {path}')
def run_task(token, key, what):
    print('SCAN', key)
    for k in kinds:
        listed[k] = disk[k] + [str(tool.MEDIA / g) for g in keep if g.startswith(k + '/')]
tool.call, tool.run_task = call, run_task
tool.libraries('token', sets)
tool.item_map('token')
`);
function removed(gone, { keep = [], named = ['movies', 'books'] } = {}) {
    const r = spawnSync('python3', [standIn, TOOL, JSON.stringify(gone), JSON.stringify(keep), JSON.stringify(named)],
        { env: { ...process.env, JELLYFIN_LIVE_DIR: all.dir }, encoding: 'utf8' });
    const map = path.join(all.media, 'items.json');
    const items = fs.existsSync(map) ? Object.keys(JSON.parse(fs.readFileSync(map, 'utf8'))) : [];
    fs.rmSync(map, { force: true });
    return { status: r.status, out: r.stdout + r.stderr, scans: (r.stdout.match(/^SCAN RefreshLibrary$/gm) || []).length, items };
}
const probeBook = 'books/Probe Author/Four Book/01 Four.mp3';
const nothing = removed([]);
check('nothing removed: no scan, and all nine files in the map', nothing.status === 0 && nothing.scans === 0
    && nothing.items.length === 9, nothing);
const folderGone = removed([probeBook]);
check('a listed book whose folder is gone: one scan, and it is out of the count and the map', folderGone.status === 0
    && folderGone.scans === 1 && /^Books: 5 files scanned$/m.test(folderGone.out) && folderGone.items.length === 9, folderGone);
const fileGone = removed(['movies/Alpha (2020)/Gone.mp4']);
check('a listed film gone from a folder still there: one scan, and it is out of the count and the map', fileGone.status === 0
    && fileGone.scans === 1 && /^Movies: 4 files scanned$/m.test(fileGone.out) && fileGone.items.length === 9, fileGone);
const kept = removed([probeBook], { keep: [probeBook] });
check('a gone book the scan keeps: left out, and the run goes on', kept.status === 0 && kept.scans === 1
    && /^Books: 5 files scanned$/m.test(kept.out) && kept.items.length === 9, kept);
const unnamed = removed([probeBook], { named: ['movies'] });
check('a gone book in a set not named: no scan, and out of the map', unnamed.status === 0 && unnamed.scans === 0
    && unnamed.items.length === 9, unnamed);

console.log(`live-media: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
