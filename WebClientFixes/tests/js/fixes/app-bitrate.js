// ================================================================ app-bitrate (jellyfin-android #2227)
'use strict';
const { appliedCount, cases, checksOf, logDetail, modeOf, setup, test, wait } = require('../shared');

// jellyfin-web's appSettings (appSettings.js), and the app's ExoPlayerPlugin.js play(), which reads both bitrates and
// hands them to the app's player before it returns. opts.fallback: a Jellyfin answering something else with nothing saved.
class AppSettings {
    constructor(saved, opts) { this.store = Object.assign({}, saved); this.fallback = opts.fallback || 1500000; }
    get(k) { return this.store[k] === undefined ? null : this.store[k]; }
    set(k, v) { this.store[k] = String(v); }
    enableAutomaticBitrateDetection(inNetwork, mediaType) { return this.get('enableautobitratebitrate-' + mediaType + '-' + inNetwork) !== 'false'; }
    maxStreamingBitrate(inNetwork, mediaType, val) {
        const key = 'maxbitrate-' + mediaType + '-' + inNetwork;
        if (val !== undefined && !(inNetwork && mediaType === 'Audio')) { this.set(key, val); }
        if (inNetwork && mediaType === 'Audio') { return 150000000; }
        return parseInt(this.get(key) || '0', 10) || this.fallback;
    }
}
const appBitrate = async (fixes, saved, opts = {}) => {
    const settings = new AppSettings(saved, opts);
    const exo = {
        appSettings: settings, handed: null,
        async play(options) {
            this.handed = { local: this.appSettings.maxStreamingBitrate(true, 'Video'), remote: this.appSettings.maxStreamingBitrate(false, 'Video') };
            this.saved = opts.saveDuring ? this.appSettings.maxStreamingBitrate(false, 'Video', opts.saveDuring) : null;
            return options;
        }
    };
    const play = exo.play;
    const s = await setup(fixes, { before: win => { if (opts.app !== false) { win.NativeInterface = {}; } if (opts.early) { win.ExoPlayer = exo; } } });
    if (!opts.early) { s.w.ExoPlayer = exo; } // the app's player plugin, made as jellyfin-web loads its plugins
    const run = async () => { await exo.play({ items: [{ Id: 'x' }] }); return exo.handed; };
    const count = () => appliedCount(s.w, 'app-bitrate');
    return Object.assign(s, { settings, exo, play, run, count });
};
test('app-bitrate', async check => {
    const b = await appBitrate(['app-bitrate'], { 'maxbitrate-Video-true': '80000000' });
    const h = await b.run();
    check('0.15 app-bitrate: away from home with nothing saved: the app\'s own Auto (120 Mbps) instead of 1.5 Mbps; home\'s detection left to home', h.remote === 120000000 && h.local === 80000000, JSON.stringify(h));
    check('0.15 app-bitrate: counted', b.count() === 1 && logDetail(b.w, 0) === 'Auto quality away from home with nothing saved: gave the app\'s player its own Auto (120 Mbps) instead of 1.5 Mbps', JSON.stringify(b.w.__webClientFixes.log));
    check('0.15 app-bitrate: only while the player is handed its bitrates: Jellyfin\'s settings as they were, nothing saved', b.settings.maxStreamingBitrate(false, 'Video') === 1500000 && !Object.prototype.hasOwnProperty.call(b.settings, 'maxStreamingBitrate') && b.settings.get('maxbitrate-Video-false') === null);
});
test('app-bitrate', async check => {
    // The app's player handed its bitrates (h: { local, remote }); HOME: a bitrate saved at home only.
    const HOME = { 'maxbitrate-Video-true': '80000000' };
    const detail = b => checksOf(b) + ' ' + JSON.stringify(b.h);
    await Promise.all([
        // What the app's player is handed by the time the call returns: no timer let run first.
        cases(check, appBitrate, async b => { b.h = await b.run(); }, [
            ['0.15 app-bitrate: at home with nothing saved: the app\'s own Auto too (player made before the script)', [['app-bitrate'], { 'maxbitrate-Video-false': '20000000' }, { early: true }], b => b.h.local === 120000000 && b.h.remote === 20000000],
            ['0.15 app-bitrate: a bitrate saved for a network is that network\'s, however low or high', [['app-bitrate'], { 'maxbitrate-Video-false': '400000', 'maxbitrate-Video-true': '2147483647' }], b => b.h.local === 2147483647 && b.h.remote === 400000 && b.count() === 0],
            ['0.15 app-bitrate: nothing saved at all: the app\'s own Auto for both', [['app-bitrate'], {}], b => b.h.local === 120000000 && b.h.remote === 120000000 && b.count() === 2],
            ['0.15 app-bitrate: Auto off away from home: Jellyfin\'s answer left alone', [['app-bitrate'], { 'enableautobitratebitrate-Video-false': 'false', 'maxbitrate-Video-true': '80000000' }], b => b.h.remote === 1500000 && b.h.local === 80000000 && b.count() === 0],
            ['0.15 app-bitrate: a quality chosen in the settings is left alone', [['app-bitrate'], { 'enableautobitratebitrate-Video-false': 'false', 'maxbitrate-Video-false': '3000000', 'maxbitrate-Video-true': '80000000' }], b => b.h.remote === 3000000 && b.count() === 0],
            ['0.15 app-bitrate: a bitrate saved during the call goes through as Jellyfin\'s', [['app-bitrate'], HOME, { saveDuring: 5000000 }], b => b.exo.saved === 5000000 && b.settings.get('maxbitrate-Video-false') === '5000000'],
            ['0.15 app-bitrate: off: the player left alone (1.5 Mbps, the bug)', [[], HOME], b => b.exo.play === b.play && b.h.remote === 1500000]
        ], detail),
        // Checking and watching: the result goes out on a timer, let run.
        cases(check, appBitrate, async b => { b.h = await b.run(); await wait(20); }, [
            ['0.15 app-bitrate check: 1.5 Mbps with nothing saved is the bug (and repaired)', ['f=&c=app-bitrate', HOME], b => checksOf(b) === 'app-bitrate:bug' && b.h.remote === 120000000],
            ['0.15 app-bitrate check: Jellyfin answering something else by itself is a clean pass, its answer kept', ['f=&c=app-bitrate', HOME, { fallback: 20000000 }], b => checksOf(b) === 'app-bitrate:clean' && b.h.remote === 20000000 && b.count() === 0],
            ['0.15 app-bitrate watch: the bug reported, the fix back on and repairing at once', ['f=&w=app-bitrate', HOME], b => checksOf(b) === 'app-bitrate:bug' && modeOf(b.w, 'app-bitrate') === 'fix' && b.h.remote === 120000000]
        ], detail)
    ]);
});
test('app-bitrate', async check => {
    const browser = await appBitrate(['app-bitrate'], { 'maxbitrate-Video-true': '80000000' }, { app: false });
    check('0.15 app-bitrate: not the Android app: nothing hooked', browser.exo.play === browser.play);
});
test('app-bitrate', async check => {
    // The fix failing as it judges a bitrate (here appSettings' enableAutomaticBitrateDetection failing): the app's
    // player handed Jellyfin's answers, nothing thrown into its play, the failure listed.
    const b = await appBitrate(['app-bitrate'], { 'maxbitrate-Video-true': '80000000' });
    b.settings.enableAutomaticBitrateDetection = () => { throw new Error('no setting'); };
    let threw = null, h = null;
    try { h = await b.run(); } catch (e) { threw = e; }
    const failed = b.w.__webClientFixes.failed;
    check('app-bitrate: the fix failing on a bitrate: the player handed Jellyfin\'s answers (1.5 Mbps away, 80 at home), nothing thrown, the failure listed', !threw && h && h.remote === 1500000 && h.local === 80000000 && b.count() === 0 && failed.includes('could not hook the app player\'s bitrate: no setting'), threw + ' ' + JSON.stringify(h) + ' ' + failed.join(' | '));
});
