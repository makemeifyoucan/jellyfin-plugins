'use strict';
// Trial of DogEar's own player (dogear-player.js) in a real Jellyfin with DogEar alone:
//   JELLYFIN_LIVE_PLUGINS=DogEar ./tools/live-server.sh
//   node DogEar/tools/player-trial/live-trial.js
// The player goes in as the server would put it: its name added to config.json's plugin list, its script defined before
// jellyfin-web starts. DogEar's current player script is replaced by a stub (its bridge only), so the two don't mix.
// Plays Multi Book (three 40 s files) and checks what jellyfin-web, the server and DogEar's server side make of it.
const fs = require('fs');
const path = require('path');
const { chromium } = require('playwright');

const BASE = 'http://127.0.0.1:8096/web/';
const MULTI = '873378c8f426ca994b25a9d249aa25ba';
const PLAYER = fs.readFileSync(path.join(__dirname, 'dogear-player.js'), 'utf8');
const BRIDGE_STUB = "window.AudiobooksBridge = function () { return Promise.resolve(function () { this.name = 'DogEar'; this.id = 'audiobooks-bridge'; this.type = 'audiobooks'; }); };";
let failed = 0;
const check = (name, ok, detail) => {
    console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${detail !== undefined ? '  ' + JSON.stringify(detail) : ''}`);
    if (!ok) { failed++; }
};

(async () => {
    const browser = await chromium.launch({ args: ['--autoplay-policy=no-user-gesture-required'] });
    const context = await browser.newContext({ viewport: { width: 1280, height: 900 } });
    await context.addInitScript(PLAYER);
    await context.route('**/web/config.json*', async route => {
        const response = await route.fetch();
        const json = await response.json();
        json.plugins = (json.plugins || []).concat('DogEarPlayerTrial');
        await route.fulfill({ response, json });
    });
    await context.route('**/Audiobooks/Client/audiobooks.js*', route => route.fulfill({ contentType: 'application/javascript', body: BRIDGE_STUB }));
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', e => errors.push(e.message));
    // Every playback report the page sends: what the server is told (Sessions/Playing, /Progress, /Stopped).
    const reports = [];
    const t0 = Date.now();
    page.on('request', r => {
        const m = /\/Sessions\/Playing(\/\w+)?(\?|$)/.exec(r.url());
        if (!m || r.method() !== 'POST') { return; }
        let body = {};
        try { body = JSON.parse(r.postData() || '{}'); } catch (e) { /* not JSON */ }
        reports.push({ s: +((Date.now() - t0) / 1000).toFixed(2), kind: (m[1] || '/Start').slice(1), item: body.ItemId, pos: body.PositionTicks == null ? null : +(body.PositionTicks / 1e7).toFixed(2), paused: body.IsPaused, event: body.EventName });
    });
    const stops = (item, since) => reports.filter(r => r.kind === 'Stopped' && r.item === item && r.s >= (since || 0));
    const now = () => +((Date.now() - t0) / 1000).toFixed(2);

    await page.goto(BASE + '#/login', { waitUntil: 'networkidle' });
    await page.waitForSelector('#txtManualName, .btnManual', { timeout: 30000 });
    if (!(await page.isVisible('#txtManualName'))) { await page.click('.btnManual'); }
    await page.fill('#txtManualName', 'admin');
    await page.fill('#txtManualPassword', 'live-test');
    await page.click('.manualLoginForm button[type=submit]');
    await page.waitForURL(/#\/home/, { timeout: 30000 });
    await page.waitForFunction(() => window.__dogearTrial && window.__dogearTrial.pm, null, { timeout: 30000 });

    // What the page, jellyfin-web and the server see now.
    const look = () => page.evaluate(async () => {
        const pm = window.__dogearTrial.pm, c = window.ApiClient;
        const player = pm.getCurrentPlayer();
        const a = document.querySelector('audio.dogearPlayerAudio'), own = document.querySelector('audio.mediaPlayerAudio');
        const sessions = await c.getJSON(c.getUrl('Sessions', { deviceId: c.deviceId() }));
        const s = sessions[0] || {};
        const item = player && pm.currentItem(player);
        return {
            player: player && player.id,
            item: item && item.Id,
            method: player && pm.playMethod(player),
            el: a ? { t: +a.currentTime.toFixed(2), paused: a.paused, src: !!a.getAttribute('src') } : null,
            jfTicks: player ? pm.getCurrentTicks(player) : null,
            ownPlaying: !!(own && own.getAttribute('src') && !own.paused),
            server: s.NowPlayingItem ? { item: s.NowPlayingItem.Id, pos: s.PlayState.PositionTicks / 1e7, paused: s.PlayState.IsPaused, method: s.PlayState.PlayMethod } : null,
            bar: (document.querySelector('.nowPlayingBar:not(.hide) .nowPlayingBarText') || {}).textContent || null
        };
    });
    const bookProgress = () => page.evaluate(async id => {
        const c = window.ApiClient;
        const d = await c.getJSON(c.getUrl('Audiobooks/Books/' + id));
        return d.Book.Progress ? { pos: d.Book.Progress.BookPositionTicks / 1e7, finished: d.Book.Progress.IsFinished, file: d.Book.Progress.FileIndex } : null;
    }, MULTI);
    const wait = ms => page.waitForTimeout(ms);
    const until = (fn, arg, ms) => page.waitForFunction(fn, arg, { timeout: ms || 20000, polling: 200 });
    const trialLog = () => page.evaluate(() => window.__dogearTrial.log.map(l => l.what + (l.extra ? ' ' + JSON.stringify(l.extra) : '')));

    try {
        const files = await page.evaluate(async id => {
            const c = window.ApiClient;
            await c.ajax({ type: 'DELETE', url: c.getUrl('Audiobooks/Books/' + id + '/Progress') });
            const d = await c.getJSON(c.getUrl('Audiobooks/Books/' + id));
            return d.Files.map(f => ({ id: f.ItemId, rt: f.RuntimeTicks / 1e7 }));
        }, MULTI);
        const [f1, f2, f3] = files.map(f => f.id);

        // 1. Registered through jellyfin-web's own plugin loading, ahead of its audio player.
        const players = await page.evaluate(() => window.__dogearTrial.pm.getPlayers().map(p => `${p.id}:${p.priority}`));
        check('registered as a player, ahead of Jellyfin\'s audio player', players.indexOf('dogearplayer:0') >= 0 && players.indexOf('dogearplayer:0') < players.indexOf('htmlaudioplayer:1'), players);

        // 2. Play the book from 34 s into Part One: jellyfin-web picks this player for the audiobook files.
        await page.evaluate(ids => { window.__dogearTrial.pm.play({ ids, startPositionTicks: 34e7, serverId: window.ApiClient.serverId() }); }, [f1, f2, f3]);
        await until(() => { const a = document.querySelector('audio.dogearPlayerAudio'); return a && !a.paused && a.currentTime > 34.5; });
        let n = await look();
        check('Part One plays on DogEar\'s player (direct), from 34 s; Jellyfin\'s own player idle', n.player === 'dogearplayer' && n.item === f1 && n.method === 'DirectPlay' && n.el.t >= 34 && n.el.t < 38 && !n.ownPlaying, n);
        check('jellyfin-web\'s now-playing bar shows it', /Part One/.test(n.bar || ''), n.bar);

        // 3. Into Part Two when Part One ends: the player says the file stopped, jellyfin-web plays the next on it.
        await until(id => { const pm = window.__dogearTrial.pm, p = pm.getCurrentPlayer(); const it = p && pm.currentItem(p); const a = document.querySelector('audio.dogearPlayerAudio'); return it && it.Id === id && a && a.currentTime > 1; }, f2, 20000);
        n = await look();
        check('at Part One\'s end, Part Two plays on DogEar\'s player from its start', n.player === 'dogearplayer' && n.item === f2 && n.el.t < 4, n);
        await wait(1500);
        // jellyfin-web reports a file's stop twice when the next one starts (onPlaybackChanging): both must say its end.
        check('Part One\'s stop reports: all at its end', stops(f1).length >= 1 && stops(f1).every(r => Math.abs(r.pos - files[0].rt) < 0.2), stops(f1));

        // 4. Pause, seek, unpause through jellyfin-web, as its buttons and remote control do.
        await page.evaluate(() => { window.__dogearTrial.pm.pause(); });
        await wait(1500);
        n = await look();
        check('pause: element paused, and the server shows it paused', n.el.paused && n.server && n.server.paused && n.server.item === f2, n);
        await page.evaluate(() => { window.__dogearTrial.pm.seek(20e7); });
        await wait(500);
        await page.evaluate(() => { window.__dogearTrial.pm.unpause(); });
        await wait(2000);
        n = await look();
        check('seek to 20 s and unpause: the element and jellyfin-web are at about 21 s', !n.el.paused && Math.abs(n.el.t - 21) < 1.5 && Math.abs(n.jfTicks / 1e7 - n.el.t) < 0.5, n);

        // 5. End Part Two early at 25 s, as at skipped end credits: reported as played to its end, Part Three next.
        await page.evaluate(id => { window.__dogearTrial.endAt = { itemId: id, ticks: 25e7 }; }, f2);
        await until(id => { const pm = window.__dogearTrial.pm, p = pm.getCurrentPlayer(); const it = p && pm.currentItem(p); return it && it.Id === id; }, f3, 15000);
        await wait(1500);
        n = await look();
        check('Part Two ended at 25 s by the player: its stop reports say the file\'s end; Part Three plays', stops(f2).length >= 1 && stops(f2).every(r => Math.abs(r.pos - files[1].rt) < 0.2) && n.item === f3 && n.player === 'dogearplayer', { stops: stops(f2), n });

        // 6. Stop: the stop report is the player's own reading; nothing plays after.
        await wait(3000);
        const before = await look();
        await page.evaluate(() => { window.__dogearTrial.pm.stop(); });
        await wait(2500);
        n = await look();
        check('stop: nothing playing (page and server)', !n.player && !n.server && n.el && !n.el.src, n);
        check('Part Three\'s stop report: one, where it stopped', stops(f3).length === 1 && Math.abs(stops(f3)[0].pos - before.el.t) < 0.5, { stops: stops(f3), at: before.el.t });
        let bp = await bookProgress();
        check('DogEar\'s server side has the book in Part Three at that place', bp && bp.file === 2 && Math.abs(bp.pos - (80.09 + before.el.t)) < 2 && !bp.finished, bp);

        // 7. A transcode from 15 s: the stream starts there, and the time the player gives makes jellyfin-web right.
        await page.evaluate(() => { window.__dogearTrial.forceTranscode = true; window.__dogearTrial.endAt = null; });
        const transcodeFrom = now();
        await page.evaluate(id => { window.__dogearTrial.pm.play({ ids: [id], startPositionTicks: 15e7, serverId: window.ApiClient.serverId() }); }, f1);
        await until(() => { const a = document.querySelector('audio.dogearPlayerAudio'); return a && !a.paused && a.currentTime > 1.5; }, null, 30000);
        n = await look();
        const playLog = (await trialLog()).filter(l => l.startsWith('play ')).pop();
        check('transcode: a progressive stream (not HLS) from 15 s', n.method === 'Transcode' && /StartTimeTicks=150000000/i.test(playLog) && !/m3u8/.test(playLog), playLog);
        check('transcode: element reads from 0, jellyfin-web from 15 s', n.el.t < 5 && Math.abs(n.jfTicks / 1e7 - (15 + n.el.t)) < 0.5, n);
        await page.evaluate(() => { window.__dogearTrial.pm.pause(); });
        await wait(1500);
        n = await look();
        check('transcode: the server has the right place (15 s + what played)', n.server && n.server.method === 'Transcode' && Math.abs(n.server.pos - (15 + n.el.t)) < 1, n);
        await page.evaluate(() => { window.__dogearTrial.pm.seek(30e7); });
        await page.evaluate(() => { window.__dogearTrial.pm.unpause(); });
        // The new stream: the player's last play is the one from 30 s, and it has played a second of it.
        await until(() => {
            const plays = window.__dogearTrial.log.filter(l => l.what === 'play'), a = document.querySelector('audio.dogearPlayerAudio');
            return plays.length && plays[plays.length - 1].extra.offsetMs === 30000 && a && !a.paused && a.currentTime > 1;
        }, null, 30000);
        n = await look();
        check('transcode: no stop report for the stream change', stops(f1, transcodeFrom).length === 0, stops(f1, transcodeFrom));
        check('transcode: a seek to 30 s asks for a new stream from there, and jellyfin-web reads 30 s on', Math.abs(n.jfTicks / 1e7 - (30 + n.el.t)) < 0.5 && n.jfTicks / 1e7 >= 30 && n.jfTicks / 1e7 < 36, n);
        await page.evaluate(() => { window.__dogearTrial.pm.stop(); });
        await wait(2000);
        const ts = stops(f1, transcodeFrom);
        check('transcode: one stop report, past 30 s', ts.length === 1 && ts[0].pos >= 30 && ts[0].pos < 38, ts);

        // 8. Switched off: Jellyfin's own player plays audiobooks again.
        await page.evaluate(() => { window.__dogearTrial.off = true; window.__dogearTrial.forceTranscode = false; });
        await page.evaluate(id => { window.__dogearTrial.pm.play({ ids: [id], startPositionTicks: 0, serverId: window.ApiClient.serverId() }); }, f1);
        await until(() => { const a = document.querySelector('audio.mediaPlayerAudio'); return a && !a.paused && a.currentTime > 0.5; });
        n = await look();
        check('off: Jellyfin\'s own audio player takes audiobooks', n.player === 'htmlaudioplayer', n.player);
        await page.evaluate(() => { window.__dogearTrial.pm.stop(); });
        await wait(1500);

        // For comparison, Jellyfin's own player across a file change: its second stop report for Part One says 0.
        const ownFrom = now();
        // What Jellyfin's player holds when it says the file stopped (its saved time is what jellyfin-web reports).
        await page.evaluate(() => {
            const t = window.__dogearTrial, hp = t.pm.getPlayers().filter(p => p.id === 'htmlaudioplayer')[0];
            const el = document.querySelector('audio.mediaPlayerAudio');
            t.own = { timeupdates: [], fadingOutBefore: hp._isFadingOut };
            el.addEventListener('timeupdate', () => { t.own.timeupdates.push(+el.currentTime.toFixed(2)); t.own.timeupdates = t.own.timeupdates.slice(-3); });
            el.addEventListener('ended', () => { t.own.atEnded = { el: el.currentTime, saved: hp._currentTime, fadingOut: hp._isFadingOut }; }, true);
            hp._callbacks = hp._callbacks || {};
            (hp._callbacks.stopped = hp._callbacks.stopped || []).unshift(() => {
                if (!t.own.atStopped) { t.own.atStopped = { saved: hp._currentTime, el: el.currentTime, src: el.getAttribute('src') }; }
            });
        });
        await page.evaluate(ids => { window.__dogearTrial.pm.play({ ids, startPositionTicks: 37e7, serverId: window.ApiClient.serverId() }); }, [f1, f2]);
        await until(id => { const pm = window.__dogearTrial.pm, p = pm.getCurrentPlayer(); const it = p && pm.currentItem(p); return it && it.Id === id; }, f2, 20000);
        await wait(1500);
        const own = stops(f1, ownFrom);
        const held = await page.evaluate(() => window.__dogearTrial.own);
        check('comparison: Jellyfin\'s own player reports Part One, played to its end, as stopped at 0 s', own.length >= 1 && own.every(r => r.pos === 0), { own, held });
        await page.evaluate(() => { window.__dogearTrial.pm.stop(); });
        await wait(1500);

        check('no script errors', errors.length === 0, errors);
        console.log('player log:\n  ' + (await trialLog()).join('\n  '));
        console.log('reports:\n  ' + reports.filter(r => r.kind !== 'Progress' || r.event !== 'timeupdate').map(r => JSON.stringify(r)).join('\n  '));
    } catch (e) {
        failed++;
        console.log('FAIL (exception) ' + e.message);
        console.log('player log:\n  ' + (await trialLog().catch(() => [])).join('\n  '));
    } finally {
        // As found: the book finished.
        await page.evaluate(id => window.ApiClient.ajax({ type: 'POST', url: window.ApiClient.getUrl('Audiobooks/Books/' + id + '/Finished') }), MULTI).catch(() => {});
        await browser.close();
        console.log(failed ? `${failed} failed` : 'all ok');
        process.exit(failed ? 1 : 0);
    }
})();
