// ================================================================ app-notification (not reported)
'use strict';
const {
    addMedia, appliedCount, appliedDetails, checks, fakePm, htmlAudioPlayer, otherPlayer, setup, test, wait
} = require('../shared');

// The Android app's media notification as jellyfin-web fills it (mediaSessionSubscriber.ts: NativeShell.updateMediaSession,
// which nativeshell.js hands to the app), the app's seek bar (WebappFunctionChannel.seekTo: playbackManager.seekMs(ms)
// alone), and jellyfin-web's audio player (its .mediaPlayerAudio element, at opts.rate). The app's injected scripts set
// NativeShell and NavigationHelper after this script starts. state: what playbackManager says plays (ticks), with
// jellyfin-web's audio player current (use(player) makes another current). opts.other: another plugin's hook in
// front, as it wraps NativeShell and seekMs later: jellyfin-web's data passed on, or with other.chapter set, sent as
// a chapter under an id of its own ('<id>#<chapter>@<speed>'); its seekMs wrapper notes each seek it passes on.
const BOOK = 'aaaa1111aaaa1111aaaa1111aaaa1111';
const OTHER_PLAYER = otherPlayer();
async function appNotify(fixes, opts = {}) {
    const sent = [], seeks = [];
    const state = { pos: 1200000000, paused: false, item: BOOK };
    const s = await setup(fixes, { before: win => { if (opts.app !== false) { win.NativeInterface = {}; } } });
    const audio = addMedia(s.w, 'audio');
    audio.className = 'mediaPlayerAudio hide';
    audio.playbackRate = opts.rate || 1;
    const player = htmlAudioPlayer();
    let current = player;
    const use = p => { current = p; };
    const pm = fakePm({
        getCurrentPlayer: () => current,
        getPlayerState: () => ({ NowPlayingItem: { Id: state.item }, PlayState: { PositionTicks: state.pos, IsPaused: state.paused } }),
        seekMs(ms) { seeks.push(ms); }
    });
    s.w.NativeShell = { updateMediaSession: info => sent.push(info), hideMediaSession: () => sent.push('hide') };
    s.w.NavigationHelper = { playbackManager: pm };
    await wait(10);
    const other = { chapter: false, seeks: [] };
    if (opts.other) {
        const inner = s.w.NativeShell.updateMediaSession;
        s.w.NativeShell.updateMediaSession = function (info) {
            if (other.chapter && info.action !== 'playbackstop') {
                return inner.call(this, Object.assign({}, info, { action: 'timeupdate', itemId: info.itemId + '#2@' + audio.playbackRate, title: 'Chapter 3', duration: 400000, position: 1000 }));
            }
            return inner.apply(this, arguments);
        };
        const seekMs = pm.seekMs;
        pm.seekMs = function (ms) { other.seeks.push(ms); return seekMs.apply(this, arguments); };
    }
    const jellyfin = (over = {}) => s.w.NativeShell.updateMediaSession(Object.assign({ action: 'playbackstart', isLocalPlayer: true, itemId: BOOK, title: 'Book',
        duration: 3600000, position: 60000, canSeek: true, isPaused: false }, over));
    const media = async type => { audio.dispatchEvent(new s.w.Event(type)); await wait(10); };
    const last = () => sent[sent.length - 1];
    const count = () => appliedCount(s.w, 'app-notification');
    return Object.assign(s, { sent, seeks, state, audio, pm, player, use, jellyfin, media, last, count, other });
}
test('app-notification', async check => {
    const n = await appNotify(['app-notification'], { rate: 1.5 });
    n.jellyfin();
    check('0.17.2 app-notification: at 1.5x the notification gets the item in listening time, under an id with the speed', n.last().itemId === BOOK + '@1.5' &&
        n.last().duration === 2400000 && n.last().position === 40000 && n.last().title === 'Book' && n.last().canSeek === true, JSON.stringify(n.last()));
    check('0.17.2 app-notification: counted once for the item at that speed', n.count() === 1 && /Book at 1\.5x/.test(appliedDetails(n.w, 'app-notification')[0]));
    n.jellyfin({ action: 'pause', position: 90000, isPaused: true });
    check('0.17.2 app-notification: ...and jellyfin-web\'s later updates of it too, not counted again', n.last().itemId === BOOK + '@1.5' && n.last().position === 60000 && n.last().isPaused === true && n.count() === 1);
    n.pm.seekMs(20000);
    check('0.17.2 app-notification: a seek from the bar (the time alone) is multiplied back by the speed', n.seeks.join() === '30000');
    n.pm.seekMs(20000, n.player);
    check('0.17.2 app-notification: ...a seek naming its player (jellyfin-web\'s own) left alone', n.seeks.join() === '30000,20000');
    const before = n.sent.length;
    n.state.pos = 1800000000;
    await n.media('seeked');
    check('0.17.2 app-notification: a seek in the page sends the notification the position again, at the speed', n.sent.length === before + 1 && n.last().action === 'timeupdate' &&
        n.last().position === 120000 && n.last().itemId === BOOK + '@1.5' && n.last().isPaused === false, JSON.stringify(n.last()));
    n.audio.playbackRate = 1;
    await wait(10);
    check('0.17.2 app-notification: back to 1x: the item\'s own id, length and position again', n.last().itemId === BOOK && n.last().duration === 3600000 && n.last().position === 180000 && n.count() === 1, JSON.stringify(n.last()));
    n.pm.seekMs(20000);
    check('0.17.2 app-notification: ...and a seek from the bar left alone', n.seeks.slice(-1)[0] === 20000);
    n.audio.playbackRate = 2;
    await wait(10);
    check('0.17.2 app-notification: a speed change sends it at the new speed, counted', n.last().itemId === BOOK + '@2' && n.last().duration === 1800000 && n.last().position === 90000 && n.count() === 2, JSON.stringify(n.last()));
    n.w.NativeShell.hideMediaSession();
    const hidden = n.sent.length;
    await n.media('seeked');
    n.pm.seekMs(1000);
    check('0.17.2 app-notification: once hidden (playback stopped), nothing is sent again, and seeks are left alone', n.sent.length === hidden && n.last() === 'hide' && n.seeks.slice(-1)[0] === 1000);
});
test('app-notification', async check => {
    const n = await appNotify(['app-notification']);
    n.jellyfin();
    check('0.17.2 app-notification: at 1x jellyfin-web\'s data is passed on as it is, not counted', n.last().itemId === BOOK && n.last().position === 60000 && n.last().duration === 3600000 && n.count() === 0);
    n.state.pos = 600000000;
    await n.media('seeked');
    check('0.17.2 app-notification: a seek in the page at 1x sends the position again too', n.last().action === 'timeupdate' && n.last().position === 60000 && n.sent.length === 2);
    n.state.item = 'bbbb2222bbbb2222bbbb2222bbbb2222';
    await n.media('seeked');
    check('0.17.2 app-notification: ...but not while another item plays than the notification shows', n.sent.length === 2);
});
test('app-notification', async check => {
    const n = await appNotify(['app-notification'], { rate: 1.5 });
    n.jellyfin({ isLocalPlayer: false });
    check('0.17.2 app-notification: another device\'s playback (remote control) passed on as it is', n.last().itemId === BOOK && n.last().position === 60000);
    await n.media('seeked');
    n.pm.seekMs(1000);
    check('0.17.2 app-notification: ...and then nothing sent again, seeks left alone', n.sent.length === 1 && n.seeks.join() === '1000' && n.count() === 0);
});
test('app-notification', async check => {
    const n = await appNotify([], { rate: 1.5 });
    n.jellyfin();
    n.state.pos = 600000000;
    await n.media('seeked');
    n.pm.seekMs(20000);
    check('0.17.2 app-notification: off: the notification gets 1x figures (the bug), nothing sent again, seeks left alone', n.sent.length === 1 && n.last().itemId === BOOK &&
        n.last().position === 60000 && n.seeks.join() === '20000');
});
test('app-notification', async check => {
    const n = await appNotify(['app-notification'], { rate: 1.5, app: false });
    n.jellyfin();
    check('0.17.2 app-notification: not the Android app: NativeShell left alone', n.last().itemId === BOOK && n.last().position === 60000 && n.count() === 0);
});
test('app-notification', async check => {
    const n = await appNotify(['app-notification'], { rate: 1.5, other: true });
    n.jellyfin();
    check('0.17.2 app-notification: with another plugin\'s hook in front, jellyfin-web\'s data it passes on still gets the speed', n.last().itemId === BOOK + '@1.5' && n.last().position === 40000);
    n.pm.seekMs(20000);
    check('app-notification: ...and a seek from the bar through its seekMs wrapper in front is still multiplied back behind it', n.other.seeks.join() === '20000' && n.seeks.join() === '30000');
    n.other.chapter = true;
    n.jellyfin({ action: 'unpause' });
    check('0.17.2 app-notification: its chapter, under an id of its own, passed on as it sent it', n.last().itemId === BOOK + '#2@1.5' && n.last().position === 1000 && n.last().duration === 400000);
    const shown = n.sent.length;
    await n.media('seeked');
    n.pm.seekMs(500);
    check('0.17.2 app-notification: while its chapter shows, nothing is sent again and seeks are its own', n.sent.length === shown && n.seeks.join() === '30000,500');
    n.other.chapter = false;
    n.jellyfin({ action: 'timeupdate', position: 90000 });
    check('0.17.2 app-notification: jellyfin-web\'s own again (the hook putting it back): at the speed', n.last().itemId === BOOK + '@1.5' && n.last().position === 60000);
});
test('app-notification', async check => {
    // Another plugin's local player current (playbackManager's, the one mediaSessionSubscriber reports), while
    // jellyfin-web's audio element keeps the 1.5x of music it played earlier: what goes to the notification for it,
    // under the item's id (jellyfin-web's data for it) or ids of its own, passes as it was sent, and its seeks are its
    // own. Then the same after jellyfin-web's audio player showed at 1.5x.
    const runs = await Promise.all([appNotify(['app-notification'], { rate: 1.5 }), appNotify(['app-notification'], { rate: 1.5, other: true })]);
    const [fresh, after] = runs;
    fresh.use(OTHER_PLAYER);
    fresh.jellyfin();
    check('app-notification: another plugin\'s player at 1x: its data passed on as it is (the item\'s own id, figures not divided), not counted', fresh.last().itemId === BOOK && fresh.last().position === 60000 &&
        fresh.last().duration === 3600000 && fresh.count() === 0, JSON.stringify(fresh.last()));
    fresh.pm.seekMs(20000);
    const shown = fresh.sent.length;
    await fresh.media('seeked');
    await fresh.media('ratechange');
    check('app-notification: ...its seeks from the bar left alone, and jellyfin-web\'s element seeking or changing speed sends nothing', fresh.seeks.join() === '20000' && fresh.sent.length === shown);
    fresh.jellyfin({ itemId: BOOK + '@1.25', duration: 2880000, position: 48000 });
    const file = fresh.last();
    fresh.jellyfin({ itemId: BOOK + '#2@1.25', duration: 320000, position: 800 });
    check('app-notification: ...and what it sends under ids of its own (\'<id>@<rate>\', \'<id>#<chapter>@<speed>\') untouched', file.itemId === BOOK + '@1.25' && file.position === 48000 && file.duration === 2880000 &&
        fresh.last().itemId === BOOK + '#2@1.25' && fresh.last().position === 800 && fresh.last().duration === 320000 && fresh.count() === 0);
    after.jellyfin();
    check('app-notification: jellyfin-web\'s audio player first: at the speed', after.last().itemId === BOOK + '@1.5' && after.count() === 1);
    after.use(OTHER_PLAYER);
    after.jellyfin({ action: 'timeupdate', position: 90000 });
    check('app-notification: ...then another plugin\'s player current: its data passed on as it is', after.last().itemId === BOOK && after.last().position === 90000 && after.last().duration === 3600000 && after.count() === 1, JSON.stringify(after.last()));
    after.pm.seekMs(20000);
    const now = after.sent.length;
    await after.media('seeked');
    check('app-notification: ...its seeks from the bar left alone, behind another plugin\'s seekMs wrapper too, and nothing sent again', after.seeks.join() === '20000' && after.other.seeks.join() === '20000' && after.sent.length === now);
});
test('app-notification', async check => {
    // Not checked (the app ignores a speed in the data): jellyfin-web sending one someday is sent in listening time
    // all the same, without it, so an app that read it couldn't apply it twice; and nothing is ever judged.
    const runs = await Promise.all([appNotify(['app-notification'], { rate: 1.5 }), appNotify('f=&c=app-notification', { rate: 1.5 }), appNotify('f=&w=app-notification', { rate: 1.5 })]);
    const [sped, asked, watched] = runs;
    sped.jellyfin({ playbackRate: 1.5 });
    check('0.18.1 app-notification: jellyfin-web sending the speed: still sent in listening time, without the speed', sped.last().itemId === BOOK + '@1.5' && sped.last().position === 40000 &&
        sped.last().duration === 2400000 && !('playbackRate' in sped.last()) && sped.count() === 1, JSON.stringify(sped.last()));
    sped.state.pos = 600000000;
    await sped.media('seeked');
    sped.pm.seekMs(20000);
    check('0.18.1 app-notification: ...after a seek in the page too, and a seek from the bar multiplied back', sped.last().position === 40000 && !('playbackRate' in sped.last()) && sped.seeks.join() === '30000', JSON.stringify(sped.last()));
    asked.jellyfin();
    asked.jellyfin({ playbackRate: 1.5 });
    watched.jellyfin();
    check('0.18.1 app-notification: never judged, even in a mode the server never sends it (checking: fixed; watching: left as it is)', !checks(asked.posts).length && !checks(watched.posts).length &&
        asked.last().itemId === BOOK + '@1.5' && watched.last().itemId === BOOK && watched.last().position === 60000, checks(asked.posts).concat(checks(watched.posts)).join());
});
