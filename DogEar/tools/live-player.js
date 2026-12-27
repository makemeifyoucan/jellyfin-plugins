'use strict';
// Live check of DogEar's own player (Web/player.js) with the real injected scripts, in a real Jellyfin:
//   ./build.sh --plugin DogEar
//   flock -o "$(tools/lock-path.sh)" bash -c \
//     'trap "./tools/live-server.sh stop" EXIT; JELLYFIN_LIVE_PLUGINS=DogEar ./tools/live-server.sh &&
//      ./tools/live-media.py --sets books,music && node DogEar/tools/live-player.js'
// tools/live-media.py makes the Books library it reads (Live Author's Long Book, Multi Book and Live Book); run again,
// it adds only what is missing. Without it a fresh server has no books and the set-up fails.
// tools/live-server.sh starts a server only inside the build lock, held around the whole check (the repository's
// README, Checking the plugins in a real Jellyfin). Before a release, again with every plugin installed: the same with
// no JELLYFIN_LIVE_PLUGINS.
// Plays Long Book (two MP3 files of about 165 s) the way a listener does and checks what jellyfin-web, the server and
// DogEar make of it: direct play across files, how the start went, speed, smart rewind, DogEar's own play button, where
// a seek lands, the sleep fade and voice boost, a transcode, Jellyfin Desktop's device profile, the book's end and a
// leftover player after a video, and DogEar's own word on a switch and a stop. (Its files are long enough that a stop
// lands clear of the server's rules for a stop near a file's start or end.) Then Live Book's end with another book's
// file added to Jellyfin's queue after it, once played to its end and once at its end credits skipped (its last chapter
// taken for credits for the run), a Stop between Long Book's two files, and a Stop while its second file loads (after
// Next). Then a video for Jellyfin's own video player, picked while the book plays: refused by the server, or stopped
// (naming no player, or DogEar's) as it loads; and a start of DogEar's in Long Book's second file with another book's
// file queued after it and Jellyfin's queue at repeat all. Last, a Stop or a Pause while a book's file comes, from idle
// or after a song (Music's Test Album, from tools/live-media.py --sets books,music). Then six of R2's bugs in
// audiobooks.js's starts, fixed: Next into skipped end credits and opening credits picked, each while a start of
// DogEar's is on its way; a book ended into a song, then DogEar's skips and Play; look's failed request for the playing
// book's details while a newer one is on its way; Jellyfin's Pause between two files; and a start of another book whose
// play fails. Then Jellyfin's Play between two files after a paused book's move into the next file (player.js). Last,
// auto-resume's wait: Long Book started from Jellyfin's side with a saved place, left to play, stopped at once (direct
// and transcoded), stopped and played again, after a song, from file 1 with its place in file 2, and paused there.
// Puts the books and DogEar's settings back as found; the songs it played stay marked played.
const fs = require('fs');
const { chromium } = require('playwright');

const BASE = 'http://127.0.0.1:8096/web/';
const SERVER_LOG = (process.env.JELLYFIN_LIVE_DIR || '/tmp/jellyfin-live') + '/server.log';
const TITLE = 'Long Book';
const PLUGIN_CONFIG = 'Plugins/ef06ba72-e80c-4f01-b8f2-1394c9d9b014/Configuration'; // DogEar's settings
let failed = 0;
const check = (name, ok, detail) => {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail !== undefined ? '  ' + JSON.stringify(detail) : ''}`);
    if (!ok) { failed++; }
};
const near = (a, b, slack) => typeof a === 'number' && typeof b === 'number' && Math.abs(a - b) <= slack;

(async () => {
    const logFrom = fs.existsSync(SERVER_LOG) ? fs.statSync(SERVER_LOG).size : 0;
    const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
    const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    const t0 = Date.now();
    const now = () => +((Date.now() - t0) / 1000).toFixed(2);
    // What the server is told: playback reports, the device profiles asked with, DogEar's diagnostics.
    const reports = [], profiles = [], diagnostics = [], streams = [], finishes = [], bookPlays = [];
    page.on('request', r => {
        if (/\/audio\/[0-9a-f-]{32,36}\//i.test(r.url())) { streams.push({ s: now(), url: r.url().replace(/^.*\/audio\/[0-9a-f-]+\//i, '').replace(/\?.*$/, '') }); }
        if (r.method() !== 'POST') { return; }
        let body = {};
        try { body = JSON.parse(r.postData() || '{}'); } catch (e) { /* not JSON */ }
        const m = /\/Sessions\/Playing(\/\w+)?(\?|$)/.exec(r.url());
        if (m) {
            reports.push({ s: now(), kind: (m[1] || '/Start').slice(1), item: body.ItemId, pos: body.PositionTicks == null ? null : +(body.PositionTicks / 1e7).toFixed(2), paused: body.IsPaused, method: body.PlayMethod, event: body.EventName });
        } else if (/\/Items\/\w+\/PlaybackInfo/i.test(r.url())) {
            profiles.push({ s: now(), url: r.url(), profile: body.DeviceProfile });
        } else if (/\/Audiobooks\/Diagnostics/i.test(r.url())) {
            diagnostics.push(body.Reason);
        } else if (/\/Audiobooks\/Books\/\w+\/Finished/i.test(r.url())) {
            finishes.push({ s: now(), url: r.url() });
        } else if (/\/Audiobooks\/Books\/\w+\/Play/i.test(r.url())) {
            bookPlays.push({ s: now(), url: r.url() });
        }
    });
    const stops = (item, since) => reports.filter(r => r.kind === 'Stopped' && r.item === item && r.s >= (since || 0));

    await page.goto(BASE + '#/login', { waitUntil: 'networkidle' });
    await page.waitForSelector('#txtManualName, .btnManual', { timeout: 30000 });
    if (!(await page.isVisible('#txtManualName'))) { await page.click('.btnManual'); }
    await page.fill('#txtManualName', 'admin');
    await page.fill('#txtManualPassword', 'live-test');
    await page.click('.manualLoginForm button[type=submit]');
    await page.waitForURL(/#\/home/, { timeout: 30000 });
    // The player's own log (it goes to DogEar's diagnostics; kept here too, across page loads), with how each start went
    // as it tells DogEar (hub.started).
    const playerLog = [];
    await page.exposeFunction('__liveLogPush', line => { playerLog.push(line); });
    // Waits for DogEar's player on a newly loaded page and taps its log, and the seeks DogEar hears of as they land.
    const hookPage = () => page.waitForFunction(() => {
        const hub = window.__dogearPlayer;
        if (!hub || !hub.player || !hub.deps || !hub.log || !hub.seeked) { return false; }
        if (!hub.log.live) {
            const diag = hub.log;
            hub.log = function (what, data) {
                window.__liveLogPush(what + (data ? ' ' + JSON.stringify(data) : ''));
                return diag.apply(this, arguments);
            };
            hub.log.live = true;
            const told = hub.started;
            hub.started = function (info) {
                window.__liveLogPush('started ' + JSON.stringify(info));
                return told.apply(this, arguments);
            };
        }
        if (!hub.seeked.live) {
            const seeked = hub.seeked;
            window.__seeks = [];
            hub.seeked = function (info) {
                window.__seeks.push({ from: +(info.from / 1e7).toFixed(2), to: +(info.to / 1e7).toFixed(2) });
                return seeked.apply(this, arguments);
            };
            hub.seeked.live = true;
        }
        return true;
    }, null, { timeout: 30000 });
    // Jellyfin's seek (its slider, playbackManager.seek) to `s` seconds, and what DogEar's player says until it lands: the
    // stream it plays at each reading, whether the seek is on its way and where the player is, and the element's own
    // seeking events. A direct play seek lands at the element's seeked; a transcode's at the new stream from there.
    const seekWatched = s => page.evaluate(async s => {
        const hub = window.__dogearPlayer, p = hub.player, a = hub.element(), src = p.currentSrc();
        let seekingEvents = 0;
        const count = () => { seekingEvents++; };
        a.addEventListener('seeking', count);
        window.__seeks.length = 0;
        const start = Date.now();
        hub.deps.playbackManager.seek(s * 1e7);
        const during = [];
        while (hub.seeking() && Date.now() - start < 20000) {
            during.push({ old: p.currentSrc() === src, pos: hub.position() / 1e7 });
            await new Promise(r => setTimeout(r, 10));
        }
        await new Promise(r => setTimeout(r, 300));
        a.removeEventListener('seeking', count);
        return { during, ms: Date.now() - start, newStream: p.currentSrc() !== src, seeking: hub.seeking(), seeks: window.__seeks.slice(), seekingEvents };
    }, s);
    await hookPage();

    const look = () => page.evaluate(async () => {
        const hub = window.__dogearPlayer, pm = hub.deps.playbackManager, c = window.ApiClient;
        const player = pm.getCurrentPlayer();
        const a = document.querySelector('audio.dogearPlayerAudio'), own = document.querySelector('audio.mediaPlayerAudio');
        const sessions = await c.getJSON(c.getUrl('Sessions', { deviceId: c.deviceId() }));
        const s = sessions[0] || {};
        const item = player && pm.currentItem(player);
        return {
            player: player && player.id,
            item: item && item.Id,
            method: player && pm.playMethod(player),
            el: a ? { t: +a.currentTime.toFixed(2), paused: a.paused, src: !!a.getAttribute('src'), rate: a.playbackRate, vol: +a.volume.toFixed(3) } : null,
            pos: hub.position() == null ? null : +(hub.position() / 1e7).toFixed(2),
            jf: player ? +(pm.getCurrentTicks(player) / 1e7).toFixed(2) : null,
            ownPlaying: !!(own && own.getAttribute('src') && !own.paused),
            server: s.NowPlayingItem ? { item: s.NowPlayingItem.Id, pos: +(s.PlayState.PositionTicks / 1e7).toFixed(2), paused: s.PlayState.IsPaused, method: s.PlayState.PlayMethod } : null
        };
    });
    let BOOK = null;
    const book = (id = BOOK) => page.evaluate(async id => {
        const c = window.ApiClient, d = await c.getJSON(c.getUrl('Audiobooks/Books/' + id));
        const p = d.Book.Progress;
        return { pos: p ? +(p.BookPositionTicks / 1e7).toFixed(2) : null, file: p ? p.FileIndex : null, finished: !!(p && p.IsFinished), speed: (d.Settings || {}).Speed || null };
    }, id);
    const pm = (method, ...args) => page.evaluate(([m, a]) => { const p = window.__dogearPlayer.deps.playbackManager; return p[m].apply(p, a); }, [method, args]);
    const wait = ms => page.waitForTimeout(ms);
    const until = (fn, arg, ms) => page.waitForFunction(fn, arg, { timeout: ms || 20000, polling: 200 });
    const playingItem = id => until(id => {
        const p = window.__dogearPlayer.deps.playbackManager, pl = p.getCurrentPlayer(), it = pl && p.currentItem(pl);
        const a = document.querySelector('audio.dogearPlayerAudio');
        return it && it.Id === id && a && !a.paused && a.currentTime > 0.3;
    }, id, 30000);
    // Plays the book as a listener does: its Play button on the home page (a server command from another device plays
    // it the same way). On a fresh page load; prepare (a page function) runs first, once DogEar's player is there.
    const playBook = async prepare => {
        await page.goto(BASE + '#/home', { waitUntil: 'networkidle' });
        await page.reload({ waitUntil: 'networkidle' });
        await hookPage();
        if (prepare) { await page.evaluate(prepare); }
        const card = `.abp-shelf [data-book="${BOOK}"]`;
        await page.waitForSelector(card, { timeout: 30000 });
        await page.evaluate(sel => document.querySelector(sel).closest('.card, [data-book]').querySelector('[data-card-act="play"]').click(), card);
    };

    let found = null;
    const others = []; // the other books played ({ id, found }), put back as found too
    let settingsFound = null; // DogEar's settings, while a step has changed them
    const putSettingsBack = () => page.evaluate(([url, cfg]) => {
        const c = window.ApiClient;
        return c.ajax({ type: 'POST', url: c.getUrl(url), data: JSON.stringify(cfg), contentType: 'application/json' });
    }, [PLUGIN_CONFIG, settingsFound]).then(() => { settingsFound = null; });
    try {
        const setup = await page.evaluate(async title => {
            const c = window.ApiClient;
            const list = await c.getJSON(c.getUrl('Audiobooks/Books'));
            const found = (Array.isArray(list) ? list : list.Items || list.Books || []).filter(x => x.Title === title)[0];
            const id = found.Id, before = await c.getJSON(c.getUrl('Audiobooks/Books/' + id));
            const p = before.Book.Progress;
            await c.ajax({ type: 'DELETE', url: c.getUrl('Audiobooks/Books/' + id + '/Progress') });
            await c.ajax({ type: 'POST', url: c.getUrl('Audiobooks/Books/' + id + '/Settings'), data: JSON.stringify({ Speed: 1 }), contentType: 'application/json' });
            const d = await c.getJSON(c.getUrl('Audiobooks/Books/' + id));
            const cfg = await c.getJSON(c.getUrl('Audiobooks/Client/Config'));
            return {
                id, found: { finished: !!(p && p.IsFinished), pos: p ? p.BookPositionTicks : 0, speed: (before.Settings || {}).Speed || 1 },
                files: d.Files.map(f => ({ id: f.ItemId, rt: f.RuntimeTicks / 1e7 })), smartRewind: cfg.SmartRewind, boost: cfg.EnableVoiceBoost
            };
        }, TITLE);
        BOOK = setup.id;
        found = setup.found;
        const files = setup.files, [f1, f2] = files.map(f => f.id);
        const fileStart = i => files.slice(0, i).reduce((s, f) => s + f.rt, 0);
        console.log('set up:', JSON.stringify(setup));

        // 1. Loaded by the server's injection (script tag and config.json's plugin list), ahead of Jellyfin's audio player.
        const players = await page.evaluate(() => window.__dogearPlayer.deps.playbackManager.getPlayers().map(p => `${p.id}:${p.priority}`));
        check('registered as a player, ahead of Jellyfin\'s audio player', players.indexOf('dogearplayer:-0.5') >= 0 && players.indexOf('dogearplayer:-0.5') < players.indexOf('htmlaudioplayer:1'), players);

        // DogEar watches playbackManager before the page's first play, whoever asks it (player.js, "the newest start
        // wins"): that play is under way for DogEar at once. This one names nothing to play, and jellyfin-web rejects it
        // before it asks the server or shows anything (playbackmanager.js 12.4 line 2136).
        const firstPlay = await page.evaluate(async () => {
            const hub = window.__dogearPlayer, pm = hub.deps.playbackManager;
            const landedBefore = '_currentPlayer' in pm, before = hub.moving(); // no _currentPlayer until a play has landed
            const asked = pm.play({}), during = hub.moving();
            const refused = await asked.then(() => '', e => e.message);
            return { landedBefore, before, during, refused, after: hub.moving() };
        });
        check('the page\'s first play is under way for DogEar as it is asked, and over once jellyfin-web refuses it', !firstPlay.landedBefore && !firstPlay.before
            && firstPlay.during > 0 && /serverId required/.test(firstPlay.refused) && !firstPlay.after, firstPlay);

        // 2. Play from the home page: DogEar's player plays the first file directly; Jellyfin's own player stays idle.
        await playBook();
        await playingItem(f1);
        let n = await look();
        check('Play: the first file plays directly on DogEar\'s player; Jellyfin\'s own player idle', n.player === 'dogearplayer' && n.item === f1 && n.method === 'DirectPlay' && !n.ownPlaying, n);
        check('Play: the speed saved for the book (1x)', n.el.rate === 1, n.el);
        const norm = id => String(id || '').replace(/-/g, '').toLowerCase();
        const started = playerLog.filter(l => /^started /.test(l)).map(l => JSON.parse(l.slice(8)));
        check('Play: the player tells DogEar the book started', started.length === 1 && norm(started[0].itemId) === norm(f1) && started[0].outcome === 'started', started);
        // DogEar's own word on what plays: the now-playing bar's tooltip it sets while it has a book playing, every
        // change of it logged from here on (this page load, to step 8).
        const BAR_TIP = 'Open the audiobook player';
        await until(tip => {
            const info = document.querySelector('.nowPlayingBar .nowPlayingBarInfoContainer');
            return info && info.title === tip;
        }, BAR_TIP);
        await page.evaluate(() => {
            const info = document.querySelector('.nowPlayingBar .nowPlayingBarInfoContainer');
            window.__barTips = [];
            new MutationObserver(() => window.__barTips.push(info.title)).observe(info, { attributes: true, attributeFilter: ['title'] });
        });
        const barTips = () => page.evaluate(() => window.__barTips.slice());

        // 3. Speed through jellyfin-web (its speed menu, remote control): the player plays at it and DogEar saves it.
        await pm('setPlaybackRate', 1.5);
        await wait(1500);
        n = await look();
        let b = await book();
        check('speed 1.5x from jellyfin-web: the element plays at it, and the book\'s speed is saved', n.el.rate === 1.5 && b.speed === 1.5, { el: n.el, saved: b.speed });

        // 4. Across a file: the first file ends, the second file plays at the same speed; the first file's stop reports say its end.
        // Jellyfin's stop names the next file: DogEar waits for it, its book playing all along.
        let tips = (await barTips()).length;
        await pm('seek', (files[0].rt - 4) * 1e7);
        await playingItem(f2);
        await wait(1500);
        n = await look();
        check('The first file ends: the second file plays on DogEar\'s player from its start, still at 1.5x', n.player === 'dogearplayer' && n.item === f2 && n.pos < 5 && n.el.rate === 1.5, n);
        check('The first file\'s stop reports: all at its end', stops(f1).length >= 1 && stops(f1).every(r => near(r.pos, files[0].rt, 0.2)), stops(f1));
        let tipsNow = (await barTips()).slice(tips);
        check('Across a file: DogEar keeps its book playing through the switch (no stop of its own)', tipsNow.every(t => t === BAR_TIP), tipsNow);

        // 5. Smart rewind: paused 11 s, playback picks up 2 s earlier (with Smart rewind on).
        await wait(2000);
        await pm('pause');
        await wait(300);
        const pausedAt = (await look()).pos;
        await wait(1500);
        n = await look();
        check('pause: element paused, and the server shows it paused at the place', n.el.paused && n.server && n.server.paused && near(n.server.pos, pausedAt, 0.5), { n, pausedAt });
        await wait(9500);
        await pm('unpause');
        await wait(400);
        n = await look();
        const back = setup.smartRewind ? 2 : 0;
        check(`unpause after 11 s: playback picks up ${back} s earlier`, !n.el.paused && near(n.pos, pausedAt - back + 0.6, 0.6), { n, pausedAt });
        // A seek while paused is where to play from: no rewind. The player is where it goes from the moment it is asked,
        // and DogEar hears of it as the element lands there.
        await pm('pause');
        await wait(11000);
        const seekFrom = (await look()).pos;
        const dSeek = await seekWatched(20);
        check('seek (direct play): where it goes until it lands (the element\'s own seek), then DogEar hears of it once', dSeek.during.length > 0 && dSeek.during.every(d => d.old && d.pos === 20)
            && !dSeek.seeking && !dSeek.newStream && dSeek.seekingEvents === 1 && dSeek.seeks.length === 1 && near(dSeek.seeks[0].from, seekFrom, 0.3) && near(dSeek.seeks[0].to, 20, 0.05), { seekFrom, dSeek });
        await wait(200);
        await pm('unpause');
        await wait(400);
        n = await look();
        check('seek while paused, then unpause: plays from the seek, no rewind', !n.el.paused && near(n.pos, 20.6, 0.6) && near(n.jf, n.pos, 0.3), n);
        // DogEar's own play button (its player, standing in for Now Playing) pauses and plays through the player, as
        // Jellyfin's own controls do.
        await page.evaluate(() => {
            const p = window.__dogearPlayer.player;
            window.__asked = [];
            ['pause', 'unpause'].forEach(m => { const f = p[m]; p[m] = function () { window.__asked.push(m); return f.apply(this, arguments); }; });
            location.hash = '#/queue';
        });
        const playButton = '.abp-player [data-act="play"]';
        await page.waitForSelector(playButton, { timeout: 10000 });
        const buttonFrom = playerLog.length;
        await page.click(playButton);
        await wait(1500);
        n = await look();
        check('DogEar\'s play button: paused through the player, and the server shows it paused', n.el.paused && n.server && n.server.paused
            && (await page.evaluate(() => window.__asked.join())) === 'pause', { n, asked: await page.evaluate(() => window.__asked) });
        await page.click(playButton);
        await wait(1500);
        n = await look();
        check('DogEar\'s play button: plays again through the player, nothing refused', !n.el.paused && n.server && !n.server.paused
            && (await page.evaluate(() => window.__asked.join())) === 'pause,unpause' && !playerLog.slice(buttonFrom).some(l => /refused/.test(l)), { n, log: playerLog.slice(buttonFrom) });
        // A space typed in one of DogEar's fields there types: jellyfin-web's Now Playing page takes the space bar on the
        // whole document for play/pause unless a button has the focus. A chapter's rename, typed with the keyboard, then
        // cancelled.
        await page.evaluate(() => document.querySelector('.abp-player .abp-chapter-list [data-chapter-menu="0"]').click());
        await page.waitForSelector('.abp-menu [data-id="rename"]', { timeout: 5000 });
        await page.evaluate(() => [...document.querySelectorAll('.abp-menu')].pop().querySelector('[data-id="rename"]').click());
        const field = '.abp-prompt input';
        await page.waitForSelector(field, { timeout: 5000 });
        await page.focus(field);
        await page.keyboard.press('End');
        await page.keyboard.type(' a b');
        await wait(500);
        const typed = await page.$eval(field, i => i.value);
        n = await look();
        check('a space typed in a DogEar field on Now Playing (a chapter\'s rename): it is typed, and the book plays on', / a b$/.test(typed) && !n.el.paused
            && (await page.evaluate(() => window.__asked.join())) === 'pause,unpause', { typed, n });
        await page.evaluate(() => document.querySelector('.abp-prompt .btnCancel').click());
        await wait(300);
        await page.evaluate(() => history.back());
        await wait(500);

        // 6. The sleep fade turns the player's own share of the volume down: Jellyfin's volume and the saved one stay.
        const vol = await page.evaluate(() => ({ jf: window.__dogearPlayer.deps.playbackManager.getVolume(), saved: window.__dogearPlayer.deps.appSettings.get('volume') }));
        const faded = await page.evaluate(() => {
            const hub = window.__dogearPlayer, a = hub.element(), before = a.volume;
            hub.setGain(0.25);
            const r = { before, during: a.volume, jf: hub.deps.playbackManager.getVolume(), saved: hub.deps.appSettings.get('volume') };
            hub.setGain(1);
            r.after = a.volume;
            return r;
        });
        check('sleep fade: the element is quieter, Jellyfin\'s volume and the saved one unchanged', near(faded.during, faded.before * 0.25, 0.01) && faded.after === faded.before && faded.jf === vol.jf && faded.saved === vol.saved, { vol, faded });

        // 7. Voice boost: the player's own sound path, playing on.
        if (setup.boost) {
            const boost = await page.evaluate(async () => {
                const hub = window.__dogearPlayer, a = hub.element();
                const on = hub.boost(true, true);
                const t = a.currentTime;
                await new Promise(r => setTimeout(r, 1500));
                return { on, boostOn: hub.boostOn(), context: hub.contextState(), played: +(a.currentTime - t).toFixed(2), paused: a.paused };
            });
            check('voice boost on: its sound path runs and the book plays on', boost.boostOn && boost.context === 'running' && boost.played > 1.5 && !boost.paused, boost);
            const off = await page.evaluate(() => { const hub = window.__dogearPlayer; hub.boost(false); return { boostOn: hub.boostOn(), paused: hub.element().paused }; });
            check('voice boost off: plays on', !off.boostOn && !off.paused, off);
        }

        // 8. Stop: the stop report is where it stopped, and DogEar has the book there.
        await wait(1000);
        await pm('seek', 25e7);
        await wait(1000);
        await pm('pause');
        await wait(300);
        const stoppedAt = (await look()).pos;
        const stopFrom = now();
        tips = (await barTips()).length;
        await pm('stop');
        tipsNow = (await barTips()).slice(tips);
        await wait(2500);
        n = await look();
        check('stop: nothing playing (page and server), the element emptied', !n.player && !n.server && n.el && !n.el.src, n);
        check('stop: DogEar\'s book stopped as Jellyfin stopped it', tipsNow.length === 1 && tipsNow[0] === '', tipsNow);
        check('stop: one stop report, where it stopped', stops(f2, stopFrom).length === 1 && near(stops(f2, stopFrom)[0].pos, stoppedAt, 0.3), { stops: stops(f2, stopFrom), stoppedAt });
        b = await book();
        check('stop: DogEar has the book in the second file at that place', b.file === 1 && near(b.pos, fileStart(1) + stoppedAt, 1) && !b.finished, { b, at: fileStart(1) + stoppedAt });

        // 9. A file the browser can't play is transcoded (a progressive stream, not HLS), and every position is right.
        const transcodeFrom = now();
        await playBook(() => {
            const p = window.__dogearPlayer.player, base = p.getDeviceProfile;
            p.getDeviceProfile = function () {
                return base.apply(p, arguments).then(profile => Object.assign({}, profile, { DirectPlayProfiles: profile.DirectPlayProfiles.filter(d => d.Type !== 'Audio') }));
            };
        });
        await playingItem(f2);
        await wait(1500);
        n = await look();
        const resumeAt = b.pos - fileStart(1);
        const tStreams = streams.filter(x => x.s >= transcodeFrom).map(x => x.url);
        check('transcode: the second file resumes as a progressive transcode (not HLS)', n.method === 'Transcode' && tStreams.length > 0 && tStreams.every(u => !/m3u8|\.ts\b/.test(u)), { method: n.method, streams: tStreams });
        check('transcode: DogEar\'s position and jellyfin-web\'s agree, near where it stopped', near(n.pos, n.jf, 0.3) && n.pos > resumeAt - 32 && n.pos < resumeAt + 8, { n, resumeAt });
        await pm('pause');
        await wait(1500);
        n = await look();
        check('transcode: the server has the same place', n.server && n.server.method === 'Transcode' && near(n.server.pos, n.pos, 0.6), n);
        const tFrom = n.pos;
        const tSeek = await seekWatched(60);
        check('transcode: a seek is where it goes while the old stream stays loaded (no seeking), and DogEar hears of it once with the new stream', tSeek.during.length > 0
            && tSeek.during.every(d => d.old && d.pos === 60) && tSeek.newStream && !tSeek.seeking && tSeek.seekingEvents === 0 && tSeek.seeks.length === 1
            && near(tSeek.seeks[0].from, tFrom, 0.3) && tSeek.seeks[0].to === 60, { tFrom, tSeek });
        await pm('unpause');
        await until(() => { const h = window.__dogearPlayer, a = h.element(); return a && !a.paused && h.position() > 60.5e7; }, null, 30000);
        n = await look();
        check('transcode: a seek to 60 s (a new stream from there) reads 60 s on, here and in jellyfin-web', n.pos >= 60 && n.pos < 66 && near(n.jf, n.pos, 0.3), n);
        check('transcode: no stop report for the stream change', stops(f2, transcodeFrom).length === 0, stops(f2, transcodeFrom));
        await pm('stop');
        await wait(2000);
        const ts = stops(f2, transcodeFrom);
        check('transcode: one stop report, past 60 s', ts.length === 1 && ts[0].pos >= 60 && ts[0].pos < 68, ts);
        b = await book();
        check('transcode: DogEar has the book there', b.file === 1 && near(b.pos, fileStart(1) + ts[0].pos, 1) && !b.finished, { b, at: fileStart(1) + ts[0].pos });

        // 10. Jellyfin Desktop: its profile lets audio of any container play directly (its own player decodes it), and
        // DogEar's element can't play all of that: the player asks with what the element plays and transcodes the rest.
        const desktopFrom = now();
        await playBook(() => {
            const appHost = window.__dogearPlayer.deps.appHost, base = appHost.getDeviceProfile;
            appHost.getDeviceProfile = function () {
                return Promise.resolve(base.apply(appHost, arguments)).then(profile => Object.assign({}, profile, {
                    DirectPlayProfiles: profile.DirectPlayProfiles.filter(d => d.Type !== 'Audio').concat([{ Type: 'Audio' }])
                }));
            };
        });
        await playingItem(f2);
        await wait(1000);
        n = await look();
        const asked = profiles.filter(p => p.s >= desktopFrom).pop();
        const dp = asked && asked.profile ? asked.profile.DirectPlayProfiles.filter(d => d.Type === 'Audio') : [];
        const tp = asked && asked.profile ? asked.profile.TranscodingProfiles.filter(t => t.Type === 'Audio') : [];
        check('Desktop profile: asks with containers the element plays, and progressive transcodes', dp.length > 0 && dp.every(d => d.Container) && dp.some(d => /mp3/.test(d.Container)) && tp.length > 0 && tp.every(t => t.Protocol !== 'hls'), { dp, tp });
        check('Desktop profile: the MP3 files play directly', n.method === 'DirectPlay' && n.player === 'dogearplayer', n);

        // 11. The book's end: the last file plays to its end, and the book is finished with nothing playing after.
        await pm('seek', (files[1].rt - 4) * 1e7);
        await until(() => !window.__dogearPlayer.deps.playbackManager.getCurrentPlayer(), null, 20000);
        await wait(2000);
        n = await look();
        b = await book();
        check('the book\'s end: nothing playing, and the book finished', !n.player && !n.server && b.finished, { n, b });
        const ends = finishes.filter(f => f.s >= desktopFrom);
        check('the book\'s end: DogEar marks it finished at the stop (its last file played to its end)', ends.length === 1 && ends[0].url.indexOf(BOOK) >= 0 && /played=true/.test(ends[0].url), ends);
        check('the book\'s end: the last file\'s stop report says its end', stops(f2, desktopFrom).length >= 1 && stops(f2, desktopFrom).every(r => near(r.pos, files[1].rt, 0.3)), stops(f2, desktopFrom));

        // 12. jellyfin-web #8900: a video the Android app plays in its own player leaves DogEar's player current with
        // nothing loaded, and jellyfin-web's next play fails on it. On a page whose first play was the book: one left over
        // some other way (set up here by hand) is let go before the next play, and that play plays.
        // A file played (from atSeconds, if given), or queued; a Stop, waited for until nothing plays and its report has
        // reached the server.
        const playFile = (id, atSeconds) => page.evaluate(async ([id, at]) => {
            const c = window.ApiClient, item = await c.getItem(c.getCurrentUserId(), id);
            await window.__dogearPlayer.deps.playbackManager.play(at === null ? { items: [item] } : { items: [item], startPositionTicks: at });
        }, [id, atSeconds == null ? null : Math.round(atSeconds * 1e7)]);
        const queueFile = id => page.evaluate(async id => {
            const c = window.ApiClient, item = await c.getItem(c.getCurrentUserId(), id);
            await window.__dogearPlayer.deps.playbackManager.queue({ items: [item] });
        }, id);
        const stopAndSettle = async () => {
            const stopped = page.waitForResponse(r => /\/Sessions\/Playing\/Stopped/i.test(r.url()), { timeout: 20000 }).catch(() => null);
            await pm('stop');
            await until(() => !window.__dogearPlayer.deps.playbackManager.getCurrentPlayer(), null, 20000);
            await stopped;
        };
        await page.evaluate(() => { const hub = window.__dogearPlayer; hub.deps.playbackManager._currentPlayer = hub.player; });
        const leftoverFrom = playerLog.length;
        await playFile(f1);
        await playingItem(f1);
        check('a leftover player (jellyfin-web #8900): let go, and the next play plays', playerLog.slice(leftoverFrom).some(l => /let go of the leftover player "before play"/.test(l)), playerLog.slice(leftoverFrom));
        // Then a video while the file plays, in a stand-in for the app's own player (it keeps its own playlist, so
        // jellyfin-web never makes it current): jellyfin-web's change of item stops DogEar's player and announces it,
        // naming the video, and DogEar lets go right there. The next play plays with nothing left to let go.
        const videoFrom = playerLog.length;
        const v = await page.evaluate(async () => {
            const hub = window.__dogearPlayer, pm = hub.deps.playbackManager, c = window.ApiClient, players = pm.getPlayers();
            const plays = [], atStop = [];
            const app = {
                name: 'App video player (stand-in)', type: 'mediaplayer', id: 'liveappvideo', priority: -1, isLocalPlayer: true,
                getPlaylist: () => Promise.resolve([]),
                canPlayMediaType: type => type === 'Video',
                canPlayItem: () => true,
                getDeviceProfile: item => hub.player.getDeviceProfile(item),
                play: options => { plays.push(options.items.map(i => i.Type)); return Promise.resolve(); },
                stop: () => Promise.resolve(),
                destroy: () => {}
            };
            const view = (await c.getJSON(c.getUrl('Users/' + c.getCurrentUserId() + '/Views'))).Items[0]; // a real item, not a book
            const video = Object.assign({}, view, { Type: 'Video', MediaType: 'Video', IsFolder: false });
            const onStop = (e, info) => {
                if (info && info.nextItem === video) {
                    const current = pm.getCurrentPlayer();
                    atStop.push(current ? current.id : null);
                }
            };
            players.push(app);
            players.sort((a, b) => (a.priority || 0) - (b.priority || 0));
            hub.deps.events.on(pm, 'playbackstop', onStop);
            try {
                await pm.play({ items: [video], fullscreen: false });
            } finally {
                hub.deps.events.off(pm, 'playbackstop', onStop);
                players.splice(players.indexOf(app), 1);
            }
            const current = pm.getCurrentPlayer();
            return { plays, atStop, current: current ? current.id : null };
        });
        check('a video in the app\'s own player (stand-in): DogEar lets go at the stop jellyfin-web makes for it', v.plays.length === 1 && v.atStop.length === 1 && v.atStop[0] === null
            && v.current === null && playerLog.slice(videoFrom).some(l => /let go of the leftover player "stopped for another player"/.test(l)), { v, log: playerLog.slice(videoFrom) });
        await playFile(f1);
        await playingItem(f1);
        check('...and the next play plays, with nothing left to let go before it', playerLog.slice(videoFrom).filter(l => /let go of the leftover player/.test(l)).length === 1, playerLog.slice(videoFrom));
        await pm('stop');
        await until(() => !window.__dogearPlayer.deps.playbackManager.getCurrentPlayer(), null, 20000);

        // 13. Jellyfin's queue goes on after a book to an item added by hand (Add to queue): Live Book (one file with
        // chapters, where Next is a chapter's) plays its end with Multi Book's first file queued after it. DogEar marks
        // Live Book finished, starts nothing of its own, and the queued file plays on its player, followed.
        const q = await page.evaluate(async () => {
            const c = window.ApiClient, list = await c.getJSON(c.getUrl('Audiobooks/Books'));
            const all = Array.isArray(list) ? list : list.Items || list.Books || [];
            const info = async title => {
                const id = all.filter(x => x.Title === title)[0].Id, d = await c.getJSON(c.getUrl('Audiobooks/Books/' + id)), p = d.Book.Progress;
                return { id, file: d.Files[0].ItemId, rt: d.Files[0].RuntimeTicks / 1e7, chapters: d.HasEmbeddedChapters, found: { finished: !!(p && p.IsFinished), pos: p ? p.BookPositionTicks : 0 } };
            };
            return { ended: await info('Live Book'), queued: await info('Multi Book') };
        });
        others.push(q.ended, q.queued); // both found, before either is changed
        await page.evaluate(ids => Promise.all(ids.map(id => window.ApiClient.ajax({ type: 'DELETE', url: window.ApiClient.getUrl('Audiobooks/Books/' + id + '/Progress') }))),
            [q.ended.id, q.queued.id]); // no resume of their own
        const queueFrom = now();
        await playFile(q.ended.file, q.ended.rt - 12);
        await playingItem(q.ended.file);
        await queueFile(q.queued.file);
        const queuedPlays = await playingItem(q.queued.file).then(() => true, () => false);
        const followed = queuedPlays && await until(tip => document.querySelector('.nowPlayingBar .nowPlayingBarInfoContainer').title === tip, BAR_TIP, 5000).then(() => true, () => false);
        n = await look();
        check('a book queued after a book (Add to queue): it plays on DogEar\'s player at the end, and DogEar follows it', q.ended.chapters && queuedPlays && followed && n.player === 'dogearplayer' && n.item === q.queued.file, { chapters: q.ended.chapters, queuedPlays, followed, n });
        const queuedEnds = finishes.filter(f => f.s >= queueFrom);
        const ended = await book(q.ended.id);
        const ownPlays = bookPlays.filter(x => x.s >= queueFrom);
        check('...the book that ended marked finished, once, and nothing started by DogEar', queuedEnds.length === 1 && queuedEnds[0].url.indexOf(q.ended.id) >= 0 && /played=true/.test(queuedEnds[0].url)
            && ended.finished && ownPlays.length === 0, { queuedEnds, ownPlays, ended });
        await stopAndSettle(); // its stop report reaches the server before Multi Book is put back (a late one would leave it a place)
        await wait(1000);

        // 14. The same at Live Book's end credits, skipped (the default): the book ends where they start, inside DogEar,
        // before Jellyfin's queue goes on. Its last chapter is taken for end credits (DogEar's credits pattern set to its
        // title, on a page loaded afresh for the settings; put back right after), and Multi Book's first file is queued
        // after it as it plays. At their start DogEar marks Live Book finished, starts nothing of its own, and has
        // Jellyfin's queue go on to the queued file, which plays on its player, followed; the credits aren't played.
        const cr = await page.evaluate(async ([url, id, ids]) => {
            const c = window.ApiClient, cfg = await c.getJSON(c.getUrl(url)), d = await c.getJSON(c.getUrl('Audiobooks/Books/' + id));
            const title = d.Chapters[d.Chapters.length - 1].Title;
            const pattern = '^' + title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$';
            await c.ajax({ type: 'POST', url: c.getUrl(url), data: JSON.stringify(Object.assign({}, cfg, { CreditsPattern: pattern, SkipCredits: true })), contentType: 'application/json' });
            await Promise.all(ids.map(b => c.ajax({ type: 'DELETE', url: c.getUrl('Audiobooks/Books/' + b + '/Progress') }))); // step 13 finished one
            const last = (await c.getJSON(c.getUrl('Audiobooks/Books/' + id))).Chapters.pop();
            return { cfg, pattern, start: last.BookStartTicks / 1e7, credits: !!last.IsCredits };
        }, [PLUGIN_CONFIG, q.ended.id, [q.ended.id, q.queued.id]]);
        settingsFound = cr.cfg;
        check('end credits for the run: Live Book\'s last chapter, from its title', cr.credits && cr.start > 12 && cr.start < q.ended.rt, { pattern: cr.pattern, start: cr.start, credits: cr.credits });
        await page.reload({ waitUntil: 'networkidle' });
        await hookPage();
        const creditsFrom = now();
        await playFile(q.ended.file, cr.start - 12);
        await playingItem(q.ended.file);
        await queueFile(q.queued.file);
        const atCredits = await playingItem(q.queued.file).then(() => true, () => false);
        const followedThere = atCredits && await until(tip => document.querySelector('.nowPlayingBar .nowPlayingBarInfoContainer').title === tip, BAR_TIP, 5000).then(() => true, () => false);
        n = await look();
        check('a book queued after a book, its end credits skipped: at their start Jellyfin\'s queue goes on to it, on DogEar\'s player, followed', atCredits && followedThere
            && n.player === 'dogearplayer' && n.item === q.queued.file, { atCredits, followedThere, n });
        const creditsEnds = finishes.filter(f => f.s >= creditsFrom), creditsPlays = bookPlays.filter(x => x.s >= creditsFrom), liveStops = stops(q.ended.file, creditsFrom);
        const endedThere = await book(q.ended.id);
        check('...the book that ended marked finished at their start, once, and nothing started by DogEar', creditsEnds.length === 1 && creditsEnds[0].url.indexOf(q.ended.id) >= 0
            && /played=true/.test(creditsEnds[0].url) && endedThere.finished && creditsPlays.length === 0, { creditsEnds, creditsPlays, endedThere });
        check('...the credits not played: its file stopped at their start', liveStops.length >= 1 && liveStops.every(r => near(r.pos, cr.start, 3)), { liveStops, start: cr.start });
        await stopAndSettle();
        await putSettingsBack();
        await wait(1000);

        // 15. A Stop between two files: Long Book's first file plays to its end, and Stop comes before the second plays
        // (jellyfin-web names it, then asks for the user, nextTrack, PlaybackInfo, play): once before its nextTrack has
        // run, once while the second file's PlaybackInfo is on its way (jellyfin-web has named it again as it went on).
        // Either way the book stops where the file ended, and the second file doesn't play.
        for (const when of ['before nextTrack', 'PlaybackInfo on its way']) {
            const from = now(), logFrom = playerLog.length;
            const stopped = page.waitForResponse(r => /\/Sessions\/Playing\/Stopped/i.test(r.url()), { timeout: 20000 }).catch(() => null);
            await page.evaluate(async ([ids, at, nth, book]) => {
                const c = window.ApiClient, hub = window.__dogearPlayer, pm = hub.deps.playbackManager, events = hub.deps.events;
                // The book's end above finished the book: it starts afresh, so where it stops is the first file's end.
                await c.ajax({ type: 'DELETE', url: c.getUrl('Audiobooks/Books/' + book + '/Progress') });
                const items = [await c.getItem(c.getCurrentUserId(), ids[0]), await c.getItem(c.getCurrentUserId(), ids[1])];
                let named = 0;
                const onStop = (e, info) => {
                    if (info && info.nextItem && info.nextItem.Id === ids[1] && ++named === nth) {
                        events.off(pm, 'playbackstop', onStop);
                        Promise.resolve().then(() => pm.stop()); // as soon as jellyfin-web's own handling of that stop is done
                    }
                };
                events.on(pm, 'playbackstop', onStop);
                window.__stopBetween = () => events.off(pm, 'playbackstop', onStop);
                await pm.play({ items, startPositionTicks: at });
            }, [[f1, f2], Math.round((files[0].rt - 5) * 1e7), when === 'before nextTrack' ? 1 : 2, BOOK]);
            await playingItem(f1);
            await until(() => !window.__dogearPlayer.deps.playbackManager.getCurrentPlayer(), null, 20000).catch(() => null);
            await stopped;
            await wait(3000);
            await page.evaluate(() => window.__stopBetween()); // in case the stop it waited for never came
            n = await look();
            b = await book();
            const lines = playerLog.slice(logFrom), starts = reports.filter(r => r.kind === 'Start' && r.item === f2 && r.s >= from);
            const tip = await page.evaluate(() => document.querySelector('.nowPlayingBar .nowPlayingBarInfoContainer').title);
            check(`a Stop between two files (${when}): nothing plays, the second file never started, DogEar's book stopped`, !n.player && !n.server && n.el && !n.el.src
                && starts.length === 0 && tip === '' && lines.some(l => /^player stop between two items/.test(l))
                && (when === 'before nextTrack' || lines.some(l => /^player play after a stop between two items: not played/.test(l))), { n, starts, tip, lines });
            check(`...(${when}): DogEar has the book where the first file ended`, near(b.pos, fileStart(1), 1.5) && !b.finished, { b, at: fileStart(1) });
        }

        // 16. A Stop while a book's file loads: Next while Long Book's first file plays, and jellyfin-web's Stop while it
        // waits for the second file's PlaybackInfo (held here). jellyfin-web has stopped the first file for it, and plays
        // what it was asked for even after the Stop: DogEar's player doesn't play it, and nothing plays.
        {
            const from = now(), logFrom = playerLog.length, info = new RegExp('/Items/' + f2.replace(/-/g, '') + '/PlaybackInfo', 'i');
            let release, reached, asked = false;
            const held = new Promise(r => { release = r; }), askedFor = new Promise(r => { reached = r; });
            const hold = async route => {
                asked = true;
                reached();
                await held;
                await route.continue();
            };
            await page.route(info, hold);
            await page.evaluate(async ([ids, book]) => {
                const c = window.ApiClient;
                await c.ajax({ type: 'DELETE', url: c.getUrl('Audiobooks/Books/' + book + '/Progress') }); // afresh, as above
                const items = [await c.getItem(c.getCurrentUserId(), ids[0]), await c.getItem(c.getCurrentUserId(), ids[1])];
                await window.__dogearPlayer.deps.playbackManager.play({ items, startPositionTicks: 30 * 1e7 });
            }, [[f1, f2], BOOK]);
            await playingItem(f1);
            await wait(2000);
            const at = (await look()).pos;
            await pm('nextTrack');
            await Promise.race([askedFor, wait(10000)]);
            const between = await look();
            await pm('stop');
            await wait(1000);
            release();
            await wait(4000);
            await page.unroute(info, hold);
            n = await look();
            b = await book();
            const lines = playerLog.slice(logFrom), starts = reports.filter(r => r.kind === 'Start' && r.item === f2 && r.s >= from);
            const tip = await page.evaluate(() => document.querySelector('.nowPlayingBar .nowPlayingBarInfoContainer').title);
            check('a Stop while a book\'s file loads (Next, its PlaybackInfo held): nothing plays, the file never started, DogEar\'s book stopped', asked && !between.item
                && !n.player && !n.server && n.el && !n.el.src && starts.length === 0 && tip === ''
                && lines.some(l => /^player play after a stop between two items: not played/.test(l)), { asked, between, n, starts, tip, lines });
            check('...: DogEar has the book where Next left the first file', near(b.pos, at, 2) && !b.finished, { b, at });
        }

        // 17. A video picked while a book plays, for Jellyfin's own video player (a real item, not a book, taken for a
        // video): DogEar lets its player go at the stop jellyfin-web makes for it, and no player is current until the
        // video starts. The server refuses the video here (its PlaybackInfo answered 500): playbackManager gives up on it
        // (cancelPlayback), finding no player current, and DogEar announces the player change it would have; the
        // now-playing bar goes, and comes back with the next book. Or a Stop comes while the video's PlaybackInfo is on its way (held, then refused), naming
        // no player or DogEar's (the bar's Stop): it reaches DogEar's player, Jellyfin resets its queue and says nothing
        // comes next, and the bar goes.
        const viewId = await page.evaluate(async () => {
            const c = window.ApiClient;
            return (await c.getJSON(c.getUrl('Users/' + c.getCurrentUserId() + '/Views'))).Items[0].Id;
        });
        const videoInfo = new RegExp('/Items/' + viewId.replace(/-/g, '') + '/PlaybackInfo', 'i');
        await page.evaluate(() => {
            const hub = window.__dogearPlayer, pm = hub.deps.playbackManager, events = hub.deps.events;
            const id = p => p ? p.id || p.name : null;
            // into the record of the case under way (window.__letGo, made afresh as its video is picked)
            events.on(pm, 'playerchange', (e, now, target, before) => window.__letGo && window.__letGo.changes.push([id(now), id(before)]));
            events.on(pm, 'playbackstop', (e, info) => window.__letGo && window.__letGo.stops.push(info && info.nextItem ? info.nextItem.Id || 'entry' : null));
        });
        for (const how of ['refused', 'Stop', 'bar Stop']) {
            const logFrom = playerLog.length, stopping = how !== 'refused';
            let release, reached;
            const held = new Promise(r => { release = r; }), askedFor = new Promise(r => { reached = r; });
            const refuse = async route => {
                reached();
                if (stopping) {
                    await held;
                }
                await route.fulfill({ status: 500, body: '' });
            };
            await page.route(videoInfo, refuse);
            await playFile(f1, 20);
            await playingItem(f1);
            await wait(1000);
            const barShown = await page.evaluate(() => !document.querySelector('.nowPlayingBar').classList.contains('nowPlayingBar-hidden'));
            // after the refused video, the bar comes back only if playbackManager announces the book's player again
            check(`the book before the ${how} case plays with the bar shown`, barShown);
            await page.evaluate(async viewId => {
                const pm = window.__dogearPlayer.deps.playbackManager, c = window.ApiClient;
                window.__letGo = { changes: [], stops: [] };
                const view = await c.getItem(c.getCurrentUserId(), viewId);
                const video = Object.assign({}, view, { Type: 'Movie', MediaType: 'Video', IsFolder: false });
                pm.play({ items: [video], fullscreen: false }).catch(() => {});
            }, viewId);
            await Promise.race([askedFor, wait(10000)]);
            const between = await look();
            if (stopping) {
                await wait(300);
                await page.evaluate(bar => {
                    const hub = window.__dogearPlayer, pm = hub.deps.playbackManager;
                    return bar ? pm.stop(hub.player) : pm.stop();
                }, how === 'bar Stop');
                // its stop, saying nothing comes next, before the video's PlaybackInfo is answered
                await until(() => window.__letGo.stops.slice(-1)[0] === null, null, 5000).catch(() => {});
                release();
            }
            // jellyfin-web's message for the refused video comes once it has given up on it (onPlaybackRejection, after
            // cancelPlayback), then the player's lines
            await until(() => document.querySelector('.dialog .btnOption'), null, 10000).catch(() => {});
            await wait(300);
            await page.unroute(videoInfo, refuse);
            const r = await page.evaluate(async () => {
                const pm = window.__dogearPlayer.deps.playbackManager, current = pm.getCurrentPlayer();
                return Object.assign({}, window.__letGo, {
                    current: current ? current.id : null,
                    queue: (await pm.getPlaylist()).length,
                    barHidden: document.querySelector('.nowPlayingBar').classList.contains('nowPlayingBar-hidden'),
                    page: location.hash
                });
            });
            // jellyfin-web's message for the refused video, closed by its button as a person would
            await page.evaluate(() => document.querySelectorAll('.dialog .btnOption').forEach(b => b.click()));
            await wait(500);
            const lines = playerLog.slice(logFrom), letGo = lines.some(l => /let go of the leftover player "stopped for another player"/.test(l));
            const announced = lines.filter(l => /player change announced after a cancelled play/.test(l)).length;
            if (!stopping) {
                check('a video the server refuses, picked while a book plays: DogEar lets go, then announces the player change Jellyfin\'s cancel would have, and the bar goes',
                    letGo && !between.player && announced === 1 && r.changes.length === 1 && r.changes[0][0] === null && r.changes[0][1] === 'dogearplayer'
                    && !r.current && r.barHidden, { between, r, lines });
            } else {
                const stopsAfter = r.stops.slice(r.stops.indexOf(viewId) + 1);
                check(`a ${how} while that video loads (after the let go): it reaches DogEar's player, Jellyfin's queue is reset, a stop with nothing next, the bar goes`,
                    letGo && !between.player && r.stops.indexOf(viewId) >= 0 && stopsAfter.length === 1 && stopsAfter[0] === null
                    && lines.some(l => /^player stop between two items/.test(l)) && announced === 0 && !r.current && r.queue === 0 && r.barHidden, { between, r, lines });
            }
        }

        // 18. A start of DogEar's within a book keeps what is queued after it: Long Book's first file plays on its own
        // (played in Jellyfin), Multi Book's first file is queued after it (Add to queue), and a chapter of the second
        // file picked on DogEar's player (standing in for Now Playing) starts it: a new play of the book's files, which
        // jellyfin-web makes its whole queue. The queued file goes back after the book's files, and plays at its end.
        // Jellyfin's queue is set to repeat all first: that play's new queue resets it (`playqueuemanager.js:42` at 12.4),
        // and DogEar puts it back (dogear-bug-repeat-mode-kept).
        {
            const from = now();
            const chapter = await page.evaluate(async ids => {
                const c = window.ApiClient;
                await Promise.all(ids.map(id => c.ajax({ type: 'DELETE', url: c.getUrl('Audiobooks/Books/' + id + '/Progress') }))); // afresh, as above
                return (await c.getJSON(c.getUrl('Audiobooks/Books/' + ids[0]))).Chapters.filter(ch => ch.FileIndex === 1)[0].Index;
            }, [BOOK, q.queued.id]);
            await playFile(f1, 20);
            await playingItem(f1);
            await queueFile(q.queued.file);
            await page.evaluate(() => window.__dogearPlayer.deps.playbackManager.setRepeatMode('RepeatAll'));
            const queueNow = () => page.evaluate(async () => {
                const pm = window.__dogearPlayer.deps.playbackManager;
                return { ids: (await pm.getPlaylist()).map(e => e.Id), at: pm.getCurrentPlaylistIndex(), repeat: pm.getRepeatMode() };
            });
            const idsOf = list => list.map(norm).join();
            const before = await queueNow();
            await page.evaluate(() => { location.hash = '#/queue'; });
            const row = `.abp-player .abp-chapter-list [data-chapter="${chapter}"]`;
            await page.waitForSelector(row, { timeout: 10000 });
            await page.evaluate(sel => document.querySelector(sel).click(), row);
            await playingItem(f2);
            await wait(1000);
            const after = await queueNow();
            check('a book\'s file played on its own, a book queued after it, then a chapter of the book\'s second file picked in DogEar: the queued file still after the book\'s files',
                idsOf(before.ids) === idsOf([f1, q.queued.file]) && idsOf(after.ids) === idsOf([f1, f2, q.queued.file]) && after.at === 1, { chapter, before, after });
            check('...and Jellyfin\'s queue still at repeat all, as set before the pick', before.repeat === 'RepeatAll' && after.repeat === 'RepeatAll', { before, after });
            await pm('seek', (files[1].rt - 4) * 1e7);
            const queuedPlays = await playingItem(q.queued.file).then(() => true, () => false);
            const ends = finishes.filter(f => f.s >= from), ownPlays = bookPlays.filter(x => x.s >= from);
            check('...and at the book\'s end Jellyfin\'s queue goes on to it, on DogEar\'s player: the book finished once, DogEar\'s only start the chapter picked', queuedPlays
                && ends.length === 1 && ends[0].url.indexOf(BOOK) >= 0 && ownPlays.length === 1, { queuedPlays, ends, ownPlays });
            await stopAndSettle();
            await page.evaluate(() => history.back());
            await wait(1000);
        }

        check('Jellyfin\'s own audio player never played', !(await look()).ownPlaying);

        // 19. A Stop or a Pause while a book's file comes (dogear-bug-stop-leaves-player-current,
        // dogear-bug-stop-after-other-player, dogear-bug-pause-while-loading). jellyfin-web 12.4 sends each to the
        // player named or the current one (`playbackmanager.js` 4066, 4088-4118): none while the book comes from idle,
        // or Jellyfin's own audio player after a song, stopped for the book with nothing loaded (3627) and current
        // until the book's start (3366). The book's PlaybackInfo (before its play() reaches DogEar) or its file (after)
        // is held here. Each case on a fresh page, after a play of DogEar's (its player watches playbackManager from
        // its first play on a page).
        {
            const songs = await page.evaluate(async () => {
                const c = window.ApiClient;
                const r = await c.getItems(c.getCurrentUserId(), { IncludeItemTypes: 'Audio', Recursive: true, SortBy: 'IndexNumber', Fields: 'Album' });
                return r.Items.filter(i => i.Album === 'Test Album').map(i => i.Id);
            });
            if (songs.length < 4) {
                throw new Error('no Test Album: run tools/live-media.py --sets books,music first');
            }
            const fresh = async () => {
                await page.goto(BASE + '#/home', { waitUntil: 'networkidle' });
                await page.reload({ waitUntil: 'networkidle' });
                await hookPage();
                await playFile(f1, 20);
                await playingItem(f1);
                await stopAndSettle();
                await page.evaluate(async id => {
                    const c = window.ApiClient;
                    await c.ajax({ type: 'DELETE', url: c.getUrl('Audiobooks/Books/' + id + '/Progress') }); // no saved place to resume
                }, BOOK);
            };
            // Started without waiting for it: its PlaybackInfo or file may be held.
            const start = ids => page.evaluate(async ids => {
                const c = window.ApiClient, items = await Promise.all(ids.map(id => c.getItem(c.getCurrentUserId(), id)));
                window.__dogearPlayer.deps.playbackManager.play({ items }).catch(() => {});
            }, ids);
            const songPlays = () => until(() => { const o = document.querySelector('audio.mediaPlayerAudio'); return o && !o.paused && o.currentTime > 0.3; }, null, 15000);
            // A request held until released (then let through).
            const holdOn = async re => {
                let release, asked = false;
                const gate = new Promise(r => { release = r; });
                const h = async route => {
                    asked = true;
                    await gate;
                    await route.continue().catch(() => {});
                };
                await page.route(re, h);
                return { asked: () => asked, release: async () => { release(); await page.unroute(re, h); } };
            };
            const infoOf = id => new RegExp('/Items/' + norm(id) + '/PlaybackInfo', 'i');
            const fileOf = id => new RegExp('/Audio/' + norm(id) + '/', 'i');
            // playbackManager's own call, naming no player or the current one.
            const call = (m, named) => page.evaluate(([m, named]) => {
                const p = window.__dogearPlayer.deps.playbackManager, r = named ? p[m](p.getCurrentPlayer()) : p[m]();
                if (r && r.catch) { r.catch(() => {}); }
            }, [m, named]);
            const state = () => page.evaluate(() => {
                const p = window.__dogearPlayer.deps.playbackManager, cur = p.getCurrentPlayer(), a = document.querySelector('audio.dogearPlayerAudio');
                let item = null;
                try { item = cur && p.currentItem(cur); } catch (e) { item = 'threw'; }
                return { player: cur ? cur.id : null, item: item && item.Id ? item.Id : item, el: a ? { src: !!a.getAttribute('src'), paused: a.paused, ready: a.readyState, t: +a.currentTime.toFixed(1) } : null };
            });
            const leftBehind = () => until(() => { const p = window.__dogearPlayer.deps.playbackManager, c = p.getCurrentPlayer(); return c && c.id === 'htmlaudioplayer' && !p.currentItem(c); }, null, 10000).then(() => true, () => false);
            const loading = () => until(() => { const a = document.querySelector('audio.dogearPlayerAudio'); return a && a.getAttribute('src') && a.readyState === 0; }, null, 10000).then(() => true, () => false);
            // A condition read here (not in the page), every 100 ms up to ms.
            const soon = async (fn, ms) => {
                for (const end = Date.now() + (ms || 10000); !fn() && Date.now() < end;) {
                    await wait(100);
                }
                return !!fn();
            };
            const nextPlays = async () => {
                await playFile(f1, 20).catch(() => {});
                return playingItem(f1).then(() => true, () => false);
            };
            // A book's file after a song, or from idle; held at its PlaybackInfo ('info') or its file ('file').
            const bookComes = async (afterSong, at) => {
                await fresh();
                if (afterSong) {
                    await playFile(songs[0]);
                    await songPlays();
                }
                const held = await holdOn(at === 'info' ? infoOf(f1) : fileOf(f1));
                const from = now();
                await start([f1]);
                const ready = at === 'file' ? await loading() : await soon(held.asked) && (!afterSong || await leftBehind());
                return { held, from, ready, before: await state() };
            };

            // The book's starts reported since it was asked for.
            const bookStarts = c => reports.filter(r => r.kind === 'Start' && norm(r.item) === norm(f1) && r.s >= c.from);
            // Fix A: a Stop before the book's play() arrives, after a song. DogEar's player doesn't play the book, and
            // lets go of Jellyfin's player, left current with nothing loaded: the next play works.
            for (const named of [false, true]) {
                const c = await bookComes(true, 'info');
                await call('stop', named);
                await wait(500);
                await c.held.release();
                await wait(4000);
                const after = await state(), starts = bookStarts(c);
                const next = await nextPlays();
                await stopAndSettle().catch(() => {});
                check(`a song, then a book, Stop ${named ? 'naming the current player' : 'naming none'} before the book's play() arrives: nothing plays, no player left current, the next play works`,
                    c.ready && !after.player && !(after.el && after.el.src) && starts.length === 0 && next, { c: { ready: c.ready, before: c.before }, after, starts: starts.length, next });
            }
            // Fix B: a Stop while the book's file loads after a song, alone or at once after a seek of the book's: the
            // book is stopped, and nothing plays.
            for (const [how, seek] of [['Stop', false], ['Stop naming the current player', false], ['a seek, then Stop at once', true]]) {
                const c = await bookComes(true, 'file');
                if (seek) {
                    await page.evaluate(() => window.__dogearPlayer.seek(60 * 1e7));
                }
                await call('stop', how === 'Stop naming the current player');
                await wait(500);
                await c.held.release();
                await wait(5000);
                const after = await state(), starts = bookStarts(c);
                const next = await nextPlays();
                await stopAndSettle().catch(() => {});
                check(`a song, then a book, ${how} while its file loads: the book stopped, nothing plays, the next play works`,
                    c.ready && !after.player && !(after.el && after.el.src) && starts.length === 0 && next,
                    { c: { ready: c.ready, before: c.before }, after, starts: starts.length, next });
            }
            // Fix C: a Pause while the book comes (from idle, or after a song; before its play() arrives or as its file
            // loads): the book comes paused, and Play plays it.
            for (const [afterSong, at, m, named] of [[false, 'file', 'pause', false], [false, 'info', 'playPause', false],
                [true, 'file', 'pause', false], [true, 'file', 'playPause', true], [true, 'info', 'pause', false]]) {
                const c = await bookComes(afterSong, at);
                await call(m, named);
                await wait(500);
                await c.held.release();
                await wait(6000);
                const after = await state();
                await call('unpause', false);
                const plays = await playingItem(f1).then(() => true, () => false);
                await stopAndSettle().catch(() => {});
                check(`${afterSong ? 'a song, then a book' : 'a book from idle'}, ${m}()${named ? ' naming the current player' : ''} ${at === 'info' ? 'before its play() arrives' : 'while its file loads'}: the book comes paused, and Play plays it`,
                    c.ready && after.player === 'dogearplayer' && after.el && after.el.src && after.el.paused && plays, { c: { ready: c.ready, before: c.before }, after, plays });
            }
            // A book's file loads from idle (no player current) and a song is picked: the book's load ends as the song
            // starts, so the two don't play together once the file comes, no start is reported for the book, and
            // Jellyfin's player stays the current one (dogear-bug-loading-book-plays-with-song: the book played along,
            // its start made DogEar's player current, and the song played on out of reach). Then Stop: the song's
            // player's, with nothing of DogEar's stopped (not a Stop during the song's move to its next one: with no
            // book on its way that is Jellyfin's player's own, and the next song plays after it). And the book started
            // again plays. The same with the book's PlaybackInfo held, so its play() arrives once the song plays (a
            // song asks none and often starts first): it isn't played.
            for (const at of ['file', 'info']) {
                const c = await bookComes(false, at);
                const logAt = playerLog.length;
                await start(songs.slice(1));
                const song = await songPlays().then(() => true, () => false);
                const mid = await state();
                await c.held.release();
                await wait(4000);
                const songOn = () => page.evaluate(() => { const o = document.querySelector('audio.mediaPlayerAudio'); return !!o && !o.paused; });
                const after = await state(), still = await songOn();
                const starts = bookStarts(c);
                check(`a book started from idle (held at its ${at}), a song is picked and plays, then the book comes: the song alone plays, no start reported for the book`,
                    c.ready && c.before.player === null && song && mid.player === 'htmlaudioplayer' && !!mid.el && !mid.el.src && after.player === 'htmlaudioplayer'
                    && !!after.el && !after.el.src && after.el.paused && still && starts.length === 0, { ready: c.ready, before: c.before, song, mid, after, still, starts });
                await call('stop', false);
                await wait(2500);
                const stopped = await state(), silent = !(await songOn()), lines = playerLog.slice(logAt);
                check('...then Stop: the song\'s player\'s, nothing plays, DogEar\'s player stops nothing',
                    silent && stopped.player === null && !lines.some(l => /^player stop between two items/.test(l)), { stopped, silent, lines });
                const again = await nextPlays();
                check('...and the book started again plays', again, { again });
                await stopAndSettle().catch(() => {});
            }
            // A song plays, a second one is picked and its file held, then a book is picked. The book's play stops
            // Jellyfin's player as the second song loads; that song's play(), aborted, still counts as started
            // (htmlMediaHelper.js v12.4 lines 204-207), so its player is current with an item and nothing loaded as the
            // book's play() arrives. The book plays: only a player that plays makes it give way.
            {
                await fresh();
                await playFile(songs[0]);
                await songPlays();
                const held = await holdOn(fileOf(songs[1]));
                await start([songs[1]]);
                const asked = await soon(held.asked);
                await start([f1]);
                const plays = await playingItem(f1).then(() => true, () => false);
                const after = await state();
                await held.release();
                check('a song plays, a second song is picked (its file held), then a book: the book plays', asked && plays && after.player === 'dogearplayer', { asked, plays, after });
                await stopAndSettle().catch(() => {});
            }
        }

        // 20 to 26. R2's bugs in audiobooks.js's playback part, and a limit of its fix 3 fixed in player.js (26), each
        // shown live before its fix. Each on a fresh page (DogEar's player watches playbackManager from the page's first
        // play on).
        {
            const freshPage = async () => {
                await page.goto(BASE + '#/home', { waitUntil: 'networkidle' });
                await page.reload({ waitUntil: 'networkidle' });
                await hookPage();
            };
            // Requests matching re, held: the i-th waits plan(i).ms, then goes on, or fails when plan(i).fail; or, with
            // no plan, each waits until release(). off() lets the rest through.
            const holding = async (re, plan) => {
                let n = 0, release;
                const gate = new Promise(r => { release = r; }), asked = [];
                const h = async route => {
                    asked.push(route.request().method() + ' ' + route.request().url().replace(/^.*?\/(Audiobooks|Items)\//, '$1/').slice(0, 90) + ' @' + now().toFixed(2));
                    const how = plan ? plan(n++) : (n++, null);
                    await (how ? new Promise(r => setTimeout(r, how.ms)) : gate);
                    await (how && how.fail ? route.abort() : route.continue()).catch(() => {});
                };
                await page.route(re, h);
                return { count: () => n, asked: () => asked, release: () => release(), off: async () => { release(); await page.unroute(re, h); } };
            };
            const playRequest = id => new RegExp('/Audiobooks/Books/' + id + '/Play', 'i');
            const detailRequest = id => new RegExp('/Audiobooks/Books/' + id + '(\\?|$)', 'i');
            // DogEar's settings changed for a case (put back by putSettingsBack; a page loaded afresh takes them).
            const setSettings = changes => page.evaluate(async ([url, changes]) => {
                const c = window.ApiClient, cfg = await c.getJSON(c.getUrl(url));
                await c.ajax({ type: 'POST', url: c.getUrl(url), data: JSON.stringify(Object.assign({}, cfg, changes)), contentType: 'application/json' });
                return cfg;
            }, [PLUGIN_CONFIG, changes]).then(cfg => { settingsFound = settingsFound || cfg; });
            const bookmark = (id, fileIndex, seconds) => page.evaluate(async ([id, fileIndex, ticks]) => {
                const c = window.ApiClient;
                await c.ajax({ type: 'POST', url: c.getUrl('Audiobooks/Books/' + id + '/Bookmarks'), contentType: 'application/json',
                    data: JSON.stringify({ FileIndex: fileIndex, PositionTicks: ticks, Note: 'live R2' }) });
                return (await c.getJSON(c.getUrl('Audiobooks/Books/' + id))).Bookmarks.filter(b => b.Note === 'live R2').pop().Id;
            }, [id, fileIndex, Math.round(seconds * 1e7)]);
            const unbookmark = (id, bm) => page.evaluate(([id, bm]) => window.ApiClient.ajax({ type: 'DELETE', url: window.ApiClient.getUrl('Audiobooks/Books/' + id + '/Bookmarks/' + bm) }), [id, bm]).catch(() => {});
            const noProgress = ids => page.evaluate(ids => Promise.all(ids.map(id => window.ApiClient.ajax({ type: 'DELETE', url: window.ApiClient.getUrl('Audiobooks/Books/' + id + '/Progress') }))), ids);
            const openBookPage = async id => {
                await page.evaluate(id => { location.hash = '#/details?id=' + id + '&serverId=' + window.ApiClient.serverId(); }, id);
                await page.waitForSelector('.abp-book', { timeout: 15000 });
            };
            const openPlayer = async () => {
                await page.evaluate(() => { location.hash = '#/queue'; });
                await page.waitForSelector('.abp-player [data-act="play"]', { timeout: 15000 });
            };
            // A page's buttons come as its details do: the element is waited for.
            const tap = async sel => {
                await page.waitForSelector(sel, { state: 'attached', timeout: 15000 });
                return page.evaluate(sel => document.querySelector(sel).click(), sel);
            };
            const element = () => page.evaluate(() => {
                const a = document.querySelector('audio.dogearPlayerAudio');
                return a && a.getAttribute('src') ? { t: +a.currentTime.toFixed(1), paused: a.paused } : null;
            });

            // 20. Next into skipped end credits while a start of DogEar's waits for the server's answer
            // (dogear-bug-credits-before-answer, fix 1): Long Book's second file taken for end credits (its chapter's
            // title as DogEar's credits pattern), Multi Book's first file queued after Long Book's first as it plays, a
            // bookmark in the first file tapped on Long Book's page with the Play request held 3 s, and DogEar's Next
            // at once. The book ends there and the queued file follows it once the start has put the queue back.
            {
                const last = await page.evaluate(async id => (await window.ApiClient.getJSON(window.ApiClient.getUrl('Audiobooks/Books/' + id))).Chapters.pop().Title, BOOK);
                await setSettings({ CreditsPattern: '^' + last.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '$', SkipCredits: true });
                await noProgress([BOOK, q.queued.id]);
                const bm = await bookmark(BOOK, 0, 30);
                await freshPage();
                const from = now();
                await playFile(f1, 20);
                await playingItem(f1);
                await queueFile(q.queued.file);
                await openBookPage(BOOK);
                await page.waitForSelector(`.abp-book [data-bm="${bm}"]`, { timeout: 15000 });
                const held = await holding(playRequest(BOOK), () => ({ ms: 3000 }));
                await tap(`.abp-book [data-bm="${bm}"]`);
                await openPlayer();
                await tap('.abp-player [data-act="next"]');
                const queuedPlays = await playingItem(q.queued.file).then(() => true, () => false);
                const ends = finishes.filter(f => f.s >= from);
                check('Next into skipped end credits while a start waits for the server\'s answer: the book ends, and the file queued after it plays',
                    queuedPlays && ends.length === 1, { queuedPlays, ends, n: await look() });
                await held.off();
                await stopAndSettle().catch(() => {});
                await unbookmark(BOOK, bm);
                await putSettingsBack();
            }

            // 21. Opening credits picked while a start is on its way, then a skip within them
            // (dogear-bug-credits-pick-then-skip, fix 2): Live Book's first chapter taken for opening credits and
            // DogEar's skip forward set to 10 s for the run; Live Book plays at 30 s, a bookmark at 50 s is tapped on
            // its page, then on its player the first chapter is picked and skip forward pressed, each Play request held
            // 1.5 s. The player stays in the credits picked.
            {
                const live = q.ended;
                await setSettings({ CreditsPattern: '^Chapter 1$', SkipCredits: true, SkipForwardSeconds: 10 });
                await noProgress([live.id]);
                const bm = await bookmark(live.id, 0, 50);
                await freshPage();
                await playFile(live.file, 30);
                await playingItem(live.file);
                await openBookPage(live.id);
                await page.waitForSelector(`.abp-book [data-bm="${bm}"]`, { timeout: 15000 });
                const held = await holding(playRequest(live.id), () => ({ ms: 1500 }));
                await tap(`.abp-book [data-bm="${bm}"]`);
                await openPlayer();
                await tap('.abp-player .abp-chapter-list [data-chapter="0"]');
                await tap('.abp-player [data-act="fwd"]');
                await wait(8000);
                const at = await element();
                check('opening credits picked while a start is on its way, then skip forward within them: the player stays in the credits',
                    !!at && at.t < 20 && !at.paused, { at, plays: held.count() });
                await held.off();
                await stopAndSettle().catch(() => {});
                await unbookmark(live.id, bm);
                await putSettingsBack();
            }

            // 22. A stopped book's skips, then Play (dogear-bug-stopped-book-controls, fix 4): Live Book plays its last
            // seconds with its player open and a song queued after it. The book ends and Jellyfin plays the song, so
            // Now Playing stays (jellyfin-web 12.4 goes back at a stop with nothing next: remotecontrol.js 565-568).
            // DogEar's skip forward twice (from the finished book's start), then its Play. The song is neither sought
            // nor stopped by the skips, and Play starts the book where they put it.
            {
                const live = q.ended;
                const song = await page.evaluate(async () => {
                    const c = window.ApiClient;
                    const r = await c.getItems(c.getCurrentUserId(), { IncludeItemTypes: 'Audio', Recursive: true, SortBy: 'IndexNumber', Fields: 'Album' });
                    return (r.Items.filter(i => i.Album === 'Test Album')[0] || {}).Id;
                });
                await noProgress([live.id]);
                await freshPage();
                await playFile(live.file, live.rt - 6);
                await playingItem(live.file);
                await openPlayer();
                await queueFile(song);
                await until(id => {
                    const p = window.__dogearPlayer.deps.playbackManager, pl = p.getCurrentPlayer(), it = pl && p.currentItem(pl);
                    const o = document.querySelector('audio.mediaPlayerAudio');
                    return it && it.Id === id && o && !o.paused && o.currentTime > 2;
                }, song, 30000);
                const songAt = () => page.evaluate(() => { const o = document.querySelector('audio.mediaPlayerAudio'); return o ? +o.currentTime.toFixed(1) : null; });
                const open = await page.isVisible('.abp-player [data-act="fwd"]');
                const step = open ? +(await page.getAttribute('.abp-player [data-act="fwd"]', 'title')).replace(/\D/g, '') : 0;
                const before = await songAt();
                if (open) {
                    await tap('.abp-player [data-act="fwd"]');
                    await wait(300);
                    await tap('.abp-player [data-act="fwd"]');
                }
                await wait(700);
                const after = await songAt();
                const sought = after === null || Math.abs(after - before) > 3; // 1 s of play
                const from = now();
                if (open) {
                    await tap('.abp-player [data-act="play"]');
                }
                await playingItem(live.file).catch(() => {});
                const asked = bookPlays.filter(x => x.s >= from).map(x => x.url.replace(/^.*\/Play/, ''));
                const m = /bookPositionTicks=(\d+)/i.exec(asked[0] || '');
                const startsAt = m ? +m[1] / 1e7 : null;
                check('a book ended into a song, DogEar\'s skip forward twice, then Play: the song isn\'t sought, and the book starts where the skips put it',
                    open && !sought && near(startsAt, 2 * step, 3), { open, step, song: [before, after], asked, startsAt });
                await stopAndSettle().catch(() => {});
            }

            // 23. The playing book's details when look's request for them fails while a newer one is on its way
            // (dogear-bug-detail-fail-no-book, fix 6): Live Book's page open, its file played through Jellyfin, look's
            // request failing at 300 ms, and Favorite pressed on the page 100 ms in (the page's own request, answered at
            // 1.5 s; Jellyfin's UserDataChanged for the favourite empties DogEar's cache of details meanwhile). The player
            // has the book as that answer comes, not when look asks again 5 s after the failure.
            {
                const live = q.ended;
                await freshPage();
                await openBookPage(live.id);
                await wait(1500);
                const held = await holding(detailRequest(live.id), i => ({ ms: [300, 1500][i] || 0, fail: i === 0 }));
                const t = Date.now();
                await playFile(live.file, 5);
                for (const end = Date.now() + 10000; !held.count() && Date.now() < end;) {
                    await wait(50);
                }
                await wait(100);
                await tap('.abp-book [data-act="favorite"]');
                const shown = await until(tip => {
                    const info = document.querySelector('.nowPlayingBar .nowPlayingBarInfoContainer');
                    return info && info.title === tip;
                }, BAR_TIP, 15000).then(() => (Date.now() - t) / 1000, () => null);
                check('look\'s request for the playing book\'s details failing while a newer one is on its way: the book shown as that one answers',
                    shown !== null && shown < 4, { shown, requests: held.asked() });
                await held.off();
                await tap('.abp-book [data-act="favorite"]').catch(() => {}); // as found
                await stopAndSettle().catch(() => {});
            }

            // 24. Jellyfin's Pause between two files (dogear-bug-pause-between-button, fix 8): a bookmark 4 s before
            // the end of Long Book's first file tapped on its page, its player open, and the second file's PlaybackInfo
            // held, so DogEar's player holds nothing between them; then Jellyfin's Pause. DogEar's button should show
            // Play at once, not when the next file comes.
            {
                await noProgress([BOOK]);
                await freshPage();
                const bm = await bookmark(BOOK, 0, files[0].rt - 4);
                await openBookPage(BOOK);
                const held = await holding(new RegExp('/Items/' + norm(f2) + '/PlaybackInfo', 'i'));
                await tap(`.abp-book [data-bm="${bm}"]`);
                await playingItem(f1);
                await openPlayer();
                const between = await until(() => {
                    const a = document.querySelector('audio.dogearPlayerAudio');
                    return !a || !a.getAttribute('src');
                }, null, 15000).then(() => true, () => false);
                await pm('pause');
                await wait(500);
                const shown = await page.evaluate(() => {
                    const b = document.querySelector('.abp-player [data-act="play"]');
                    return b ? b.title : 'no player at ' + location.hash;
                });
                check('Jellyfin\'s Pause between two files: DogEar\'s button shows Play at once', between && held.count() > 0 && shown === 'Play', { between, shown, held: held.asked() });
                await held.off();
                await wait(2000);
                await stopAndSettle().catch(() => {});
                await unbookmark(BOOK, bm);
            }

            // 25. A start of another book whose play fails before it reaches the player
            // (dogear-bug-failed-start-shows-new-book, fix 5): Long Book plays at 20 s, Multi Book's Play pressed on
            // its page, and jellyfin-web's look-up of its files for the play (Users/{id}/Items?Ids=...) failing both
            // times (the start and the start watch's retry). Long Book plays on: DogEar's player shows it again as the
            // play fails, and a skip forward moves it on from its own place.
            {
                const other = q.queued;
                await noProgress([BOOK, other.id]);
                await freshPage();
                await playFile(f1, 20);
                await playingItem(f1);
                await openBookPage(other.id);
                const failing = await holding(new RegExp('/Items\\?.*Ids=[^&]*' + norm(other.file), 'i'), () => ({ ms: 0, fail: true }));
                await tap('.abp-book [data-act="resume"]');
                await wait(500);
                await openPlayer();
                await wait(12000);
                const shown = await page.evaluate(() => (document.querySelector('.abp-player .abp-title') || {}).textContent);
                const at = await element();
                await tap('.abp-player [data-act="fwd"]');
                await wait(1500);
                const after = await element(), n = await look();
                check('a start of another book whose play fails twice: the book playing is shown, and a skip moves it on from its own place',
                    failing.count() >= 2 && shown === TITLE && n.item === f1 && !!at && !!after && near(after.t, at.t + 31.5, 4),
                    { failed: failing.count(), shown, at, after, item: n.item });
                await failing.off();
                await stopAndSettle().catch(() => {});
            }

            // 26. Jellyfin's Play between two files after a paused move
            // (dogear-bug-play-between-files-after-paused-move, in player.js): Long Book paused in its first file,
            // DogEar's Next into the second with its PlaybackInfo held, so DogEar's player holds nothing; then
            // Jellyfin's Play, the bar's button (playPause) or the lock screen's and a headset's (unpause). The player
            // should be paused there, and the second file play as it comes.
            for (const [how, m] of [['the bar\'s button (playPause)', 'playPause'], ['the lock screen\'s Play (unpause)', 'unpause']]) {
                await noProgress([BOOK]);
                await freshPage();
                await openBookPage(BOOK);
                await tap('.abp-book [data-act="resume"]');
                await playingItem(f1);
                await openPlayer();
                await wait(1500);
                await tap('.abp-player [data-act="play"]');
                await wait(800);
                const paused = await element();
                const held = await holding(new RegExp('/Items/' + norm(f2) + '/PlaybackInfo', 'i'));
                await tap('.abp-player [data-act="next"]');
                const between = await until(() => {
                    const a = document.querySelector('audio.dogearPlayerAudio');
                    return !a || !a.getAttribute('src');
                }, null, 15000).then(() => true, () => false);
                await wait(500);
                const shown = await pm('paused');
                await pm(m);
                await wait(500);
                await held.off();
                const plays = await playingItem(f2).then(() => true, () => false);
                const title = await page.evaluate(() => (document.querySelector('.abp-player [data-act="play"]') || {}).title);
                check(`paused, DogEar's Next into the next file, then ${how} while the player holds nothing: paused there, and the file plays as it comes`,
                    !!paused && paused.paused && between && held.count() > 0 && shown === true && plays && title === 'Pause', { paused, between, shown, plays, title, held: held.asked() });
                await stopAndSettle().catch(() => {});
            }
        }
        // 27. Auto-resume's wait (dogear-bug-autoresume-wait-rewrite): Long Book started from Jellyfin's side (not
        // DogEar's own play: auto-resume applies) with a saved place, its seek or its folder's jump waiting for the
        // player to load. Judged from the client: the websocket's Seek and Play, page errors, and where the book plays.
        // A transcoded play's Stop is recorded only once its transcode ends (PlaystateController.cs 12.4 lines 251-258,
        // 1.5 s or more), so a wait that read the session's now-playing item sent the seek after it (jellyfin-web
        // threw) or started the book again with the jump. Each case on a fresh page.
        {
            const sent = [];
            let transcode = false;
            const onSocket = ws => ws.on('framereceived', f => {
                let d;
                try { d = JSON.parse(f.payload); } catch (e) { return; }
                if (d.MessageType === 'Playstate' && d.Data && d.Data.Command === 'Seek') { sent.push('seek'); }
                if (d.MessageType === 'Play') { sent.push('play'); }
            });
            page.on('websocket', onSocket);
            // Every file transcoded while `transcode` is set: the device asks to play none directly.
            const toTranscode = async route => {
                if (!transcode || route.request().method() !== 'POST') { return route.continue(); }
                const b = JSON.parse(route.request().postData() || '{}');
                b.EnableDirectPlay = false;
                b.EnableDirectStream = false;
                if (b.DeviceProfile) { b.DeviceProfile.DirectPlayProfiles = []; }
                return route.continue({ postData: JSON.stringify(b) });
            };
            await page.route(/\/Items\/[0-9a-f-]+\/PlaybackInfo/i, toTranscode);
            const song = await page.evaluate(async () => {
                const c = window.ApiClient;
                const r = await c.getItems(c.getCurrentUserId(), { IncludeItemTypes: 'Audio', Recursive: true, SortBy: 'IndexNumber', Fields: 'Album' });
                return (r.Items.filter(i => i.Album === 'Test Album')[0] || {}).Id;
            });
            const start = ids => page.evaluate(async ids => {
                const c = window.ApiClient, items = await Promise.all(ids.map(id => c.getItem(c.getCurrentUserId(), id)));
                window.__dogearPlayer.deps.playbackManager.play({ items }).catch(() => {});
            }, ids);
            const bookPlays = id => until(id => {
                const h = window.__dogearPlayer, a = document.querySelector('audio.dogearPlayerAudio');
                return h.item() && h.item().Id === id && a && !a.paused && a.currentTime > 0.05;
            }, id, 30000);
            const songPlays = () => until(() => { const o = document.querySelector('audio.mediaPlayerAudio'); return o && !o.paused && o.currentTime > 0.2; }, null, 15000);
            const stopNow = () => page.evaluate(() => { const r = window.__dogearPlayer.deps.playbackManager.stop(); if (r && r.catch) { r.catch(() => {}); } });
            const idle = () => until(() => !window.__dogearPlayer.deps.playbackManager.getCurrentPlayer(), null, 20000).catch(() => {});
            // Where the book plays: its file and place, or null when nothing plays.
            const where = () => page.evaluate(() => {
                const h = window.__dogearPlayer, a = document.querySelector('audio.dogearPlayerAudio');
                return a && a.getAttribute('src') && !a.paused && h.item() ? { item: h.item().Id, at: +a.currentTime.toFixed(1) } : null;
            });
            // A saved place: file f at s seconds, played and stopped there with no place before (so no auto-resume). A place
            // in file 2 follows a play of file 1, as a listener's does: without its record, Jellyfin's own last-played date
            // of file 1, set as it starts, counts as the newest and no jump is made.
            const savePlace = async (f, s) => {
                await page.evaluate(id => window.ApiClient.ajax({ type: 'DELETE', url: window.ApiClient.getUrl('Audiobooks/Books/' + id + '/Progress') }), BOOK).catch(() => {});
                for (const [g, at] of f === f2 ? [[f1, 100], [f2, s]] : [[f, s]]) {
                    await start([g]);
                    await bookPlays(g);
                    await page.evaluate(s => { document.querySelector('audio.dogearPlayerAudio').currentTime = s; }, at);
                    await wait(1500);
                    await stopAndSettle();
                    // A new page remembers no Stop (player.js keeps one 15 s).
                    await page.reload({ waitUntil: 'networkidle' });
                    await hookPage();
                }
            };
            // One case on a fresh page: the place saved, then `run`; what the client got and where the book plays after.
            const autoResume = async (place, run) => {
                await page.goto(BASE + '#/home', { waitUntil: 'networkidle' });
                await page.reload({ waitUntil: 'networkidle' });
                await hookPage();
                await savePlace(place[0], place[1]);
                sent.length = 0;
                const e0 = errors.length;
                try {
                    await run();
                } finally {
                    transcode = false;
                }

                const got = { sent: sent.slice(), errors: errors.slice(e0), plays: await where() };
                await stopNow();
                await idle();
                await wait(1500);
                return got;
            };
            const stillAt = (got, item, from) => got.plays && got.plays.item === item && got.plays.at >= from;
            const stopsAfter = async ms => { await wait(ms); await stopNow(); await wait(5000); };

            let got = await autoResume([f1, 120], async () => { await start([f1]); await bookPlays(f1); await wait(5000); });
            check('auto-resume: a book with a saved place, started from Jellyfin\'s side and left to play: one seek, to its place',
                got.sent.join() === 'seek' && stillAt(got, f1, 110) && got.errors.length === 0, got);
            for (const how of ['direct', 'transcoded']) {
                got = await autoResume([f1, 120], async () => { transcode = how === 'transcoded'; await start([f1]); await bookPlays(f1); await stopsAfter(500); });
                check(`auto-resume: ${how}, stopped 0.5 s after it plays: no seek comes, nothing plays, no error`,
                    got.sent.length === 0 && !got.plays && got.errors.length === 0, got);
            }

            got = await autoResume([f1, 120], async () => { await start([f1]); await bookPlays(f1); await wait(400); await stopNow(); await start([f1]); await bookPlays(f1); await wait(5000); });
            check('auto-resume: stopped at 0.4 s and played again at once: one seek, the replay at its place',
                got.sent.join() === 'seek' && stillAt(got, f1, 110) && got.errors.length === 0, got);
            got = await autoResume([f1, 120], async () => { await start([song]); await songPlays(); await wait(2500); await start([f1]); await bookPlays(f1); await wait(5000); });
            check('auto-resume: a song, then the book: one seek, the book at its place',
                got.sent.join() === 'seek' && stillAt(got, f1, 110) && got.errors.length === 0, got);

            got = await autoResume([f2, 60], async () => { await start([f1, f2]); await bookPlays(f1); await wait(5000); });
            check('auto-resume: the book played from file 1, its place in file 2: one jump, file 2 at its place',
                got.sent.join() === 'play' && stillAt(got, f2, 50) && got.errors.length === 0, got);
            for (const how of ['direct', 'file 1 transcoded']) {
                got = await autoResume([f2, 60], async () => { transcode = how !== 'direct'; await start([f1, f2]); await bookPlays(f1); await stopsAfter(300); });
                check(`auto-resume: the book played from file 1 (${how}), stopped 0.3 s after it plays: no jump, nothing starts again`,
                    got.sent.length === 0 && !got.plays && got.errors.length === 0, got);
            }

            let whilePaused = null;
            got = await autoResume([f2, 60], async () => {
                await start([f1, f2]);
                await bookPlays(f1);
                await wait(300);
                await pm('pause');
                await wait(3000);
                whilePaused = sent.slice();
                await pm('unpause');
                await wait(5000);
            });
            check('auto-resume: the book played from file 1, paused at 0.3 s: no jump while paused, then at Play one jump to file 2',
                whilePaused && whilePaused.length === 0 && got.sent.join() === 'play' && stillAt(got, f2, 50) && got.errors.length === 0, { whilePaused, got });
            page.off('websocket', onSocket);
            await page.unroute(/\/Items\/[0-9a-f-]+\/PlaybackInfo/i, toTranscode);
        }

        check('no script errors', errors.length === 0, errors);
        check('no diagnostics sent (player loaded)', diagnostics.length === 0, diagnostics);
        const logged = fs.existsSync(SERVER_LOG) ? fs.readFileSync(SERVER_LOG, 'utf8').slice(logFrom).split('\n').filter(l => /\[(WRN|ERR|FTL)\]/.test(l) && /DogEar|Audiobooks/i.test(l)) : [];
        check('no warnings or errors from DogEar in the server log', logged.length === 0, logged);
        console.log('player log:\n  ' + playerLog.join('\n  '));
    } catch (e) {
        failed++;
        console.log('FAIL (exception) ' + e.message);
        console.log('player log:\n  ' + playerLog.join('\n  '));
        console.log('reports:\n  ' + reports.filter(r => r.kind !== 'Progress' || r.event !== 'TimeUpdate').map(r => JSON.stringify(r)).join('\n  '));
    } finally {
        // As found: finished, at its place or not started, at its speed (the speed only Long Book's: the others' aren't changed).
        const putBack = (id, f) => page.evaluate(([id, f]) => {
            const c = window.ApiClient, post = (u, body) => c.ajax({ type: 'POST', url: c.getUrl('Audiobooks/Books/' + id + u), data: JSON.stringify(body), contentType: 'application/json' });
            return Promise.all([
                f.finished ? post('/Finished', {}) : f.pos > 0 ? post('/Position', { BookPositionTicks: f.pos }) : c.ajax({ type: 'DELETE', url: c.getUrl('Audiobooks/Books/' + id + '/Progress') }),
                f.speed ? post('/Settings', { Speed: f.speed }) : null
            ]);
        }, [id, f]).catch(() => {});
        if (settingsFound) {
            await putSettingsBack().catch(() => {});
        }
        if (BOOK && found) {
            await putBack(BOOK, found);
        }
        for (const o of others) {
            await putBack(o.id, o.found);
        }
        await browser.close();
        console.log(failed ? `${failed} failed` : 'all ok');
        process.exit(failed ? 1 : 0);
    }
})();
