// ================================================================ pause-key (#8484)
'use strict';
const { appliedCount, checksOf, jellyfinEvents, logDetail, modeOf, reported, setup, test, wait } = require('../shared');

// jellyfin-web's key handler (keyboardNavigation.js): on window, bubbling, added after this script; names a key
// by keyCode first, then code; acts on Pause and marks it handled. 12.x lost 19: 'Pause' from its table.
const pauseSetup = async (query, opts = {}) => {
    const s = await setup(query);
    s.pauses = 0;
    const names = opts.fixed ? { 19: 'Pause', 415: 'MediaPlay' } : { 415: 'MediaPlay' };
    s.w.addEventListener('keydown', e => {
        if (e.defaultPrevented || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey) { return; }
        const key = names[e.keyCode] || e.code || '';
        if (key === 'Pause') { s.pauses++; e.preventDefault(); }
    });
    // A remote key as the TV sends it.
    s.press = (keyCode, code, init = {}) => {
        const e = new s.w.KeyboardEvent('keydown', Object.assign({ code, bubbles: true, cancelable: true }, init));
        Object.defineProperty(e, 'keyCode', { value: keyCode });
        s.doc.body.dispatchEvent(e);
        return e;
    };
    return s;
};
test('pause-key', async check => {
    const s = await pauseSetup(['pause-key']);
    s.press(19, '');
    await wait(20);
    check('pause: the bare Pause key Jellyfin ignored is passed on, and pauses', s.pauses === 1 && appliedCount(s.w, 'pause-key') === 1);
    await wait(30);
    check('pause: reported to the server', s.posts.length === 1 && reported(s.posts)[0].Fix === 'pause-key' && /keyCode 19/.test(reported(s.posts)[0].Detail));
    s.press(19, '');
    await wait(20);
    check('pause: every press, not only the first', s.pauses === 2 && appliedCount(s.w, 'pause-key') === 2);
});
test('pause-key', async check => {
    const s = await pauseSetup(['pause-key'], { fixed: true });
    s.press(19, '');
    await wait(20);
    check('pause: Jellyfin handling it itself: one pause, nothing passed on', s.pauses === 1 && !appliedCount(s.w, 'pause-key'));
});
test('pause-key', async check => {
    const s = await pauseSetup(['pause-key']);
    s.press(19, 'Pause');
    s.press(19, '', { shiftKey: true });
    s.press(415, '');
    await wait(20);
    check('pause: newer firmware (code "Pause"), modified keys and other keys left alone', s.pauses === 1 && !appliedCount(s.w, 'pause-key'));
});
test('pause-key', async check => {
    const s = await pauseSetup([]);
    s.press(19, '');
    await wait(20);
    check('pause: switched off: the press stays Jellyfin\'s (ignored)', s.pauses === 0 && s.posts.length === 0);
});
test('pause-key', async check => {
    const s = await pauseSetup('f=&c=pause-key');
    s.press(19, '');
    await wait(50);
    check('pause check: ignored by Jellyfin: "bug" told, and still passed on', checksOf(s) === 'pause-key:bug' && s.pauses === 1, checksOf(s));
});
test('pause-key', async check => {
    const s = await pauseSetup('f=&c=pause-key', { fixed: true });
    s.press(19, '');
    s.press(19, '');
    await wait(50);
    check('pause check: handled by Jellyfin: one clean pass (at most one an hour)', checksOf(s) === 'pause-key:clean' && s.pauses === 2, checksOf(s));
});
test('pause-key', async check => {
    // The server counts one clean pass an hour per device and fix (CleanSpacing): a device sends no more than that.
    const s = await pauseSetup('f=&c=pause-key', { fixed: true });
    s.press(19, '');
    await wait(11 * 60000);
    s.press(19, '');
    await wait(20);
    check('0.15 pause check: a clean pass 11 minutes after the last isn\'t sent (the server wouldn\'t count it)', checksOf(s) === 'pause-key:clean', checksOf(s));
    await wait(50 * 60000);
    s.press(19, '');
    await wait(20);
    check('0.15 pause check: ...one an hour after it is', checksOf(s) === 'pause-key:clean,pause-key:clean', checksOf(s));
});
// Whose word a check's result is: the server takes it as the word of who is signed in as it is sent, and jellyfin-web
// signs out and in without loading the page again (utils/dashboard.js logout).
// A sign-in is announced as jellyfin-web's connection manager announces it ('localusersignedin', with the user).
const asUser = s => {
    s.w.Events = s.w.Events || jellyfinEvents();
    return user => {
        s.w.ApiClient.getCurrentUserId = () => user;
        s.w.ApiClient.accessToken = () => user;
        if (user) { s.w.Events.trigger({}, 'localusersignedin', [{ Id: user }]); }
    };
};
test('pause-key', async check => {
    // Whose a clean pass after a sign-out is doesn't hang on what the script happened to look at meanwhile: a user
    // who signed in and out with nothing checked is still the one who signed out.
    const s = await pauseSetup('f=&c=pause-key', { fixed: true }), signIn = asUser(s);
    signIn('admin');
    s.press(19, '');
    await wait(1000);
    signIn(null);
    signIn('kid');
    signIn(null);
    await wait(3600000);
    s.press(19, '');
    await wait(1000);
    signIn('admin');
    await wait(61000);
    const asAdmin = checksOf(s);
    signIn('kid');
    await wait(61000);
    check('said: a clean pass after the sign-out of a user nothing was checked for: theirs, not the user\'s before them', asAdmin === 'pause-key:clean' && checksOf(s) === asAdmin + ',' + asAdmin, asAdmin + ' ' + checksOf(s));
});
test('pause-key', async check => {
    const s = await pauseSetup('f=&c=pause-key', { fixed: true });
    s.w.ApiClient.getCurrentUserId = () => 'kid';
    s.press(19, '');
    await wait(1000);
    s.w.ApiClient.getCurrentUserId = () => null;
    s.w.ApiClient.accessToken = () => null;
    await wait(3600000);
    s.press(19, '');
    await wait(1000);
    s.w.ApiClient.getCurrentUserId = () => 'kid';
    s.w.ApiClient.accessToken = () => 'kid';
    await wait(61000);
    check('said: after a sign-out with no sign-in announced on the page: nobody\'s word, not told', checksOf(s) === 'pause-key:clean', checksOf(s));
});
test('pause-key', async check => {
    const s = await pauseSetup('f=&c=pause-key', { fixed: true }), signIn = asUser(s);
    for (const user of ['kid', 'kid', 'admin', 'kid']) {
        signIn(user);
        s.press(19, '');
        await wait(1000);
    }
    check('said: a clean pass an hour for each user signed in on the page', checksOf(s) === 'pause-key:clean,pause-key:clean', checksOf(s));
});
for (const [fixed, next, again] of [[true, 'kid', true], [true, 'admin', false], [true, null, false], [false, 'admin', true]]) {
    test('pause-key', async check => {
        const s = await pauseSetup('f=&c=pause-key', { fixed }), signIn = asUser(s), told = 'pause-key:' + (fixed ? 'clean' : 'bug');
        const ajax = s.w.ApiClient.ajax;
        s.w.ApiClient.ajax = function (r) { ajax.apply(this, arguments); return Promise.reject(new TypeError('Failed to fetch')); };
        signIn('kid');
        s.press(19, '');
        await wait(50);
        s.w.ApiClient.ajax = ajax;
        const first = checksOf(s) === told;
        signIn(next);
        await wait(61000);
        signIn('admin');
        await wait(180000);
        check('said: a ' + told + ' the server didn\'t take from one user, ' + (next || 'nobody') + ' signed in a minute later: ' + (again ? 'sent again' : 'dropped, never sent as another user\'s word'),
            first && checksOf(s) === (again ? told + ',' + told : told), first + ' ' + checksOf(s));
    });
}
test('pause-key', async check => {
    const s = await pauseSetup('f=&c=pause-key', { fixed: true }), signIn = asUser(s);
    signIn(null);
    s.press(19, '');
    await wait(1000);
    signIn('admin');
    await wait(5000);
    check('said: a clean pass seen before anyone signed in on the page: nobody\'s word, never sent', checksOf(s) === '', checksOf(s));
    s.press(19, '');
    await wait(1000);
    const own = checksOf(s);
    signIn(null);
    await wait(3600000);
    s.press(19, '');
    await wait(1000);
    signIn('kid');
    await wait(5000);
    const asKid = checksOf(s);
    signIn('admin');
    await wait(61000);
    check('said: ...one seen after a sign-out: held for the user who signed out, never sent as the next one\'s', own === 'pause-key:clean' && asKid === own && checksOf(s) === own + ',' + own, own + ' ' + asKid + ' ' + checksOf(s));
});
test('pause-key', async check => {
    const s = await pauseSetup('f=&c=pause-key', { fixed: true }), signIn = asUser(s);
    const ajax = s.w.ApiClient.ajax;
    s.w.ApiClient.ajax = () => Promise.reject(new TypeError('Failed to fetch'));
    signIn('kid');
    s.press(19, '');
    await wait(50);
    s.w.ApiClient.ajax = ajax;
    signIn('admin');
    await wait(12 * 60000);
    const meanwhile = checksOf(s);
    signIn('kid');
    s.press(19, '');
    await wait(1000);
    check('said: a clean pass given up on (its user not back within ten minutes) doesn\'t hold back that user\'s next one', meanwhile === '' && checksOf(s) === 'pause-key:clean', meanwhile + ' ' + checksOf(s));
});
test('pause-key', async check => {
    const s = await pauseSetup('f=&w=pause-key');
    s.press(19, '');
    await wait(50);
    check('pause watch: the bug is back: told, the fix is on again here, and this press pauses', checksOf(s) === 'pause-key:bug' && modeOf(s.w, 'pause-key') === 'fix' && s.pauses === 1, checksOf(s));
});
test('pause-key', async check => {
    const s = await pauseSetup('f=&w=pause-key', { fixed: true });
    s.press(19, '');
    await wait(50);
    check('pause watch: handled by Jellyfin: nothing told or done', s.posts.length === 0 && s.pauses === 1 && modeOf(s.w, 'pause-key') === 'watch');
});
test('pause-key', async check => {
    // 0.12: keyCode 19 with a code other than "Pause" is the Pause key too.
    const s = await pauseSetup(['pause-key']);
    s.press(19, 'MediaPause');
    await wait(20);
    check('0.12 pause: keyCode 19 with another code Jellyfin ignores is passed on too', s.pauses === 1 && /keyCode 19, code MediaPause/.test(logDetail(s.w, 0)), JSON.stringify(s.w.__webClientFixes.log));
});
