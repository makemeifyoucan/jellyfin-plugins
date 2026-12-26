// ================================================================ home-refresh (jellyfin-android #822)
'use strict';
const { appliedCount, checksOf, jellyfinEvents, logDetail, modeOf, setup, test, throws, wait } = require('../shared');

// The Android app's ExoPlayerPlugin (assets/native/ExoPlayerPlugin.js): sets window.ExoPlayer as it is made, keeps
// playbackManager, and never sends "itemstopped". A home row (emby-itemscontainer, data-monitor "videoplayback")
// reloads on playbackManager's "playbackstop" for a video. fixed: an app that announces the stop itself.
const homeSetup = async (query, opts = {}) => {
    const s = await setup(query, {
        before: win => {
            win.NativeInterface = {}; // the app's bridge, there before the page loads
            win.Events = jellyfinEvents();
        }
    });
    s.pm = {};
    s.reloads = [];
    s.w.Events.on(s.pm, 'playbackstop', (e, info) => {
        if (info.state.NowPlayingItem && info.state.NowPlayingItem.MediaType === 'Video') { s.reloads.push(info.state.NowPlayingItem.Id); }
    });
    const w = s.w, pm = s.pm;
    class ExoPlayerPlugin {
        constructor() { w.ExoPlayer = this; this.playbackManager = pm; this.id = 'exoplayer'; this.isLocalPlayer = true; }
        play(options) {
            this.played = options.items.map(i => i.Id);
            if (opts.fixed) { this.stopLater = options.items[0]; }
            return Promise.resolve();
        }
    }
    s.exo = new ExoPlayerPlugin();
    s.watch = item => s.exo.play({ items: [item], startIndex: 0 });
    s.close = () => { if (opts.fixed && s.exo.stopLater) { w.Events.trigger(pm, 'playbackstop', [{ player: s.exo, state: { NowPlayingItem: s.exo.stopLater } }]); } };
    s.touch = () => s.doc.dispatchEvent(new w.Event('pointerdown', { bubbles: true }));
    return s;
};
const EP = { Id: 'ep1', Name: 'Episode 1', MediaType: 'Video', Type: 'Episode' };
test('home-refresh', async check => {
    // A fix's step into a player's play failing before the play (onPlay; here the items can't be read the first
    // time): the play goes on as Jellyfin's own, nothing thrown, the failure listed.
    const s = await homeSetup(['home-refresh']);
    let reads = 0;
    const options = { startIndex: 0, get items() { if (reads++ === 0) { throw new Error('not yet'); } return [EP]; } };
    const threw = throws(() => s.exo.play(options));
    const failed = s.w.__webClientFixes.failed;
    check('home: the fix failing before the app\'s player plays: it still plays, nothing thrown, the failure listed', !threw && (s.exo.played || []).join() === 'ep1' && failed.includes('could not hook a player\'s play: not yet'), threw + ' ' + s.exo.played + ' ' + failed.join(' | '));
});
test('home-refresh', async check => {
    const s = await homeSetup(['home-refresh']);
    s.watch(EP);
    check('home: the app\'s player still gets the video', s.exo.played.join() === 'ep1');
    s.touch();
    check('home: a touch while the player is starting isn\'t "back"', s.reloads.length === 0);
    await wait(60000);
    s.touch();
    check('home: back from the app\'s player: the end is announced, and the rows reload', s.reloads.join() === 'ep1' && appliedCount(s.w, 'home-refresh') === 1 && /Episode 1/.test(logDetail(s.w, 0)));
    s.touch();
    check('home: once per video', s.reloads.length === 1);
    s.watch({ Id: 'song', MediaType: 'Audio' });
    await wait(60000);
    s.touch();
    check('home: audio isn\'t watched (it plays in Jellyfin\'s own player)', s.reloads.length === 1);
});
test('home-refresh', async check => {
    const s = await homeSetup([]);
    s.watch(EP);
    await wait(60000);
    s.touch();
    check('home: switched off: nothing announced', s.reloads.length === 0 && s.exo.played.join() === 'ep1');
});
test('home-refresh', async check => {
    const s = await homeSetup('f=&c=home-refresh');
    s.watch(EP);
    await wait(60000);
    s.touch();
    await wait(30);
    check('home check: not announced by Jellyfin: "bug", and announced', checksOf(s) === 'home-refresh:bug' && s.reloads.join() === 'ep1', checksOf(s));
});
test('home-refresh', async check => {
    const s = await homeSetup('f=&c=home-refresh', { fixed: true });
    s.watch(EP);
    await wait(60000);
    s.close();
    s.touch();
    await wait(30);
    check('home check: announced by Jellyfin: clean, not announced twice', checksOf(s) === 'home-refresh:clean' && s.reloads.join() === 'ep1' && !appliedCount(s.w, 'home-refresh'), checksOf(s) + ' ' + s.reloads.join());
});
test('home-refresh', async check => {
    const s = await homeSetup('f=&w=home-refresh');
    s.watch(EP);
    await wait(60000);
    s.touch();
    await wait(30);
    check('home watch: not announced: told, the fix is on again, and announced', checksOf(s) === 'home-refresh:bug' && modeOf(s.w, 'home-refresh') === 'fix' && s.reloads.join() === 'ep1', checksOf(s));
});
test('home-refresh', async check => {
    // home-refresh listens for touches and keys only while a video is out in the app's player.
    const listening = new Set();
    const s = await setup(['home-refresh'], {
        before: win => {
            win.NativeInterface = {};
            win.Events = jellyfinEvents();
            const add = win.document.addEventListener.bind(win.document), remove = win.document.removeEventListener.bind(win.document);
            win.document.addEventListener = (type, fn, o) => { if (type === 'pointerdown') { listening.add(fn); } return add(type, fn, o); };
            win.document.removeEventListener = (type, fn, o) => { if (type === 'pointerdown') { listening.delete(fn); } return remove(type, fn, o); };
        }
    });
    check('0.14 home: no touch listener until a video goes to the app\'s player', listening.size === 0);
    const pm = {};
    const exo = new (class { constructor() { s.w.ExoPlayer = this; this.playbackManager = pm; } play() { return Promise.resolve(); } })();
    exo.play({ items: [{ Id: 'ep1', MediaType: 'Video' }] });
    check('0.14 home: ...one while it is there', listening.size === 1);
    await wait(60000);
    s.doc.dispatchEvent(new s.w.Event('pointerdown', { bubbles: true }));
    check('0.14 home: ...and none again once back', listening.size === 0 && appliedCount(s.w, 'home-refresh') === 1);
});
test('home-refresh', async check => {
    // A browser (no NativeInterface): the app's player never comes, so nothing waits for it.
    const { w } = await setup(['home-refresh'], { events: jellyfinEvents() });
    check('0.15 home: not in the Android app: no setter left waiting for window.ExoPlayer', Object.getOwnPropertyDescriptor(w, 'ExoPlayer') === undefined);
});
