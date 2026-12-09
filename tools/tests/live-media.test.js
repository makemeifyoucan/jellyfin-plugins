// tools/live-media.py --files-only: the files each set makes, what's in them, and a rerun making nothing; the server's
// side (libraries, the scan, Live TV, items.json) is checked live. Needs Python 3 and ffmpeg (ffprobe): without them it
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

if (spawnSync('ffprobe', ['-version']).status !== 0 || spawnSync('python3', ['--version']).status !== 0) {
    console.log('live-media: skipped (needs python3 and ffmpeg)');
    process.exit(0);
}

let dirs = 0;
function run(args, dir) {
    dir = dir || path.join(scratch, 'live-' + dirs++);
    const r = spawnSync('python3', [TOOL, ...args], { env: { ...process.env, JELLYFIN_LIVE_DIR: dir }, encoding: 'utf8' });
    return { dir, media: path.join(dir, 'media'), status: r.status, out: r.stdout + r.stderr };
}
const list = (root) => fs.existsSync(root)
    ? fs.readdirSync(root, { recursive: true }).filter((f) => fs.statSync(path.join(root, f)).isFile()).sort() : [];
const probe = (file, ...args) => JSON.parse(spawnSync('ffprobe', ['-v', 'error', '-of', 'json', ...args, file],
    { encoding: 'utf8' }).stdout);

// ---- Every set, made once ----

const all = run(['--files-only', '--sets', 'movies,shows,music,books,livetv']);
check('every set: exits 0', all.status === 0, all.out);
check('movies: the four films, three posters and Alpha\'s subtitle', JSON.stringify(list(path.join(all.media, 'movies'))) === JSON.stringify([
    'Alpha (2020)/Alpha (2020).en.srt', 'Alpha (2020)/Alpha (2020).mp4', 'Alpha (2020)/poster.jpg',
    'Bravo (2021)/Bravo (2021).mp4', 'Bravo (2021)/poster.jpg', 'Charlie (2022)/Charlie (2022).mp4', 'Charlie (2022)/poster.jpg',
    'Delta (2023)/Delta (2023).mkv']), list(path.join(all.media, 'movies')));
check('shows: six episodes of Season 01', JSON.stringify(list(path.join(all.media, 'shows'))) === JSON.stringify(
    [1, 2, 3, 4, 5, 6].map((e) => `Test Show (2022)/Season 01/Test Show (2022) - S01E0${e}.mp4`)), list(path.join(all.media, 'shows')));
check('music: four tracks, numbered 1 to 4', JSON.stringify(list(path.join(all.media, 'music'))) === JSON.stringify(
    ['01 - Test Track', '02 - Track One', '03 - Track Two', '04 - Track Three'].map((t) => `Test Artist/Test Album/${t}.mp3`)),
    list(path.join(all.media, 'music')));
check('books: the titles DogEar\'s live check finds', JSON.stringify(list(path.join(all.media, 'books'))) === JSON.stringify([
    'Live Author/Live Book/Live Book.m4b', 'Live Author/Long Book/01 Part One.mp3', 'Live Author/Long Book/02 Part Two.mp3',
    'Live Author/Multi Book/01 First.mp3', 'Live Author/Multi Book/02 Second.mp3']), list(path.join(all.media, 'books')));
check('livetv: the M3U and the guide', JSON.stringify(list(path.join(all.media, 'livetv'))) === JSON.stringify(['channels.m3u', 'guide.xml']),
    list(path.join(all.media, 'livetv')));
check('no part-made file is left behind', list(all.media).every((f) => !path.basename(f).startsWith('.')), list(all.media));

// ---- What's in them ----

const delta = probe(path.join(all.media, 'movies/Delta (2023)/Delta (2023).mkv'), '-show_streams', '-show_format');
const audio = delta.streams.filter((s) => s.codec_type === 'audio');
check('Delta: h264 video and two audio tracks, English and French', delta.streams[0].codec_name === 'h264' && audio.length === 2
    && audio[0].tags.language === 'eng' && audio[1].tags.language === 'fre', delta.streams.map((s) => [s.codec_type, s.tags]));
check('Delta: about 60 s', Math.abs(Number(delta.format.duration) - 60) < 1, delta.format.duration);
const alpha = probe(path.join(all.media, 'movies/Alpha (2020)/Alpha (2020).mp4'), '-show_format');
check('Alpha: about 20 s', Math.abs(Number(alpha.format.duration) - 20) < 1, alpha.format.duration);
const episode = probe(path.join(all.media, 'shows/Test Show (2022)/Season 01/Test Show (2022) - S01E03.mp4'), '-show_format');
check('an episode: about 8 s', Math.abs(Number(episode.format.duration) - 8) < 1, episode.format.duration);

const book = probe(path.join(all.media, 'books/Live Author/Live Book/Live Book.m4b'), '-show_chapters', '-show_format');
check('Live Book: three chapters, at 0, 20 and 45 s, the last "Afterword"',
    JSON.stringify(book.chapters.map((c) => [Number(c.start_time), c.tags.title])) === JSON.stringify([[0, 'Chapter 1'], [20, 'Chapter 2'], [45, 'Afterword']]),
    book.chapters);
check('Live Book: an mp4 file, titled', book.format.format_name.includes('mp4') && book.format.tags.title === 'Live Book', book.format);
const part = probe(path.join(all.media, 'books/Live Author/Long Book/02 Part Two.mp3'), '-show_format');
check('Long Book, part two: 165 s, tagged as the book\'s second track', Math.abs(Number(part.format.duration) - 165) < 1
    && part.format.tags.album === 'Long Book' && part.format.tags.track === '2' && part.format.tags.artist === 'Live Author', part.format);
const track = probe(path.join(all.media, 'music/Test Artist/Test Album/01 - Test Track.mp3'), '-show_format');
check('Test Track: 180 s, with its album artist', Math.abs(Number(track.format.duration) - 180) < 1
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
    Math.abs(Number(probe(path.join(all.media, 'music/Test Artist/Test Album/03 - Track Two.mp3'), '-show_format').format.duration) - 40) < 1
    && !fs.existsSync(path.join(all.media, 'music/Test Artist/Test Album/.part-03 - Track Two.mp3')));

// ---- The sets chosen ----

const defaults = run(['--files-only']);
check('no --sets: movies, shows, music and books, without Live TV', defaults.status === 0
    && JSON.stringify(fs.readdirSync(defaults.media).sort()) === JSON.stringify(['books', 'movies', 'music', 'shows']), defaults.out);
const one = run(['--files-only', '--sets', 'shows']);
check('--sets shows: that set alone', one.status === 0 && JSON.stringify(fs.readdirSync(one.media)) === JSON.stringify(['shows']), one.out);
const bad = run(['--files-only', '--sets', 'movies,video']);
check('an unknown set: refused (exit 2), naming it, and nothing made', bad.status === 2 && /unknown video/.test(bad.out)
    && !fs.existsSync(bad.media), bad.out);
const none = run(['--files-only', '--sets', ',']);
check('no set at all: refused (exit 2)', none.status === 2 && /none given/.test(none.out), none.out);

console.log(`live-media: ${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
