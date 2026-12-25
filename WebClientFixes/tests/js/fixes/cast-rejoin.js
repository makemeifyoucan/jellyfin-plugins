// ================================================================ cast-rejoin (jellyfin-android #459)
'use strict';
const { castWorld, checksOf, EPISODE, modeOf, noteTimers, pending, runAll, settle, test, wait } = require('../shared');

// On the Chromecast world (castWorld, in the shared helpers).
test('cast-rejoin', async check => {
    const c = await castWorld(['cast-rejoin']);
    await c.pick();
    check('0.17 cast-rejoin: picked: the Chromecast is the player, Jellyfin identified itself once', c.pm.getCurrentPlayer() === c.player && c.identifies() === 1 && c.world.requests === 1);
    c.receiver.play(EPISODE);
    await wait(10);
    await settle();
    check('0.17 cast-rejoin: playing: Jellyfin set up again, and the app\'s bridge handed it the same session as a new Session', c.world.initializes === 2 && c.world.sessions.length === 2 && c.world.sessions[1].sessionId === 's1' && c.cast.session === c.world.sessions[1]);
    check('0.17 cast-rejoin: ...the playing bar stays and Remote Control stays open', c.world.bar === 'Episode 1' && c.world.closed === 0, c.world.bar + ' ' + c.world.closed);
    check('0.17 cast-rejoin: ...no second Identify (which the receiver answers with playbackstop), the Chromecast not made the player again', c.identifies() === 1 && c.world.activations === 0);
    check('0.17 cast-rejoin: ...counted once, naming what was held back', c.count('cast-rejoin') === 1 && c.details('cast-rejoin')[0] === 'kept the casting controls when the app reconnected to the Chromecast it was casting to (held back Jellyfin\'s connect and Identify)', JSON.stringify(c.details('cast-rejoin')));
    check('0.17 cast-rejoin: ...Jellyfin\'s sendMessage is its own again', !Object.prototype.hasOwnProperty.call(c.cast, 'sendMessage'));
    c.receiver.progress(42);
    await wait(10);
    check('0.17 cast-rejoin: Jellyfin\'s listeners are on the new Session: progress still heard', c.world.timeupdates === 1 && c.player.currentTime() === 42000, c.world.timeupdates + ' ' + c.player.currentTime());
    c.receiver.play(EPISODE); // playing again, after a pause or buffering
    await wait(10);
    await settle();
    check('0.17 cast-rejoin: each reconnect (after a pause, after buffering) is held back the same way', c.world.sessions.length === 3 && c.count('cast-rejoin') === 2 && c.world.bar === 'Episode 1' && c.world.closed === 0 && c.identifies() === 1);
    c.player.seek(c.player.currentTime() * 10000 + 300000000);
    await wait(5);
    check('0.17 cast-rejoin: ...the position kept through it: 30 s forward right after goes to 1:12', c.seeks().join() === '72' && c.receiver.position === 72, c.seeks().join());
});
test('cast-rejoin', async check => {
    const c = await castWorld([]);
    await c.playing();
    check('0.17 cast-rejoin: off: the reconnect is a new connection to Jellyfin: the Chromecast made the player again, a second Identify', c.world.activations === 1 && c.identifies() === 2);
    check('0.17 cast-rejoin: off: ...answered with playbackstop: the playing bar gone, Remote Control closed (the bug)', c.world.bar === null && c.world.closed === 1, c.world.bar + ' ' + c.world.closed);
    check('0.17 cast-rejoin: off: ...the position forgotten until the next progress', isNaN(c.player.currentTime()));
    c.player.seek(c.player.currentTime() * 10000 + 300000000);
    await wait(5);
    check('0.17 cast-rejoin: off: ...so 30 s forward meanwhile starts it over', c.seeks().length === 1 && c.seeks()[0] === null && c.receiver.position === 0, JSON.stringify(c.seeks()));
    check('0.17 cast-rejoin: off: nothing hooked', !Object.prototype.hasOwnProperty.call(c.cast, 'onSessionConnected') && !Object.prototype.hasOwnProperty.call(c.player, 'seek'));
});
test('cast-rejoin', async check => {
    const c = await castWorld(['cast-rejoin']);
    await c.pick();
    c.player.seek(NaN);
    c.player.seek('');
    await wait(5);
    check('0.17 cast-rejoin: a seek to an unknown position is dropped, counted', c.seeks().length === 0 && c.count('cast-rejoin') === 2 && c.details('cast-rejoin')[0] === 'dropped a seek to an unknown position, which the Chromecast would take as 0:00');
    c.player.seek(600000000);
    c.player.seek(0);
    await wait(5);
    check('0.17 cast-rejoin: ...one to a known position (0:00 too) goes out as Jellyfin sends it', c.seeks().join() === '60,0' && c.count('cast-rejoin') === 2, c.seeks().join());
});
test('cast-rejoin', async check => {
    const c = await castWorld(['cast-rejoin']);
    await c.playing();
    c.endOnTv();
    await wait(5);
    check('0.17 cast-rejoin: the cast stopped on the Chromecast: Jellyfin lets it go as before', c.cast.deviceState === 0 && c.pm.getCurrentPlayer() === null);
    await c.pick();
    check('0.17 cast-rejoin: a new connection after it is Jellyfin\'s own: paired, the player, identified', c.pm.getCurrentPlayer() === c.player && c.world.requests === 2 && c.cast.session.sessionId === 's2' && c.identifies() === 2 && c.count('cast-rejoin') === 1);
});
test('cast-rejoin', async check => {
    const c = await castWorld('f=&c=cast-rejoin');
    await c.playing();
    check('0.17 cast-rejoin check: 12.4 taking the reconnect for a new connection is the bug (and held back)', checksOf(c) === 'cast-rejoin:bug' && c.world.bar === 'Episode 1' && c.world.closed === 0 && c.identifies() === 1, checksOf(c));
    check('0.17 cast-rejoin check: ...naming the first step seen', /\(connect\)$/.test(c.w.__webClientFixes.checks[0].detail), c.w.__webClientFixes.checks[0].detail);
    await wait(10100);
    check('0.17 cast-rejoin check: ...the look for a reconnect after playbackstart ended by it: no clean pass 10 s later', checksOf(c) === 'cast-rejoin:bug', checksOf(c));
});
test('cast-rejoin', async check => {
    const c = await castWorld('f=&c=cast-rejoin', { jellyfin: { rejoin: true } });
    await c.playing();
    check('0.17 cast-rejoin check: a Jellyfin taking the reconnect as the same connection is a clean pass, left alone', checksOf(c) === 'cast-rejoin:clean' && c.count('cast-rejoin') === 0 && c.world.bar === 'Episode 1' && c.identifies() === 1, checksOf(c));
});
test('cast-rejoin', async check => {
    // A reconnect Jellyfin's onSessionConnected fails on before it gets to 'connect' or Identify (the new Session
    // refusing its listeners): it didn't take the reconnect as the same connection, so that is no clean pass.
    const c = await castWorld('f=&c=cast-rejoin', { jellyfin: { noReinit: true } });
    await c.pick();
    const broken = { sessionId: c.cast.session.sessionId, media: [], addMessageListener() { throw new Error('no listeners'); } };
    let threw = false;
    try {
        c.cast.onSessionConnected(broken);
    } catch (e) {
        threw = e.message === 'no listeners';
    }
    await wait(5);
    check('0.17 cast-rejoin check: a reconnect Jellyfin failed on halfway is no clean pass, its failure Jellyfin\'s own', threw && checksOf(c) === '' && c.count('cast-rejoin') === 0 && !Object.prototype.hasOwnProperty.call(c.cast, 'sendMessage'), checksOf(c));
});
test('cast-rejoin', async check => {
    // the fix's 10 s wait is noted and run out, not sat through: a slowed clock stretches a wait of the test's own
    const timers = [];
    const c = await castWorld('f=&c=cast-rejoin', { jellyfin: { noReinit: true }, before: w => noteTimers(w, timers, ms => ms === 10000) });
    await c.playing();
    await wait(1000);
    check('0.17 cast-rejoin check: a Jellyfin not setting up again on playbackstart: no reconnect, nothing said for 10 s', c.world.sessions.length === 1 && checksOf(c) === '' && pending(timers).length === 1, checksOf(c) + ' ' + JSON.stringify(timers));
    await runAll(timers);
    await wait(100);
    check('0.17 cast-rejoin check: ...none 10 s later is a clean pass', checksOf(c) === 'cast-rejoin:clean' && c.count('cast-rejoin') === 0, checksOf(c));
});
test('cast-rejoin', async check => {
    // the cast stopped on the TV before the app reconnected (so no reconnect), and another started within the 10 s
    const c = await castWorld('f=&c=cast-rejoin', { jellyfin: { noReinit: true } });
    const looks = [];
    noteTimers(c.w, looks, ms => ms >= 1000);
    await c.playing();
    c.cast.onSessionConnected({ sessionId: 'another', media: [], receiver: { friendlyName: 'TV' }, addMessageListener() {}, addMediaListener() {}, addUpdateListener() {}, sendMessage() {} });
    await wait(10100);
    check('0.17 cast-rejoin check: a new cast session within the 10 s is no clean pass, nor a second look', checksOf(c) === '' && looks.length === 1, `${checksOf(c)} ${JSON.stringify(looks)}`);
});
test('cast-rejoin', async check => {
    // A reconnect is the same session again while connected: another session (another Chromecast, the receiver
    // started again) is a connection of its own; the same one after the cast ended connects anew.
    const runs = await Promise.all([castWorld(['cast-rejoin']), castWorld(['cast-rejoin'])]);
    const [other, again] = runs;
    for (const c of runs) { await c.playing(); }
    const session = (c, id) => new c.world.sessions[0].constructor(id); // the world's own Session: what it sends is noted there
    const otherIds = other.identifies(), otherHeld = other.count('cast-rejoin');
    other.cast.sessionListener(session(other, 's9'));
    again.endOnTv();
    await wait(5);
    const againIds = again.identifies(), againHeld = again.count('cast-rejoin');
    again.cast.sessionListener(session(again, again.world.sessions[0].sessionId));
    await wait(10);
    check('0.17 cast-rejoin: another session while connected: Jellyfin\'s own connect and Identify', other.identifies() === otherIds + 1 && other.count('cast-rejoin') === otherHeld, `${other.identifies()} ${other.count('cast-rejoin')}`);
    check('0.17 cast-rejoin: the same session after the cast ended: connected anew (Identify, the Chromecast the player)', again.identifies() === againIds + 1 && again.pm.getCurrentPlayer() === again.player && again.count('cast-rejoin') === againHeld, `${again.identifies()} ${again.count('cast-rejoin')}`);
});
test('cast-rejoin', async check => {
    const c = await castWorld('f=&c=cast-rejoin', { jellyfin: { noReinit: true } });
    await c.playing();
    c.endOnTv();
    await wait(10100);
    check('0.17 cast-rejoin check: the cast ended before the 10 s were up: nothing said', checksOf(c) === '', checksOf(c));
});
test('cast-rejoin', async check => {
    const runs = await Promise.all([castWorld('f=&w=cast-rejoin'), castWorld('f=&w=cast-rejoin', { jellyfin: { rejoin: true } })]);
    for (const c of runs) {
        await c.pick();
        c.receiver.play(EPISODE);
    }
    await wait(10);
    const [buggy, fixed] = runs;
    check('0.17 cast-rejoin watch: the bug reported, the fix back on, and that reconnect held back already', checksOf(buggy) === 'cast-rejoin:bug' && modeOf(buggy.w, 'cast-rejoin') === 'fix' && buggy.world.bar === 'Episode 1' && buggy.identifies() === 1, checksOf(buggy));
    check('0.17 cast-rejoin watch: a Jellyfin without the bug: nothing reported, nothing done, still watching', !fixed.posts.length && modeOf(fixed.w, 'cast-rejoin') === 'watch' && fixed.count('cast-rejoin') === 0 && fixed.world.bar === 'Episode 1');
});
test('cast-rejoin', async check => {
    const c = await castWorld(['cast-rejoin'], { app: false });
    check('0.17 cast-rejoin: not the Android app (Chrome\'s cast library): nothing hooked', !Object.prototype.hasOwnProperty.call(c.cast, 'onSessionConnected') && !Object.prototype.hasOwnProperty.call(c.player, 'seek') && !c.w.__webClientFixes.found.castPlayer);
});
