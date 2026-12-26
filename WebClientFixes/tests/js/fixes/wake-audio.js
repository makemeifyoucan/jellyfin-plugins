// ================================================================ wake-audio
'use strict';
const {
    addMedia, appliedCount, checks, checksOf, logDetail, modeOf, reported, setup, test, throws, UA, wait
} = require('../shared');

// jellyfin-web's audio player's element (htmlAudioPlayer createMediaElement), which it routes through Web Audio with
// normalization on.
const playerAudio = (w, opts) => { const a = addMedia(w, 'audio', opts); a.className = 'mediaPlayerAudio hide'; return a; };
test('wake-audio', async check => {
    // A fix failing as Jellyfin routes its audio through Web Audio (here a context that can't take a listener): the
    // route made all the same, nothing thrown, the failure listed as the audio route's.
    const { w } = await setup(['wake-audio']);
    const ctx = new w.AudioContext();
    ctx.addEventListener = () => { throw new Error('no listener'); };
    let source = null;
    const threw = throws(() => { source = ctx.createMediaElementSource(playerAudio(w)); });
    const failed = w.__webClientFixes.failed;
    check('wake: the fix failing as the audio is routed: routed all the same, nothing thrown, listed as the audio route\'s', !threw && !!source && failed.includes('could not hook an audio route: no listener'), threw + ' ' + failed.join(' | '));
});
test('wake-audio', async check => {
    const { w, posts } = await setup(['wake-audio']);
    const a = playerAudio(w);
    const ctx = new w.AudioContext(); // what jellyfin-web's player does with normalization on
    ctx.createMediaElementSource(a);
    ctx.state = 'suspended';
    a.dispatchEvent(new w.Event('play')); // media events don't bubble: caught in the capture phase
    await wait(20);
    check('wake: woken when media plays', ctx.state === 'running' && ctx.resumes === 1);
    check('wake: counted and reported', appliedCount(w, 'wake-audio') === 1 && /play \(was suspended\)/.test(logDetail(w, 0)) && reported(posts).some(p => p.Fix === 'wake-audio'));
    ctx.sleep(); // Android takes it again while playing
    await wait(20);
    check('0.13 wake: put to sleep while playing: woken at once (its statechange, no polling)', ctx.state === 'running' && ctx.resumes === 2);
    ctx.sleep();
    await wait(20);
    check('0.13 wake: again within 3 s: not at once, so a context the system keeps taking makes no loop', ctx.state === 'suspended' && ctx.resumes === 2);
    await wait(3100);
    check('0.13 wake: ...but once the 3 s are up', ctx.state === 'running' && ctx.resumes === 3);
    a.__paused = true;
    await wait(3100);
    ctx.sleep();
    await wait(20);
    check('wake: left asleep while nothing plays', ctx.state === 'suspended');
    check('wake: context states for checking a device', w.__webClientFixes.contextStates() === 'suspended');
});
test('wake-audio', async check => {
    const { w } = await setup(['wake-audio']);
    const a = playerAudio(w);
    const ctx = new w.AudioContext();
    ctx.createMediaElementSource(a);
    let tries = 0;
    ctx.state = 'suspended';
    ctx.resume = () => { tries++; if (tries === 1) { return Promise.reject(Object.assign(new Error('x'), { name: 'NotAllowedError' })); } ctx.state = 'running'; return Promise.resolve(); };
    a.dispatchEvent(new w.Event('play'));
    await wait(30);
    check('wake: refused without a tap: still asleep', ctx.state === 'suspended' && tries === 1);
    w.document.body.dispatchEvent(new w.Event('pointerdown', { bubbles: true }));
    await wait(30);
    check('wake: the next tap wakes it', ctx.state === 'running' && tries === 2);
});
test('wake-audio', async check => {
    // Another plugin wrapping the same method after this one: both run, its result returned.
    const { w } = await setup(['wake-audio']);
    const inner = w.AudioContext.prototype.createMediaElementSource;
    w.AudioContext.prototype.createMediaElementSource = function (el) { const s = inner.call(this, el); s.boosted = true; return s; };
    const a = playerAudio(w);
    const ctx = new w.AudioContext();
    const src = ctx.createMediaElementSource(a);
    ctx.state = 'suspended';
    a.dispatchEvent(new w.Event('play'));
    await wait(20);
    check('wake: works under another wrapper', src.boosted === true && ctx.state === 'running' && ctx.resumes === 1);
});
test('wake-audio', async check => {
    // ...and before it: a wrapper installed earlier keeps working too.
    const { w } = await setup(['wake-audio'], {
        before: win => {
            const inner = win.AudioContext.prototype.createMediaElementSource;
            win.AudioContext.prototype.createMediaElementSource = function (el) { const s = inner.call(this, el); s.boosted = true; return s; };
        }
    });
    const ctx = new w.AudioContext();
    const src = ctx.createMediaElementSource(playerAudio(w));
    check('wake: works over an earlier wrapper', src.boosted === true && w.__webClientFixes.contextStates() === 'running');
});
// Another plugin's player, in an element of its own (<audio class="otherPlayerAudio">) that it routes through a
// context of its own, with its own wrapper of createMediaElementSource, made after this script's (or before it,
// opts.wrapFirst). Its element plays, its context is put to sleep while it plays, and the app comes back to the
// front; meanwhile jellyfin-web's audio player's context sleeps, its element paused (the app's own player took the
// audio earlier). Then jellyfin-web's element plays.
const otherPluginAudio = async (query, opts = {}) => {
    const wrap = win => {
        const inner = win.AudioContext.prototype.createMediaElementSource;
        win.AudioContext.prototype.createMediaElementSource = function (el) { const s = inner.call(this, el); s.wrapped = true; return s; };
    };
    const env = await setup(query, {
        before: win => {
            Object.defineProperty(win.navigator, 'userAgent', { get: () => UA.webview, configurable: true });
            if (opts.wrapFirst) { wrap(win); }
        }
    });
    const { w } = env;
    if (!opts.wrapFirst) { wrap(w); }
    const audio = playerAudio(w, { paused: true }), jctx = new w.AudioContext(), jsrc = jctx.createMediaElementSource(audio);
    jctx.state = 'suspended';
    const other = addMedia(w, 'audio');
    other.className = 'otherPlayerAudio hide';
    const ctx = new w.AudioContext(), src = ctx.createMediaElementSource(other);
    ctx.state = 'suspended';
    other.dispatchEvent(new w.Event('play'));
    await wait(20);
    ctx.state = 'running';
    ctx.sleep(); // suspended while it plays
    w.document.dispatchEvent(new w.Event('visibilitychange')); // back in front, while it plays
    await wait(1700); // past the 1.5 s Jellyfin gets while checking
    const before = { states: w.__webClientFixes.contextStates(), jellyfinResumes: jctx.resumes, applied: appliedCount(w, 'wake-audio'), checks: checks(env.posts) };
    audio.__paused = false;
    audio.dispatchEvent(new w.Event('play'));
    await wait(20);
    return Object.assign(env, { audio, jctx, jsrc, other, ctx, src, before });
};
test('wake-audio', async check => {
    const runs = await Promise.all([
        otherPluginAudio(['wake-audio']),
        otherPluginAudio(['wake-audio'], { wrapFirst: true }),
        otherPluginAudio('f=&c=wake-audio'),
        otherPluginAudio('f=&w=wake-audio', { wrapFirst: true })
    ]);
    const [after, first, checked, watched] = runs;
    check('wake: another plugin\'s wrapper, after this script\'s or before it, still runs for its own element and for jellyfin-web\'s', runs.every(r => r.src.wrapped === true && r.jsrc.wrapped === true));
    check('wake: another plugin\'s element and its context: its context not counted, not woken as it plays, sleeps while it plays, or the app comes back', runs.every(r => r.before.states === 'suspended' && r.ctx.resumes === 0 && r.ctx.state === 'suspended'), runs.map(r => r.before.states + ' ' + r.ctx.resumes).join());
    check('wake: ...nor jellyfin-web\'s sleeping context woken for it, nothing counted', [after, first].every(r => r.before.jellyfinResumes === 0 && r.before.applied === 0));
    check('wake check: ...and nothing told, checking or watching', [checked, watched].every(r => !r.before.checks.length && r.before.jellyfinResumes === 0) && modeOf(watched.w, 'wake-audio') === 'watch', checked.before.checks.concat(watched.before.checks).join());
    check('wake: jellyfin-web\'s element playing then: its context woken, whichever wrapper came first', [after, first].every(r => r.jctx.state === 'running' && r.jctx.resumes === 1 && appliedCount(r.w, 'wake-audio') === 1 && r.ctx.resumes === 0));
});

// Checking and watching: Jellyfin (or the browser) waking the context by itself, or not
const wakeRun = async (query, opts = {}) => {
    const env = await setup(query, { ua: opts.ua || UA.webview });
    const a = playerAudio(env.w);
    const ctx = new env.w.AudioContext();
    ctx.createMediaElementSource(a);
    ctx.state = 'suspended';
    if (opts.selfWake) { setTimeout(() => { ctx.state = 'running'; }, opts.selfWake); }
    const playAt = Date.now();
    a.dispatchEvent(new env.w.Event('play'));
    await wait(1800);
    // Woken within a second of play: at once, not after Jellyfin's chance.
    const early = ctx.resumedAt.filter(t => t - playAt < 1000).length;
    return Object.assign(env, { ctx, early });
};
test('wake-audio', async check => {
    const runs = await Promise.all([
        wakeRun('f=&c=wake-audio', { selfWake: 500 }),
        wakeRun('f=&c=wake-audio', { selfWake: 500, ua: UA.chrome }),
        wakeRun('f=&c=wake-audio'),
        wakeRun('f=&w=wake-audio'),
        wakeRun('f=&w=wake-audio', { selfWake: 500 })
    ]);
    const [selfAndroid, selfDesktop, asleep, watchAsleep, watchSelf] = runs;
    check('wake check: not woken at once: Jellyfin gets its chance', selfAndroid.early === 0 && asleep.early === 0 && watchAsleep.early === 0);
    check('wake check: woke by itself on Android: clean', checksOf(selfAndroid) === 'wake-audio:clean' && selfAndroid.ctx.resumes === 0, checksOf(selfAndroid));
    check('wake check: woke by itself on a computer: nothing told (the bug is Android\'s)', checks(selfDesktop.posts).length === 0);
    check('wake check: still asleep 1.5 s on: woken, and told as the bug', asleep.ctx.state === 'running' && asleep.ctx.resumes === 1 && checksOf(asleep) === 'wake-audio:bug' && /still suspended 1.5 s after play/.test(asleep.posts.find(p => p.body.Result).body.Detail), checksOf(asleep));
    check('wake watch: still asleep: told, woken, and the fix is on again here', watchAsleep.ctx.state === 'running' && checksOf(watchAsleep) === 'wake-audio:bug' && modeOf(watchAsleep.w, 'wake-audio') === 'fix');
    check('wake watch: woke by itself: nothing told, nothing woken here', watchSelf.posts.length === 0 && watchSelf.ctx.resumes === 0);
});
// The audio player's element routed through a context (normalization on), paused, its context asleep (the app's own
// player or a call took the audio meanwhile); then a video, which jellyfin-web never routes through Web Audio.
const videoWhileAudioSleeps = async (query, opts = {}) => {
    const env = await setup(query, { ua: UA.webview });
    const audio = playerAudio(env.w, { paused: true });
    const ctx = new env.w.AudioContext();
    ctx.createMediaElementSource(audio);
    ctx.state = 'suspended';
    const video = addMedia(env.w, 'video');
    video.className = 'htmlvideoplayer';
    if (opts.sleepWhileVideo) {
        ctx.state = 'running';
        ctx.sleep(); // put to sleep while only the video plays
    } else {
        video.dispatchEvent(new env.w.Event('play'));
    }
    await wait(1700);
    return Object.assign(env, { ctx, audio, video });
};
test('wake-audio', async check => {
    const runs = await Promise.all([
        videoWhileAudioSleeps('f=&w=wake-audio'),
        videoWhileAudioSleeps('f=&c=wake-audio'),
        videoWhileAudioSleeps(['wake-audio'], { sleepWhileVideo: true }),
        videoWhileAudioSleeps('f=&c=wake-audio', { sleepWhileVideo: true })
    ]);
    const [watched, checked, onSleep, checkSleep] = runs;
    check('0.15 wake watch: a video starting says nothing about the audio player\'s sleeping context: nothing told, still off (bug review)', !watched.posts.length && modeOf(watched.w, 'wake-audio') === 'watch', checksOf(watched));
    check('0.15 wake check: ...nor while checking', !checks(checked.posts).length && checked.ctx.resumes === 0, checksOf(checked));
    check('0.15 wake: a context asleep while only a video plays (nothing it routes plays) is left asleep', onSleep.ctx.state === 'suspended' && onSleep.ctx.resumes === 0 && !appliedCount(onSleep.w, 'wake-audio'));
    check('0.15 wake check: ...and nothing told', !checks(checkSleep.posts).length, checksOf(checkSleep));
});
