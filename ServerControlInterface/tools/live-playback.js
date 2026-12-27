'use strict';
// A film through a restart, in the real Jellyfin tools/live-server.sh started (Restart/PlaybackThroughRestart.cs):
// - a film played in the browser, sent as it is, doesn't hold the restart up (Jellyfin alone is back after 33 s), and
//   plays on through it without standing still;
// - how to play an item, asked as Jellyfin starts, waits for its answer; another request gets Jellyfin's 503;
// - the log says that the film's connection was ended.
// It makes a film of its own once, 5 minutes at 8 Mbit/s: a shorter one is sent whole before the restart.
// From the repository root, inside the build lock (CLAUDE.md The lock: live-server.sh starts a server only there):
//   flock -o "$(tools/lock-path.sh)" bash -c \
//     'trap "./tools/live-server.sh stop" EXIT;
//     JELLYFIN_LIVE_PLUGINS=ServerControlInterface ./tools/live-server.sh &&
//     node ServerControlInterface/tools/live-playback.js [restarts]'
// Uses the Playwright that comes with the cloud container, and ffmpeg from the PATH.
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const { chromium } = require('playwright');
const { BASE, LIVE_DIR, check, finish, sleep, apiAs, adminToken, liveMovies, signIn } = require('./live-common.js');

const RESTARTS = +(process.argv[2] || 2);
const FILM = 'Long Film (2025)';
const { raw, api } = apiAs('Check');

// One minute, encoded once, five times over.
function makeFilm() {
    const folder = path.join(LIVE_DIR, 'media', 'movies', FILM), file = path.join(folder, FILM + '.mp4');
    if (fs.existsSync(file)) { return; }
    fs.mkdirSync(folder, { recursive: true });
    const minute = path.join(LIVE_DIR, 'long-film-minute.mp4'), part = path.join(LIVE_DIR, 'long-film.mp4');
    const ffmpeg = args => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { stdio: 'inherit' });
    ffmpeg(['-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=24,noise=alls=20:allf=t', '-f', 'lavfi', '-i', 'sine=440:r=48000', '-t', '60', '-c:v', 'libx264',
        '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-g', '48', '-b:v', '8M', '-minrate', '8M', '-maxrate', '8M', '-bufsize', '8M', '-x264-params', 'nal-hrd=cbr', '-c:a', 'aac', '-ac', '2', minute]);
    ffmpeg(['-stream_loop', '4', '-i', minute, '-c', 'copy', '-movflags', '+faststart', part]);
    fs.renameSync(part, file);
    fs.unlinkSync(minute);
}

async function filmId(token) {
    const find = async () => (await api('GET', '/Items?Recursive=true&IncludeItemTypes=Movie&SearchTerm=Long%20Film', { token })).Items[0];
    if (!await find()) { await api('POST', '/Library/Refresh', { token }); }
    for (let i = 0; i < 60 && !await find(); i++) { await sleep(1000); }
    return (await find()).Id;
}

// Restarts, and asks how to play the film once Jellyfin starts, which it says with a 503 to another request: after how
// many seconds it was back, and the answer.
async function restart(token, id) {
    const from = Date.now(), before = (await api('GET', '/ServerControlInterface/Ping')).bootId;
    let info = null;
    await api('POST', '/System/Restart', { token });
    while (Date.now() - from < 90000) {
        await sleep(100);
        // The start-up page's server, up for a moment before Jellyfin's own, answers 503 too, with a Retry-After
        // (12.4's SetupServer.cs:198): the plugin isn't in that one.
        const starting = await raw('GET', '/Branding/Configuration').then(r => r.status === 503 && !r.headers.get('retry-after'), () => false);
        if (starting && !info) {
            const asked = Date.now();
            info = raw('POST', `/Items/${id}/PlaybackInfo`, { token, body: {} }).then(r => ({ status: r.status, waited: Date.now() - asked }), e => ({ status: e.message }));
        }
        const start = await api('GET', '/ServerControlInterface/Ping').catch(() => null);
        if (start && start.ready && start.bootId !== before) { return { back: (Date.now() - from) / 1000, info: await info }; }
    }
    return { back: Infinity, info: await info };
}

(async () => {
    makeFilm();
    const token = await adminToken(api);
    liveMovies(); // the Movies library, with the shared films
    const id = await filmId(token);
    const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
    const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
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
    for (let n = 1; n <= RESTARTS; n++) {
        await sleep(8000);
        await page.evaluate(() => { window.still.longest = 0; });
        const { back, info } = await restart(token, id);
        check(`restart ${n}: Jellyfin is back within 15 s with a film playing`, back < 15, back.toFixed(1) + ' s');
        check(`restart ${n}: how to play an item, asked as Jellyfin starts, is answered once it is ready`, !!info && info.status === 200, JSON.stringify(info));
        await sleep(20000); // past what the player had loaded ahead
        const now = await page.evaluate(() => ({ ...window.still, stopped: performance.now() - window.still.since, player: !!document.querySelector('video') })).catch(e => ({ error: e.message }));
        check(`restart ${n}: the film plays on`, now.player && now.stopped < 1000 && now.longest < 3000, JSON.stringify(now));
        console.log(`     restart ${n}: back after ${back.toFixed(1)} s; the film stood still for ${(now.longest / 1000).toFixed(1)} s at most; PlaybackInfo waited ${info && info.waited} ms`);
    }
    const log = fs.readFileSync(path.join(LIVE_DIR, 'server.log'), 'utf8');
    check('the log says that the film\'s connection was ended', /Server Control Interface: ended \d+ file\(s\) being sent/.test(log));
    await browser.close();
    finish();
})().catch(e => { console.error(e); process.exit(2); });
