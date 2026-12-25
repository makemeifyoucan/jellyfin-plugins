// ================================================================ still-watching (jellyfin-web #8492)
'use strict';
const {
    appliedCount, appliedDetails, checks, filmItem, jellyfinPlayback, modeOf, settle, test, throws, until, wait
} = require('../shared');

// jellyfin-web 12.4's playbackManager and video player (jellyfinPlayback) with a stand-in for its Still Watching
// Prompt, as far as a skip goes. index.jsx sets window.Events after this script has started (opts.eventsFirst:
// before), then loads the plugins: pluginManager registers each (its 'registered'), the players, then "Playback
// validation" and Still Watching. The plugin (plugins/stillWatching/plugin.ts, its methods on the prototype) starts
// its session over for a first item (isFirstItem); asks before an episode once the session has lasted the set time
// and the set number of episodes has played (or the user has been idle that long, opts.idle); on Continue (at once,
// here) starts over. Its setting is the device's '<user id>-stillWatchingPrompt' (opts.prompt; none: off).
// playbackManager, found as a component subscribes to it (opts.unseen: never), asks the interceptors before each
// play, a first item unless nextTrack or previousTrack says what played before. At an episode's end its
// 'playbackstop' names the next item in its state (NextItem), and it plays on only with "Play next episode
// automatically" on (opts.autoplay false: off; opts.getCurrentUser: what the fix gets when it asks for the user).
// Eight episodes queued (opts.type: items of another type). heard: what each interceptor was given; asked: the
// episodes the plugin asked about; played(): the items handed to the player; lastFirst(): whether Jellyfin's own
// play options called the last start a first item. The plugin's clock is the test's (tick).
const PROMPTS = { short: [2, 1], default: [3, 1.5], long: [5, 2.5], veryLong: [8, 4] }; // [episodes, hours]: constants.ts
async function stillWatching(fixes, opts = {}) {
    const HOUR = 3600000;
    let clock = 1800000000000, lastFirst = null;
    const now = () => clock;
    const heard = [], asked = [];
    const autoplay = opts.autoplay !== false;
    const user = { Configuration: { EnableNextEpisodeAutoPlay: autoplay } };
    const t = await jellyfinPlayback(fixes, {
        eventsLate: !opts.eventsFirst, unseen: opts.unseen, registered: true, pm: { nextEpisodeAutoPlay: autoplay, hold: ['user'] },
        before: win => {
            win.Date.now = now;
            win.ApiClient.getCurrentUserId = () => 'user1';
            win.ApiClient.getCurrentUser = opts.getCurrentUser || (() => Promise.resolve(user));
            if (opts.prompt) { win.localStorage.setItem('user1-stillWatchingPrompt', opts.prompt); }
        }
    });
    const { w, pm } = t;
    class StillWatchingPlugin {
        constructor() { this.name = 'Still Watching'; this.id = 'still-watching'; this.type = 'preplayintercept'; this.priority = 10; this.playedItems = new Set(); }
        resetSession() { this.sessionStartTime = new w.Date(now()); this.playedItems.clear(); }
        intercept({ isFirstItem, item }) {
            heard.push(item.Id + (isFirstItem ? ':first' : ''));
            if (isFirstItem) { this.resetSession(); }
            const option = w.localStorage.getItem('user1-stillWatchingPrompt') || 'disabled';
            if (option === 'disabled' || item.Type !== 'Episode') { return Promise.resolve(); }
            const duration = PROMPTS[option][1] * HOUR, session = this.sessionStartTime ? now() - this.sessionStartTime.getTime() : 0;
            if (session >= duration && ((opts.idle || 0) >= duration || this.playedItems.size >= PROMPTS[option][0])) {
                asked.push(item.Id);
                return Promise.resolve().then(() => { this.resetSession(); this.playedItems.add(item.Id); });
            }
            this.playedItems.add(item.Id);
            return Promise.resolve();
        }
    }
    const plugin = new StillWatchingPlugin();
    const validation = { name: 'Playback validation', type: 'preplayintercept', id: 'playaccessvalidation', priority: -2, intercept(o) { heard.push('validation' + (o.isFirstItem ? ':first' : '')); return Promise.resolve(); } };
    [validation, plugin].forEach(p => t.pluginManager.register(p));
    // the player's own event (not playbackManager's, which opts.unseen leaves unheard)
    w.Events.on(t.video, 'playbackstart', (e, state) => { lastFirst = state.IsFirstItem; });
    // 12.4 goes on to the next episode within the stop's own turn when it has the user at hand (playbackmanager.js
    // v12.4 3597-3599): the fake's round trip for the user is answered as soon as the stop's listeners have heard it,
    // with no timer between (held from the start: pm's hold option), so that a fix marking the automatic Next later
    // than that is seen.
    w.Events.on(t.video, 'playbackstop', () => { w.queueMicrotask(() => { if (pm.held('user')) { pm.release('user'); } }); });
    const episodes = [1, 2, 3, 4, 5, 6, 7, 8].map(n => Object.assign(filmItem('e' + n), { Type: opts.type || 'Episode' }));
    const stops = () => pm.stops.length;
    // The episode playing ends: with autoplay on, until the next one has started; else until its stop has been
    // handled, the user asked for and nothing played.
    const playOn = async () => {
        const before = t.starts(), stopped = stops();
        t.media.finish(w.document.querySelector('video'));
        if (!autoplay) {
            await until(() => stops() > stopped, 30000);
            await settle();
        } else {
            await t.started(before);
        }
    };
    // n episodes played one after another (the first started, then each playing on at the end of the one before),
    // then hours on into the last.
    const watch = async (n, hours) => {
        pm.play({ items: episodes });
        await t.started(0);
        for (let k = 1; k < n; k++) { await playOn(); }
        clock += hours * HOUR;
    };
    // The user's nextTrack, previousTrack, or setCurrentPlaylistItem of the queue's nth entry.
    const skip = async (how = 'nextTrack', n) => {
        const before = t.starts();
        pm[how](n ? pm.playlist[n - 1].PlaylistItemId : undefined);
        await t.started(before);
    };
    const count = () => appliedCount(w, 'still-watching');
    return Object.assign(t, { plugin, StillWatchingPlugin, heard, asked, watch, playOn, skip, count, tick: ms => { clock += ms; }, lastFirst: () => lastFirst });
}
test('still-watching', async check => {
    const sw = await stillWatching(['still-watching'], { prompt: 'default' });
    check('0.18.2 still-watching: the plugin taken as pluginManager registers it, its intercept wrapped on the instance', sw.plugin.intercept !== sw.StillWatchingPlugin.prototype.intercept && sw.w.__webClientFixes.found.stillWatching === true);
    await sw.watch(3, 2);
    check('0.18.2 still-watching: (Jellyfin: three episodes played on by themselves, no question yet)', sw.played().join() === 'e1,e2,e3' && !sw.asked.length && sw.heard.join() === 'validation:first,e1:first,validation,e2,validation,e3', sw.heard.join());
    await sw.skip();
    check('0.18.2 still-watching: Next asked for while an episode plays (a button, a key, a media key, the app\'s notification, a remote control alike): the plugin hears the episode as a new start and doesn\'t ask', sw.played().join() === 'e1,e2,e3,e4' && !sw.asked.length && sw.heard.slice(-1)[0] === 'e4:first', sw.heard.join());
    check('0.18.2 still-watching: ...only the plugin\'s copy says so: Jellyfin\'s play options and the other interceptor keep it false', sw.lastFirst() === false && sw.heard.slice(-2)[0] === 'validation');
    check('0.18.2 still-watching: counted, with what the plugin had counted', sw.count() === 1 && /^started Still Watching's count over at an episode the user chose, instead of asking \(it had counted 3 episodes in 120 min\)$/.test(appliedDetails(sw.w, 'still-watching')[0]), appliedDetails(sw.w, 'still-watching').join());
    // From there, episodes playing on by themselves (each 40 minutes on) are counted, and asked about once due.
    for (let k = 0; k < 3; k++) {
        sw.tick(2400000);
        await sw.playOn();
    }
    check('0.18.2 still-watching: from there, episodes playing on by themselves are counted, and asked about once due', sw.asked.join() === 'e7' && sw.heard.slice(-1)[0] === 'e7' && sw.count() === 1, sw.heard.join());
    await wait(20);
    check('0.18.2 still-watching: nothing told the server beyond the count (not checked)', !checks(sw.posts).length);
});
test('still-watching', async check => {
    const sw = await stillWatching(['still-watching'], { prompt: 'default' });
    await sw.watch(3, 2);
    await sw.playOn();
    check('0.18.2 still-watching: an episode playing on by itself once due: asked, as Jellyfin does', sw.asked.join() === 'e4' && sw.heard.slice(-1)[0] === 'e4' && sw.count() === 0, sw.heard.join());
    await sw.playOn();
    await sw.playOn();
    sw.tick(2 * 3600000);
    await sw.skip();
    check('0.18.2 still-watching: ...and the user\'s Next once due again: not asked', sw.asked.join() === 'e4' && sw.heard.slice(-1)[0] === 'e7:first' && sw.count() === 1, sw.heard.join());
});
test('still-watching', async check => {
    // "Play next episode automatically" off: an episode's end names the next one all the same, but nothing plays on;
    // the user's Next on the ended episode's page is theirs.
    const sw = await stillWatching(['still-watching'], { prompt: 'short', autoplay: false });
    await sw.watch(1, 0);
    for (let k = 0; k < 3; k++) {
        sw.tick(2400000);
        await sw.playOn();
        await sw.skip();
    }
    check('0.18.2 still-watching: autoplay off: each Next after an episode\'s end the user\'s, not asked', sw.played().join() === 'e1,e2,e3,e4' && sw.heard.filter(h => /^e/.test(h)).join() === 'e1:first,e2:first,e3:first,e4:first' && !sw.asked.length && sw.count() === 3, sw.heard.join());
});
test('still-watching', async check => {
    const sw = await stillWatching(['still-watching'], { prompt: 'default' });
    await sw.watch(4, 2);
    await sw.skip('previousTrack');
    check('0.18.2 still-watching: Previous: not asked', sw.played().slice(-1)[0] === 'e3' && sw.heard.slice(-1)[0] === 'e3:first' && !sw.asked.length && sw.count() === 1, sw.heard.join());
    sw.tick(2 * 3600000);
    await sw.skip('setCurrentPlaylistItem', 6);
    check('0.18.2 still-watching: a pick from the queue is a first item already (no previous source): left to Jellyfin, not counted', sw.played().slice(-1)[0] === 'e6' && sw.heard.slice(-1)[0] === 'e6:first' && !sw.asked.length && sw.count() === 1, sw.heard.join());
});
test('still-watching', async check => {
    // The prompt off (the default: no setting, or Disabled), an item the plugin doesn't ask about: nothing done.
    const runs = await Promise.all([stillWatching(['still-watching']), stillWatching(['still-watching'], { prompt: 'disabled' }), stillWatching(['still-watching'], { prompt: 'default', type: 'Movie' })]);
    for (const sw of runs) {
        await sw.watch(3, 2);
        await sw.skip();
    }
    check('0.18.2 still-watching: the prompt off, or not an episode: the plugin hears the play as Jellyfin sends it, nothing counted', runs.every(sw => sw.heard.slice(-1)[0] === 'e4' && !sw.asked.length && sw.count() === 0), runs.map(sw => sw.heard.join()).join(' | '));
});
test('still-watching', async check => {
    const sw = await stillWatching(['still-watching'], { prompt: 'default', eventsFirst: true, idle: 2 * 3600000 });
    await sw.watch(2, 2);
    await sw.skip();
    check('0.18.2 still-watching: window.Events set before this script: the plugin hooked all the same; and asked for having been idle: the user\'s Next not asked about either', sw.heard.slice(-1)[0] === 'e3:first' && !sw.asked.length && sw.count() === 1, sw.heard.join());
});
test('still-watching', async check => {
    // Where the automatic advance can't be told: playbackManager never found (its stops unheard), or the user not
    // to be had at a stop (the mark kept): Jellyfin's own judgement, and playbackManager goes on.
    const [unseen, noUser] = await Promise.all([stillWatching(['still-watching'], { prompt: 'default', unseen: true }),
        stillWatching(['still-watching'], { prompt: 'default', getCurrentUser: () => { throw new Error('no user'); } })]);
    await unseen.watch(3, 2);
    await unseen.skip();
    await noUser.watch(3, 2);
    await noUser.playOn();
    check('0.18.2 still-watching: playbackManager not found: the user\'s Next left to Jellyfin (asked), nothing counted', unseen.asked.join() === 'e4' && unseen.count() === 0, unseen.heard.join());
    check('0.18.2 still-watching: no user at a stop: the episode playing on still plays and is still asked about', noUser.played().join() === 'e1,e2,e3,e4' && noUser.asked.join() === 'e4' && noUser.count() === 0, noUser.heard.join());
    check('still-watching: ...the user\'s call throwing (a step the fix takes) listed', noUser.w.__webClientFixes.failed.includes('could not hook the user at a stop: no user'), noUser.w.__webClientFixes.failed.join(' | '));
});
test('still-watching', async check => {
    // The fix failing as it judges a play (here the episode's Type failing the first time it is read, the fix's
    // read): the plugin hears the play as Jellyfin sends it (no first item) and asks, as Jellyfin has it, nothing
    // thrown, the failure listed.
    const sw = await stillWatching(['still-watching'], { prompt: 'default' });
    await sw.watch(3, 2);
    let reads = 0;
    const item = { Id: 'e9', MediaType: 'Video', get Type() { if (!reads++) { throw new Error('no type'); } return 'Episode'; } };
    let threw = null;
    try { await sw.plugin.intercept({ isFirstItem: false, item }); } catch (e) { threw = e; }
    const failed = sw.w.__webClientFixes.failed;
    check('still-watching: the fix failing on a play: the plugin hears it as Jellyfin sends it and asks, nothing thrown, the failure listed', !threw && sw.heard.slice(-1)[0] === 'e9' && sw.asked.join() === 'e9' && sw.count() === 0 && failed.includes('could not hook Still Watching: no type'), threw + ' ' + sw.heard.join() + ' ' + failed.join(' | '));
});
test('still-watching', async check => {
    // The fix failing as it copies an episode's options the user chose (here a field that can't be read the first
    // time): the plugin hears the play as Jellyfin sends it (no first item) and asks, nothing thrown, the failure
    // listed.
    const sw = await stillWatching(['still-watching'], { prompt: 'default' });
    await sw.watch(3, 2);
    let reads = 0;
    const options = { isFirstItem: false, item: { Id: 'e9', Type: 'Episode', MediaType: 'Video' }, get odd() { if (!reads++) { throw new Error('no copy'); } return 1; } };
    let threw = null;
    try { await sw.plugin.intercept(options); } catch (e) { threw = e; }
    const failed = sw.w.__webClientFixes.failed;
    check('still-watching: the fix failing as it copies the options: the plugin hears it as Jellyfin sends it and asks, nothing thrown, the failure listed', !threw && sw.heard.slice(-1)[0] === 'e9' && sw.asked.join() === 'e9' && failed.includes('could not hook Still Watching: no copy'), threw + ' ' + sw.heard.join() + ' ' + failed.join(' | '));
});
test('still-watching', async check => {
    // The fix failing as it words what it did (here the plugin's count unreadable to it), the copy not yet handed
    // over: the plugin hears the play as Jellyfin sends it and asks, nothing counted, the failure listed.
    const sw = await stillWatching(['still-watching'], { prompt: 'default' });
    await sw.watch(3, 2);
    const items = sw.plugin.playedItems;
    let reads = 0; // the fix's read first, then the plugin's own
    Object.defineProperty(sw.plugin, 'playedItems', { get: () => { if (!reads++) { throw new Error('no count'); } return items; }, configurable: true });
    let threw = null;
    try { await sw.plugin.intercept({ isFirstItem: false, item: { Id: 'e9', Type: 'Episode', MediaType: 'Video' } }); } catch (e) { threw = e; }
    const failed = sw.w.__webClientFixes.failed;
    check('still-watching: the fix failing as it words the count: the play as Jellyfin sends it, asked, nothing counted, the failure listed', !threw && sw.asked.join() === 'e9' && sw.count() === 0 && failed.includes('could not hook Still Watching: no count'), threw + ' ' + sw.asked.join() + ' ' + sw.count() + ' ' + failed.join(' | '));
});
test('still-watching', async check => {
    // The fix failing as it looks for the episode playbackManager plays by itself (here a stop's next item
    // unreadable): nothing thrown into the stop, the failure listed, and the user's Next after it still the user's.
    const sw = await stillWatching(['still-watching'], { prompt: 'default' });
    await sw.watch(3, 2);
    const threw = throws(() => sw.w.Events.trigger(sw.pm, 'playbackstop', [{ player: {}, state: { get NextItem() { throw new Error('no next'); } } }]));
    await sw.skip();
    const failed = sw.w.__webClientFixes.failed;
    check('still-watching: the fix failing on a stop\'s next item: nothing thrown, the failure listed, the Next after it still the user\'s', !threw && sw.heard.slice(-1)[0] === 'e4:first' && failed.includes('could not hook a listener of playbackstop: no next'), threw + ' ' + sw.heard.join() + ' ' + failed.join(' | '));
});
test('still-watching', async check => {
    // Off: the bug, left as Jellyfin has it. Checking and watching (modes the server never sends it in: not checked):
    // checking repairs as always, watching leaves it; neither reports anything.
    const runs = await Promise.all([stillWatching([], { prompt: 'default' }), stillWatching('f=&c=still-watching', { prompt: 'default' }), stillWatching('f=&w=still-watching', { prompt: 'default' })]);
    for (const sw of runs) {
        await sw.watch(3, 2);
        await sw.skip();
    }
    await wait(20);
    const [off, asked, watched] = runs;
    check('0.18.2 still-watching: off: the plugin left alone, and it asks about the episode the user chose (the bug)', off.plugin.intercept === off.StillWatchingPlugin.prototype.intercept && off.asked.join() === 'e4' && !off.w.__webClientFixes.found.stillWatching);
    check('0.18.2 still-watching: checking: repaired, nothing reported; watching: left as it is, nothing reported, still watching', asked.heard.slice(-1)[0] === 'e4:first' && !asked.asked.length && !checks(asked.posts).length &&
        watched.asked.join() === 'e4' && !checks(watched.posts).length && modeOf(watched.w, 'still-watching') === 'watch', checks(asked.posts).concat(checks(watched.posts)).join());
});
