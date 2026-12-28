'use strict';
// A film through a restart, in the real Jellyfin tools/live-server.sh started (Restart/PlaybackThroughRestart.cs, Restart/WaitForStart.cs):
// - a film played in the browser, sent as it is, doesn't hold the restart up (Jellyfin alone is back after 33 s), and
//   plays on through it without standing still;
// - how to play an item, asked as Jellyfin starts, waits for its answer; another request gets Jellyfin's 503;
// - so does the page script, asked as a page opened just then asks for it;
// - the log says that the film's connection was ended.
// It makes a film of its own once, 5 minutes at 8 Mbit/s: a shorter one is sent whole before the restart.
// From the repository root, inside the build lock (CLAUDE.md The lock: live-server.sh starts a server only there):
//   flock -o "$(tools/lock-path.sh)" bash -c \
//     'trap "./tools/live-server.sh stop" EXIT;
//     JELLYFIN_LIVE_PLUGINS=ServerControlInterface ./tools/live-server.sh &&
//     node ServerControlInterface/tools/live-playback.js [restarts: 2, and 4 at most in its 5 minutes]'
// Uses the Playwright that comes with the cloud container, and ffmpeg from the PATH.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');
const { BASE, LIVE_DIR, check, finish, sleep, apiAs, adminToken, restarted, liveMovies, signIn } = require('./live-common.js');

const RESTARTS = +(process.argv[2] || 2);
const FILM = 'Long Film (2025)';
const { raw, api } = apiAs('Check');

// Ten seconds, encoded once, thirty times over.
function makeFilm() {
    const folder = path.join(LIVE_DIR, 'media', 'movies', FILM), file = path.join(folder, FILM + '.mp4');
    if (fs.existsSync(file)) { return; }
    fs.mkdirSync(folder, { recursive: true });
    const piece = path.join(LIVE_DIR, 'long-film-piece.mp4'), part = path.join(LIVE_DIR, 'long-film.mp4');
    const ffmpeg = args => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { stdio: 'inherit' });
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=24,noise=alls=20:allf=t', '-f', 'lavfi', '-i', 'sine=440:r=48000', '-t', '10', '-c:v', 'libx264',
        '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '48', '-b:v', '8M', '-minrate', '8M', '-maxrate', '8M', '-bufsize', '8M', '-x264-params', 'nal-hrd=cbr', '-c:a', 'aac', '-ac', '2', piece]);
    ffmpeg(['-stream_loop', '29', '-i', piece, '-c', 'copy', '-movflags', '+faststart', part]);
    fs.renameSync(part, file);
    fs.unlinkSync(piece);
}

// Asks how to play the film, and for the page script, once Jellyfin starts, which it says with a 503 to another request:
// the answers, and how long they took. The start-up page's server, up for a moment before Jellyfin's own, answers 503 too,
// with a Retry-After (12.4's SetupServer.cs:198): the plugin isn't in that one.
async function askAsItStarts(token, id) {
    const starting = () => raw('GET', '/Branding/Configuration').then(r => r.status === 503 && !r.headers.get('retry-after'), () => false);
    for (const until = Date.now() + 60000; !await starting(); await sleep(100)) {
        if (Date.now() > until) { return { info: { status: 'never seen starting' }, script: { status: 'never seen starting' } }; }
    }
    const asked = Date.now();
    const answer = request => request.then(r => ({ status: r.status, waited: Date.now() - asked }), e => ({ status: e.message }));
    const page = await raw('GET', '/web/').then(r => r.text(), () => '');
    const address = (/src="\.\.([^"]*sci\.js[^"]*)"/.exec(page) || [])[1];
    const [info, script] = await Promise.all([
        answer(raw('POST', `/Items/${id}/PlaybackInfo`, { token, body: {} })),
        address ? answer(raw('GET', address)).then(a => ({ ...a, address })) : { status: 'not in the page' }
    ]);
    return { info, script };
}

(async () => {
    makeFilm();
    const token = await adminToken(api);
    const id = liveMovies()[`movies/${FILM}/${FILM}.mp4`].Id;
    await api('DELETE', '/UserPlayedItems/' + id, { token }); // from its beginning, not where an earlier run left it
    const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
    const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
    // What became of the film's requests, for a check that fails.
    let from = 0, asked = [];
    const note = what => asked.push(`${((Date.now() - from) / 1000).toFixed(1)} s ${what}`);
    const ofFilm = request => request.url().includes('/stream.');
    page.on('response', r => { if (ofFilm(r.request())) { note(r.status() + (r.headers()['retry-after'] ? ' (the start-up page)' : '')); } });
    page.on('requestfailed', r => { if (ofFilm(r)) { note(r.failure().errorText); } });
    await signIn(page);
    await page.goto(BASE + '#/details?id=' + id);
    await page.locator('.btnPlay:visible, .btnReplay:visible').first().click();
    await page.waitForFunction(() => [...document.querySelectorAll('video')].some(v => v.currentTime > 1), null, { timeout: 30000 });
    // The longest the picture has stood still, looked at in the page itself.
    await page.evaluate(() => {
        window.still = { longest: 0, at: 0, since: performance.now() };
        setInterval(() => {
            const v = document.querySelector('video'), now = performance.now(), s = window.still;
            if (v && v.currentTime !== s.at) { s.at = v.currentTime; s.since = now; }
            s.longest = Math.max(s.longest, now - s.since);
        }, 100);
    });
    const methods = () => api('GET', '/Sessions', { token }).then(all => all.filter(s => s.NowPlayingItem).map(s => s.PlayState.PlayMethod).join());
    let method = '';
    for (let i = 0; i < 20 && !(method = await methods()); i++) { await sleep(500); }
    check('the film is sent as it is', method === 'DirectPlay', method);
    await sleep(8000);
    for (let n = 1; n <= RESTARTS; n++) {
        const loaded = await page.evaluate(() => {
            window.still.longest = 0;
            const { buffered } = document.querySelector('video');
            return buffered.end(buffered.length - 1);
        });
        [from, asked] = [Date.now(), []];
        const [back, { info, script }] = await Promise.all([restarted(api, token).then(ok => ok ? (Date.now() - from) / 1000 : Infinity), askAsItStarts(token, id)]);
        check(`restart ${n}: Jellyfin is back within 15 s with a film playing`, back < 15, back.toFixed(1) + ' s');
        check(`restart ${n}: how to play an item, asked as Jellyfin starts, is answered once it is ready`, info.status === 200, JSON.stringify(info));
        check(`restart ${n}: a page opened as Jellyfin starts asks every device for the script, and gets it once it is ready`,
            script.status === 200 && !/[?&]v=/.test(script.address), JSON.stringify(script));
        // Past what the player had loaded before the restart.
        const past = await page.waitForFunction(end => document.querySelector('video')?.currentTime > end + 2, loaded, { timeout: 60000 }).then(() => true, () => false);
        const longest = await page.evaluate(() => window.still.longest);
        check(`restart ${n}: the film plays on`, past && longest < 3000, JSON.stringify({ past, longest, asked }));
        console.log(`     restart ${n}: back after ${back.toFixed(1)} s; the film stood still for ${(longest / 1000).toFixed(1)} s at most; PlaybackInfo waited ${info.waited} ms`);
    }
    const log = fs.readFileSync(path.join(LIVE_DIR, 'server.log'), 'utf8');
    check('the log says that the film\'s connection was ended', /Server Control Interface: ended a file being sent/.test(log));
    await browser.close();
    finish();
})().catch(e => { console.error(e); process.exit(2); });
