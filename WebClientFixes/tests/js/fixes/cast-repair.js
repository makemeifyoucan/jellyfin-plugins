// ================================================================ cast-repair (jellyfin-android #1842, jellyfin-web #35)
'use strict';
const { castWorld, checks, checksOf, EPISODE, modeOf, settle, test, wait } = require('../shared');

// castWorld (the shared helpers), in Chrome on a computer unless opts.app: picked, then something plays on
// it; then Disconnect, and the Chromecast plays on (its progress still reaches Jellyfin's cast player).
const castDisconnected = async (fixes, opts = {}) => {
    const c = await castWorld(fixes, Object.assign({ app: false }, opts));
    await c.playing();
    c.disconnect();
    c.receiver.progress(80);
    await wait(10);
    return c;
};
test('cast-repair', async check => {
    const c = await castDisconnected(['cast-repair']);
    check('0.17 cast-repair: Disconnect: this device\'s player again, the Chromecast still connected and playing on', c.pm.getCurrentPlayer() === null && c.world.bar === null && c.cast.deviceState === 1 && c.cast.session.status === 'connected' && c.player.currentTime() === 80000);
    check('0.17 cast-repair: ...nothing done yet: the first pick, with no session from before, was Jellyfin\'s own', c.count('cast-repair') === 0 && c.world.requests === 1);
    await c.pick();
    check('0.17 cast-repair: picking the Chromecast again takes it back: the player again, no refusal', c.pm.getCurrentPlayer() === c.player && c.world.pairErrors === 0);
    check('0.17 cast-repair: ...the same session, no device list (requestSession) shown', c.world.requests === 1 && c.cast.session === c.world.sessions[0]);
    check('0.17 cast-repair: ...the playing bar shows what plays, where it is', c.world.bar === 'Episode 1' && c.player.currentTime() === 80000, String(c.world.bar));
    check('0.17 cast-repair: ...counted', c.count('cast-repair') === 1 && c.details('cast-repair')[0] === 'took the Chromecast back as the player: its session from before was still connected', JSON.stringify(c.details('cast-repair')));
    c.receiver.progress(90);
    await wait(10);
    check('0.17 cast-repair: ...and it is followed as before', c.player.currentTime() === 90000 && c.world.bar === 'Episode 1');
});
test('cast-repair', async check => {
    const c = await castDisconnected([]);
    await c.pick();
    check('0.17 cast-repair: off: picking the Chromecast again is refused, nothing happens (the bug)', c.pm.getCurrentPlayer() === null && c.world.pairErrors === 1 && c.world.requests === 1 && c.world.bar === null);
    check('0.17 cast-repair: off: nothing hooked', !Object.prototype.hasOwnProperty.call(c.player, 'tryPair'));
});
test('cast-repair', async check => {
    const c = await castDisconnected(['cast-repair']);
    c.world.sessions[0].status = 'stopped'; // ended without the cast player hearing of it
    await c.pick();
    check('0.17 cast-repair: a session that ended meanwhile is cleared and a Chromecast asked for again', c.world.requests === 2 && c.cast.session === c.world.sessions[1] && c.cast.deviceState === 1);
    check('0.17 cast-repair: ...paired as a new connection: the player, identified', c.pm.getCurrentPlayer() === c.player && c.world.pairErrors === 0 && c.identifies() === 2 && c.world.activations === 0);
    check('0.17 cast-repair: ...counted', c.count('cast-repair') === 1 && c.details('cast-repair')[0] === 'cleared a Chromecast session that had ended, and asked for a Chromecast again', JSON.stringify(c.details('cast-repair')));
});
test('cast-repair', async check => {
    const c = await castDisconnected(['cast-repair']);
    c.world.sessions[0].status = 'stopped';
    c.world.noChoice = true; // the device list closed without a Chromecast picked
    await c.pick();
    check('0.17 cast-repair: ...and no Chromecast chosen then: Jellyfin\'s refusal as before', c.pm.getCurrentPlayer() === null && c.world.pairErrors === 1 && c.cast.deviceState === 3);
});
test('cast-repair', async check => {
    const c = await castWorld('f=&c=cast-repair', { app: false });
    await c.pick();
    check('0.17 cast-repair check: a pick with no session from before tells nothing', checksOf(c) === '' && c.pm.getCurrentPlayer() === c.player);
    await c.pick(); // as auto-cast does at start-up, with the Chromecast the player already
    check('0.17 cast-repair check: ...nor one with the Chromecast the player already: Jellyfin\'s refusal left alone', checksOf(c) === '' && c.world.pairErrors === 1 && c.count('cast-repair') === 0 && c.pm.getCurrentPlayer() === c.player);
    c.receiver.play(EPISODE);
    await wait(10);
    await settle();
    c.disconnect();
    await c.pick();
    check('0.17 cast-repair check: 12.4 refusing the pick after Disconnect is the bug (and answered)', checksOf(c) === 'cast-repair:bug' && c.pm.getCurrentPlayer() === c.player && c.world.bar === 'Episode 1', checksOf(c));
    check('0.17 cast-repair check: ...saying the session was still connected', /still connected$/.test(c.w.__webClientFixes.checks[0].detail), c.w.__webClientFixes.checks[0].detail);
});
test('cast-repair', async check => {
    const runs = await Promise.all([castDisconnected('f=&c=cast-repair', { jellyfin: { pair: 'rejoins' } }), castDisconnected('f=&c=cast-repair', { jellyfin: { pair: 'asks' } })]);
    for (const c of runs) {
        await c.pick();
    }
    const [rejoins, asks] = runs;
    check('0.17 cast-repair check: a Jellyfin taking the session back by itself is a clean pass, left alone', checksOf(rejoins) === 'cast-repair:clean' && rejoins.count('cast-repair') === 0 && rejoins.pm.getCurrentPlayer() === rejoins.player, checksOf(rejoins));
    check('0.17 cast-repair check: so is one asking for a Chromecast (the device list)', checksOf(asks) === 'cast-repair:clean' && asks.count('cast-repair') === 0 && asks.world.requests === 2 && asks.pm.getCurrentPlayer() === asks.player, checksOf(asks));
    check('0.17 cast-repair check: ...Jellyfin\'s launchApp its own again', runs.every(c => !Object.prototype.hasOwnProperty.call(c.cast, 'launchApp')));
});
test('cast-repair', async check => {
    const runs = await Promise.all([castDisconnected('f=&w=cast-repair'), castDisconnected('f=&w=cast-repair', { jellyfin: { pair: 'rejoins' } })]);
    for (const c of runs) {
        await c.pick();
    }
    const [buggy, fixed] = runs;
    check('0.17 cast-repair watch: the refusal reported, the fix back on, and that pick answered', checksOf(buggy) === 'cast-repair:bug' && modeOf(buggy.w, 'cast-repair') === 'fix' && buggy.pm.getCurrentPlayer() === buggy.player && buggy.count('cast-repair') === 1, checksOf(buggy));
    check('0.17 cast-repair watch: a Jellyfin without the bug: nothing reported, nothing done, still watching', !fixed.posts.length && modeOf(fixed.w, 'cast-repair') === 'watch' && fixed.count('cast-repair') === 0 && fixed.pm.getCurrentPlayer() === fixed.player);
});
test('cast-repair', async check => {
    const c = await castDisconnected(['cast-repair'], { app: true });
    check('0.17 cast-repair: in the Android app (its bridge, playbackManager from the app too): Disconnect leaves the session connected', c.w.__webClientFixes.found.playbackManager && c.pm.getCurrentPlayer() === null && c.cast.deviceState === 1);
    await c.pick();
    check('0.17 cast-repair: ...and picking the Chromecast again takes it back', c.pm.getCurrentPlayer() === c.player && c.world.bar === 'Episode 1' && c.world.pairErrors === 0 && c.count('cast-repair') === 1);
});
test('cast-repair', async check => {
    // 12.4 in the app without the fixes: after Disconnect, the next playbackstart's reconnect makes the Chromecast the
    // player again, and its Identify then hides the bar
    const off = await castDisconnected([], { app: true });
    const closed = off.world.closed;
    off.receiver.play(EPISODE);
    await wait(10);
    await settle();
    check('0.17 cast fixes: off, in the app: a reconnect after Disconnect takes the Chromecast back as the player, with no playing bar', off.pm.getCurrentPlayer() === off.player && off.world.bar === null && off.world.closed === closed + 1, closed + ' ' + off.world.closed);
    off.w.close();
    const c = await castDisconnected(['cast-rejoin', 'cast-repair'], { app: true });
    c.receiver.play(EPISODE); // a pause and resume on the TV, after Disconnect
    await wait(10);
    await settle();
    check('0.17 cast fixes: both, in the app: a reconnect after Disconnect leaves Disconnect be', c.pm.getCurrentPlayer() === null && c.count('cast-rejoin') === 2 && c.world.closed === 0);
    await c.pick();
    check('0.17 cast fixes: ...picking the Chromecast takes it back, with the playing bar', c.pm.getCurrentPlayer() === c.player && c.world.bar === 'Episode 1' && c.count('cast-repair') === 1);
    c.receiver.play(EPISODE);
    await wait(10);
    await settle();
    check('0.17 cast fixes: ...and the next reconnect keeps it', c.pm.getCurrentPlayer() === c.player && c.world.bar === 'Episode 1' && c.world.closed === 0 && c.count('cast-rejoin') === 3 && c.identifies() === 1);
});
test('cast-repair', async check => {
    const c = await castWorld(['cast-repair'], { app: false });
    const wrapped = c.player.tryPair;
    const bare = { tryPair() {} }, bareTry = bare.tryPair;
    const errors = []; // a listener's failure doesn't reach dispatchEvent's caller: the window's error event hears it
    c.w.addEventListener('error', e => errors.push(String(e.error || e.message)));
    c.doc.dispatchEvent(new c.w.CustomEvent('chromecastloaded'));
    c.doc.dispatchEvent(new c.w.CustomEvent('chromecastloaded', { detail: { player: bare } }));
    check('0.17 cast-repair: a chromecastloaded without a cast player: nothing failed, nothing hooked', errors.length === 0 && bare.tryPair === bareTry && !('__wcfRepair' in bare) && c.w.__webClientFixes.found.castPlayer === true, errors.join());
    const second = { _castPlayer: { deviceState: 0 }, tryPair: () => Promise.resolve() };
    c.doc.dispatchEvent(new c.w.CustomEvent('chromecastloaded', { detail: { player: second } }));
    c.doc.dispatchEvent(new c.w.CustomEvent('chromecastloaded', { detail: { player: c.player } }));
    check('0.17 cast-repair: each cast player (one a sign-in) hooked once', Object.prototype.hasOwnProperty.call(second, '__wcfRepair') && c.player.tryPair === wrapped && c.player.__wcfRepair === true);
});

test('cast-repair', async check => {
    const c = await castDisconnected('f=&c=cast-repair', { jellyfin: { pair: 'asks' } });
    c.world.noChoice = true;
    await c.pick();
    check('0.17 cast-repair check: Jellyfin asks for a Chromecast, the list closed with none picked: a clean pass, its refusal left alone', checksOf(c) === 'cast-repair:clean' && c.count('cast-repair') === 0 && c.pm.getCurrentPlayer() === null, `${checks(c.posts)} ${c.count('cast-repair')}`);
});
