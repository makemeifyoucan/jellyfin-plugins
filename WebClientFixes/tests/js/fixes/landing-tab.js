// ================================================================ landing-tab (jellyfin-web #8814)
'use strict';
const { appliedCount, fakeRequests, setup, test, wait } = require('../shared');

const ME = '5d76169b331b43dc8a2593ee44831c9d', MUSIC = 'landing-7e64e319657a9516ec78490da03edccb';
const URL_OF = '/DisplayPreferences/usersettings?userId=' + ME + '&client=emby';
// A page whose server keeps these settings (opts.prefs), on a device that has its own (opts.device). ask(): jellyfin-web
// fetching them through its SDK, as setUserInfo does; its promise settles on loadend, with what the device then has.
const device = async (fixes, opts = {}) => {
    const s = await setup(fixes, {
        before: w => {
            fakeRequests(w, () => ({ status: opts.status || 200 }));
            Object.entries(opts.device || {}).forEach(([k, v]) => w.localStorage.setItem(ME + '-' + k, v));
        }
    });
    const { w } = s, has = name => w.localStorage.getItem(ME + '-' + (name || MUSIC));
    const ask = (url, method) => new Promise(resolve => {
        const x = new w.XMLHttpRequest();
        x.responseText = 'body' in opts ? opts.body : JSON.stringify({ CustomPrefs: opts.prefs });
        x.open(method || 'GET', 'http://srv' + (url || URL_OF));
        x.addEventListener('loadend', () => resolve(has()));
        x.send();
    });
    return Object.assign(s, { ask, has, count: () => appliedCount(w, 'landing-tab') });
};
test('landing-tab', async check => {
    const fresh = await device(['landing-tab'], { prefs: { [MUSIC]: 'songs', 'landing-livetv': 'channels', homesection0: 'resume' } });
    const read = await fresh.ask();
    check('landing-tab: a new device has the server\'s default screens before jellyfin-web hears the answer', read === 'songs' && fresh.has('landing-livetv') === 'channels' && fresh.count() === 1, read);
    check('landing-tab: other settings aren\'t copied', fresh.has('homesection0') === null);
    await fresh.ask();
    check('landing-tab: the same again counts for nothing', fresh.count() === 1);
    const old = await device(['landing-tab'], { prefs: { [MUSIC]: 'songs' }, device: { [MUSIC]: 'albums' } });
    check('landing-tab: a screen changed on another device takes the old one\'s place', await old.ask() === 'songs');
    for (const [name, prefs] of [['', {}], [' (empty)', { [MUSIC]: '' }], [' (null)', { [MUSIC]: null }]]) {
        const back = await device(['landing-tab'], { prefs, device: { [MUSIC]: 'songs', other: 'kept' } });
        check('landing-tab: a library set back to its usual screen on another device is here too' + name, !await back.ask() && back.has('other') === 'kept' && back.count() === 1);
    }
    const clips = await device(['landing-tab'], { prefs: {}, device: { [MUSIC]: 'musicvideos' } });
    check('landing-tab: Music Videos stays: the server can\'t keep it', await clips.ask() === 'musicvideos' && clips.count() === 0);
    const off = await device([], { prefs: { [MUSIC]: 'songs' } });
    check('landing-tab: off: the server\'s isn\'t followed (the bug)', await off.ask() === null);
});
test('landing-tab', async check => {
    const keeps = async (name, opts, ...request) => {
        const d = await device(['landing-tab'], Object.assign({ prefs: { [MUSIC]: 'songs' }, device: { [MUSIC]: 'albums' } }, opts));
        const has = await d.ask(...request);
        await wait(5);
        check('landing-tab: the device\'s own stays: ' + name, has === 'albums' && d.count() === 0 && !d.w.__webClientFixes.failed.length, has + ' ' + d.w.__webClientFixes.failed);
    };
    await keeps('one for another user', { device: { [MUSIC]: 'albums', ['x-' + ME + '-' + MUSIC]: 'songs' }, prefs: { [MUSIC]: 'albums' } });
    await keeps('no settings in the answer', { body: '{}' });
    await keeps('the server refused', { status: 401 });
    await keeps('a save of the settings', {}, URL_OF, 'POST');
    await keeps('other display preferences', {}, URL_OF.replace('usersettings', 'home'));
});
