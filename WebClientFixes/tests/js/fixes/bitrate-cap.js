// ================================================================ bitrate-cap (#8554)
'use strict';
const { appliedCount, checks, checksOf, modeOf, reported, setup, test, wait } = require('../shared');

// The browser's downlinkMax (Mbps, a getter on NetworkInformation.prototype, as in Chrome on Android), and
// jellyfin-web's bitrate detection (bitrateTest.ts normalizeReturnBitrate + getMaxBandwidth): the measured bitrate
// less 30%, capped by downlinkMax (12.x: divided by 8 first), saved by appSettings away from home.
const bitrateSetup = async (query, opts = {}) => {
    const s = await setup(query, {
        before: win => {
            if (opts.desktop) { return; }
            class NetworkInformation { get downlinkMax() { return this._max; } }
            win.NetworkInformation = NetworkInformation;
            const conn = new NetworkInformation();
            conn._max = 100;
            Object.defineProperty(win.navigator, 'connection', { value: conn, configurable: true });
        }
    });
    s.link = mbps => { s.w.navigator.connection._max = mbps; };
    const getMaxBandwidth = () => {
        const connection = s.w.navigator.connection;
        if (connection) {
            let max = connection.downlinkMax;
            if (max && max > 0 && max < Number.POSITIVE_INFINITY) {
                if (!opts.fixed) { max /= 8; } // the bug
                max *= 1000000;
                max *= 0.7;
                return max;
            }
        }
        return null;
    };
    // One detection: measured bits per second in, the saved result out.
    s.detect = (measured, home = false) => {
        let result = Math.min(Math.round(measured * 0.7), 2147483647);
        const maxRate = getMaxBandwidth();
        if (maxRate) { result = Math.min(result, maxRate); }
        if (home) { result = Math.max(result, 140000000); }
        s.w.localStorage.setItem('maxbitrate-Video-' + home, result);
        return result;
    };
    return s;
};
test('bitrate-cap', async check => {
    const s = await bitrateSetup(['bitrate-cap']);
    check('bitrate: 5G (100 Mbps), 40 Mbps measured: 28 Mbps, not Jellyfin\'s 8.75', s.detect(40e6) === 28e6 && appliedCount(s.w, 'bitrate-cap') === 1);
    await wait(30);
    check('bitrate: reported, with the link speed', s.posts.length === 1 && reported(s.posts)[0].Fix === 'bitrate-cap' && /100 Mbps link: 28 Mbps, where Jellyfin's cap stops at 8\.75/.test(reported(s.posts)[0].Detail), JSON.stringify(s.posts.map(p => p.body)));
    s.link(2);
    check('bitrate: the link reported as 2 Mbps: capped at 1.4, not 0.175', s.detect(40e6) === 1400000 && appliedCount(s.w, 'bitrate-cap') === 2);
    s.link(100);
    check('bitrate: measured below even Jellyfin\'s cap: nothing changes, nothing counted', s.detect(1e6) === 700000 && appliedCount(s.w, 'bitrate-cap') === 2);
    s.w.localStorage.setItem('maxbitrate-Video-false', 28e6);
    check('bitrate: saved again without a new detection (Jellyfin\'s hour-long cache): counted once', appliedCount(s.w, 'bitrate-cap') === 2);
    check('bitrate: at home (Jellyfin allows 140 Mbps there): left alone', s.detect(40e6, true) === 140e6 && appliedCount(s.w, 'bitrate-cap') === 2);
    check('bitrate: other settings saved as they are', (s.w.localStorage.setItem('x', 'y'), s.w.localStorage.getItem('x') === 'y'));
});
test('bitrate-cap', async check => {
    const s = await bitrateSetup([]);
    check('bitrate: switched off: Jellyfin\'s 8.75 Mbps cap stays', s.detect(40e6) === 8750000 && s.w.navigator.connection.downlinkMax === 100);
});
test('bitrate-cap', async check => {
    const s = await bitrateSetup(['bitrate-cap'], { desktop: true });
    check('bitrate: no downlinkMax (desktop browsers): nothing to do, nothing breaks', s.detect(40e6) === 28e6 && !appliedCount(s.w, 'bitrate-cap'));
    check('0.15 bitrate: ...and saved settings aren\'t looked at there (localStorage.setItem left as it is)', !s.w.Storage.prototype.setItem.__wcfBitrate);
});
test('bitrate-cap', async check => {
    const s = await bitrateSetup('f=&c=bitrate-cap');
    s.detect(40e6);
    await wait(30);
    check('bitrate check: the cap didn\'t matter (28 of 70 Mbps): nothing told, still fixed', checks(s.posts).length === 0 && appliedCount(s.w, 'bitrate-cap') === 1, checksOf(s));
    check('bitrate check: at the cap Jellyfin\'s division by 8 gives: "bug"', s.detect(150e6) === 70e6 && (await wait(30), checksOf(s) === 'bitrate-cap:bug'), checksOf(s));
});
test('bitrate-cap', async check => {
    // At home a detection reads downlinkMax and is saved as -true; within the hour, away from home, Jellyfin saves its
    // cached 140 Mbps as -false without reading downlinkMax again: that tells nothing (review).
    const s = await bitrateSetup('f=&c=bitrate-cap');
    s.link(72);
    s.detect(200e6, true);
    s.w.localStorage.setItem('maxbitrate-Video-false', '140000000');
    await wait(30);
    check('0.15 bitrate check: a home read doesn\'t count for a later save away from home', checks(s.posts).length === 0, checksOf(s));
});
test('bitrate-cap', async check => {
    // A read for a detection Jellyfin keeps without saving (the one at sign-in), then a save minutes later: tells nothing.
    const s = await bitrateSetup('f=&c=bitrate-cap');
    const realNow = s.w.Date.now();
    void s.w.navigator.connection.downlinkMax;
    s.w.Date.now = () => realNow + 6000;
    s.w.localStorage.setItem('maxbitrate-Video-false', '70000000');
    await wait(30);
    check('0.15 bitrate check: a read seconds older than the save doesn\'t count', checks(s.posts).length === 0, checksOf(s));
});
test('bitrate-cap', async check => {
    const s = await bitrateSetup('f=&c=bitrate-cap', { fixed: true });
    s.detect(150e6);
    await wait(30);
    check('bitrate check: past that cap: Jellyfin no longer divides: clean, nothing counted', checksOf(s) === 'bitrate-cap:clean' && !appliedCount(s.w, 'bitrate-cap'), checksOf(s));
});
test('bitrate-cap', async check => {
    const s = await bitrateSetup('f=&w=bitrate-cap');
    check('bitrate watch: Jellyfin\'s own cap (8.75 Mbps)', s.detect(40e6) === 8750000);
    await wait(30);
    check('bitrate watch: ...is the bug: told, and the fix is on again', checksOf(s) === 'bitrate-cap:bug' && modeOf(s.w, 'bitrate-cap') === 'fix', checksOf(s));
    check('bitrate watch: ...from the next detection on', s.detect(40e6) === 28e6);
});
test('bitrate-cap', async check => {
    const s = await bitrateSetup('f=&w=bitrate-cap', { fixed: true });
    s.detect(40e6);
    await wait(30);
    check('bitrate watch: Jellyfin fixed: nothing told or done', s.posts.length === 0 && modeOf(s.w, 'bitrate-cap') === 'watch');
});
