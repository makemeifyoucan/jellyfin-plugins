// ================================================================ native-subtitles (#6728, #8621)
'use strict';
const { appliedCount, checks, checksOf, logDetail, modeOf, reported, setup, test, UA, wait } = require('../shared');

const KEY = 'u1-localplayersubtitleappearance3';
const subsSetup = async (ua, fixes = ['native-subtitles']) => {
    const env = await setup(fixes, { ua: ua });
    // the player page: jellyfin-web's video element inside its container
    env.openPlayer = () => {
        const c = env.doc.createElement('div');
        c.className = 'videoPlayerContainer';
        const v = env.doc.createElement('video');
        v.className = 'htmlvideoplayer';
        c.appendChild(v);
        env.doc.body.appendChild(c);
        return c;
    };
    env.read = () => env.w.localStorage.getItem(KEY);
    env.styling = () => JSON.parse(env.read() || '{}').subtitleStyling;
    return env;
};
test('native-subtitles', async check => {
    const s = await subsSetup(UA.chrome);
    s.w.localStorage.setItem(KEY, JSON.stringify({ subtitleStyling: 'Auto', textSize: 'larger', verticalPosition: -4 }));
    check('subs: outside the player Auto stays Auto', s.styling() === 'Auto' && !appliedCount(s.w, 'native-subtitles'));
    const player = s.openPlayer();
    const during = JSON.parse(s.read());
    check('subs: in the player Auto reads as Custom on desktop Chrome, other settings kept', during.subtitleStyling === 'Custom' && during.textSize === 'larger' && during.verticalPosition === -4);
    s.read(); s.read();
    check('subs: counted once per video', appliedCount(s.w, 'native-subtitles') === 1 && /Auto: Jellyfin's subtitle element \(Chrome 157\)/.test(logDetail(s.w, 0)));
    await wait(50);
    check('subs: reported', reported(s.posts).some(p => p.Fix === 'native-subtitles'));
    check('subs: the stored setting is never changed', JSON.parse(s.w.localStorage[KEY]).subtitleStyling === 'Auto');
    player.remove();
    check('subs: player closed: Auto again', s.styling() === 'Auto');
    s.openPlayer();
    s.read();
    check('subs: a new video counts again', appliedCount(s.w, 'native-subtitles') === 2);
});
test('native-subtitles', async check => {
    const s = await subsSetup(UA.chrome);
    s.openPlayer();
    check('subs: nothing stored yet: Custom in the player', s.styling() === 'Custom');
    s.w.localStorage.setItem(KEY, JSON.stringify({ subtitleStyling: 'Native', textSize: 'large' }));
    const native = s.read();
    check('subs: Native chosen: left exactly as stored', native === JSON.stringify({ subtitleStyling: 'Native', textSize: 'large' }));
    s.w.localStorage.setItem(KEY, JSON.stringify({ subtitleStyling: 'Custom' }));
    check('subs: Custom chosen: left alone', s.styling() === 'Custom');
    s.w.localStorage.setItem(KEY, '{not json');
    check('subs: unreadable value returned as stored', s.read() === '{not json');
    s.w.localStorage.setItem('u1-somethingelse', '{"subtitleStyling":"Auto"}');
    s.w.sessionStorage.setItem(KEY, '{"subtitleStyling":"Auto"}');
    check('subs: other keys and sessionStorage untouched', s.w.localStorage.getItem('u1-somethingelse') === '{"subtitleStyling":"Auto"}' && s.w.sessionStorage.getItem(KEY) === '{"subtitleStyling":"Auto"}');
});
test('native-subtitles', async check => {
    // jellyfin-web's userSettings.getSubtitleAppearanceSettings: Object.assign(defaults, JSON.parse(get(key) || '{}')),
    // with one shared defaults object. A Custom read in the player must not stick for the settings page afterwards.
    const s = await subsSetup(UA.chrome);
    const defaults = { verticalPosition: -3, aspectMode: 'contain' };
    const jellyfinRead = () => Object.assign(defaults, JSON.parse(s.w.localStorage.getItem(KEY) || '{}'));
    const player = s.openPlayer();
    const inPlayer = jellyfinRead().subtitleStyling;
    player.remove();
    const onSettingsPage = jellyfinRead().subtitleStyling;
    check('subs: Jellyfin\'s shared defaults don\'t keep Custom after the player (settings page shows Auto)', inPlayer === 'Custom' && onSettingsPage === 'Auto', inPlayer + ' / ' + onSettingsPage);
});
test('native-subtitles', async check => {
    const s = await subsSetup(UA.edge);
    s.openPlayer();
    check('subs: Edge (Chromium) switched too', s.styling() === 'Custom' && /\(Edge 157\)/.test(logDetail(s.w, 0)));
});
for (const name of ['firefox', 'safari', 'android', 'webview', 'webos']) {
    test('native-subtitles', async check => {
        const s = await subsSetup(UA[name]);
        s.openPlayer();
        check('subs: ' + name + ' not switched (Jellyfin picks there already, or not affected)', s.read() === null && !appliedCount(s.w, 'native-subtitles'));
        check('0.14 subs: ' + name + ': storage not even wrapped (the bug is desktop Chromium\'s)', !s.w.Storage.prototype.getItem.__wcfSubtitles);
    });
}
test('native-subtitles', async check => {
    const s = await subsSetup(UA.chrome, ['wake-audio']);
    s.openPlayer();
    check('subs switched off: localStorage untouched', !s.w.Storage.prototype.getItem.__wcfSubtitles && s.read() === null);
});

// Checking: seeing once what Jellyfin's own "Auto" picks
const tracksOf = v => { const list = []; Object.defineProperty(v, 'textTracks', { value: list, configurable: true }); return list; };
test('native-subtitles', async check => {
    const s = await subsSetup(UA.chrome, 'f=&c=native-subtitles');
    s.w.localStorage.setItem(KEY, JSON.stringify({ subtitleStyling: 'Auto', textSize: 'larger' }));
    check('subs check: outside the player: Auto', s.styling() === 'Auto');
    const player = s.openPlayer();
    const tracks = tracksOf(player.querySelector('video'));
    check('subs check: the first video reads Jellyfin\'s own Auto', s.styling() === 'Auto' && s.styling() === 'Auto' && !appliedCount(s.w, 'native-subtitles'));
    tracks.push({ label: 'manualTrack', mode: 'showing' }); // jellyfin-web's native path
    await wait(400);
    check('subs check: the browser\'s text track: told "bug"', checksOf(s) === 'native-subtitles:bug' && /\(Chrome 157\)/.test(s.posts.find(p => p.body.Result).body.Detail), checksOf(s));
    check('subs check: then the fix is back: Custom', s.styling() === 'Custom' && appliedCount(s.w, 'native-subtitles') === 1);
    player.remove();
    s.openPlayer();
    check('subs check: no second look this page', s.styling() === 'Custom' && checks(s.posts).length === 1);
});
test('native-subtitles', async check => {
    const s = await subsSetup(UA.chrome, 'f=&c=native-subtitles');
    const player = s.openPlayer();
    tracksOf(player.querySelector('video'));
    check('subs check: nothing stored: Auto for the look', s.styling() === 'Auto');
    const box = s.doc.createElement('div');
    box.className = 'videoSubtitles';
    box.innerHTML = '<div class="videoSubtitlesInner"></div>';
    player.appendChild(box); // jellyfin-web's own subtitle element
    await wait(400);
    check('subs check: Jellyfin\'s own element: told "fixed", and the fix stands down', checksOf(s) === 'native-subtitles:fixed' && modeOf(s.w, 'native-subtitles') === 'off', checksOf(s));
    const W = s.w.__webClientFixes;
    check('0.17.1 subs check: ...through the shared fixed(), listed in the device\'s checks with what it saw', W.checks.length === 1 && W.checks[0].result === 'fixed' && /Jellyfin's subtitle element \(Chrome 157\)/.test(W.checks[0].detail), JSON.stringify(W.checks));
    check('subs check: ...reads as stored from then on', s.read() === null);
    const qs = s.doc.querySelector;
    let looks = 0;
    s.doc.querySelector = function () { looks++; return qs.apply(this, arguments); };
    s.w.localStorage.setItem(KEY, JSON.stringify({ subtitleStyling: 'Auto' }));
    check('0.15 subs check: ...without even looking at the page', s.styling() === 'Auto' && looks === 0, String(looks));
});
test('native-subtitles', async check => {
    // A subtitle element left from before the look isn't Jellyfin choosing it.
    const s = await subsSetup(UA.chrome, 'f=&c=native-subtitles');
    const old = s.doc.createElement('div');
    old.className = 'videoSubtitles';
    old.innerHTML = '<div class="videoSubtitlesInner"></div>';
    s.doc.body.appendChild(old);
    const player = s.openPlayer();
    const tracks = tracksOf(player.querySelector('video'));
    s.read();
    await wait(400);
    tracks.push({ label: 'manualTrack', mode: 'showing' });
    await wait(400);
    check('subs check: an element already there doesn\'t count; the browser\'s track then does', checksOf(s) === 'native-subtitles:bug', checksOf(s));
});
test('native-subtitles', async check => {
    const s = await subsSetup(UA.chrome, 'f=&c=native-subtitles');
    for (let i = 0; i < 3; i++) {
        const player = s.openPlayer();
        s.read();
        player.remove(); // closed before any subtitles: nothing seen
        await wait(400);
    }
    s.openPlayer();
    check('subs check: three looks a page at most, then the fix', s.styling() === 'Custom' && checks(s.posts).length === 0);
});
test('native-subtitles', async check => {
    const s = await subsSetup(UA.chrome, 'f=&c=native-subtitles');
    Object.defineProperty(s.doc, 'fullscreenElement', { get: () => s.doc.body, configurable: true });
    s.openPlayer();
    check('subs check: no look in fullscreen (the bug shows there): the fix', s.styling() === 'Custom');
});
test('native-subtitles', async check => {
    const s = await subsSetup(UA.firefox, 'f=&c=native-subtitles');
    s.openPlayer();
    check('subs check: not Chromium: nothing looked at or changed', s.read() === null && checks(s.posts).length === 0 && !s.w.Storage.prototype.getItem.__wcfSubtitles);
});
