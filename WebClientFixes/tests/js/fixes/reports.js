// ================================================================ telling the server: after the sign-in, with a count (0.11)
'use strict';
const {
    addMedia, appliedCount, buggyPm, noteTimers, pending, reported, runAll, runNext, setup, shiftClock, test, wait
} = require('../shared');

test('reports', async check => {
    // Reports wait for the sign-in.
    const { w, posts } = await setup(['wake-audio'], { apiClient: false });
    const ctx = new w.AudioContext(), a = addMedia(w, 'audio');
    a.className = 'mediaPlayerAudio hide';
    ctx.createMediaElementSource(a);
    ctx.state = 'suspended';
    a.dispatchEvent(new w.Event('play'));
    await wait(50);
    check('report: none before Jellyfin has signed in', posts.length === 0 && appliedCount(w, 'wake-audio') === 1);
    const later = [];
    w.ApiClient = { accessToken: () => 't', getUrl: p => p, ajax(r) { later.push(JSON.parse(r.data)); return Promise.resolve(); } };
    await wait(2200);
    check('report: sent once signed in', later.length === 1 && later[0].length === 1 && later[0][0].Fix === 'wake-audio' && /play \(was suspended\)/.test(later[0][0].Detail));
});
test('reports', async check => {
    // The minute-long report timers noted, to check the fix's wait.
    const pm = buggyPm();
    const timers = [];
    const { w, posts } = await setup(['stale-player', 'wake-audio'], {
        before: win => {
            win.NativeInterface = {};
            win.NavigationHelper = { playbackManager: pm };
            noteTimers(win, timers, ms => ms > 30000);
        }
    });
    await wait(300);
    for (let i = 0; i < 3; i++) {
        pm._loaded = false; // the leftover again
        await pm.play({ ids: ['x' + i] }); // each play settled before the next (one under way holds the clearing back)
    }
    // Another fix stepping in that minute: in the same report.
    const ctx = new w.AudioContext(), a = addMedia(w, 'audio');
    a.className = 'mediaPlayerAudio hide';
    ctx.createMediaElementSource(a);
    ctx.state = 'suspended';
    a.dispatchEvent(new w.Event('play'));
    await wait(50);
    const counts = () => posts.map(p => p.body.map(r => r.Fix + ':' + r.Count).join('+')).join();
    check('count: the first step is reported at once, as 1', posts.length === 1 && counts() === 'stale-player:1', counts());
    check('count: the next steps that minute, of every fix, wait for one report at its end', timers.length === 1 && pending(timers).length === 1 && timers[0].ms <= 60000 && timers[0].ms > 59000, JSON.stringify(timers));
    await runNext(timers);
    await wait(50);
    check('count: ...one request, which carries both fixes, each with its count and latest detail', counts() === 'stale-player:1,stale-player:2+wake-audio:1' && /before play/.test(posts[1].body[0].Detail) &&
        /play \(was suspended\)/.test(posts[1].body[1].Detail) && appliedCount(w, 'stale-player') === 3, counts());
    check('count: nothing left to report: no further timer', timers.length === 1 && !pending(timers).length, JSON.stringify(timers));
});
test('reports', async check => {
    // A report waits for the sign-in however long that takes (a fix stepping in on the sign-in page).
    const { w } = await setup(['wake-audio'], { apiClient: false });
    const looks = [];
    noteTimers(w, looks, ms => ms >= 1000);
    const ctx = new w.AudioContext(), a = addMedia(w, 'audio');
    a.className = 'mediaPlayerAudio hide';
    ctx.createMediaElementSource(a);
    ctx.state = 'suspended';
    a.dispatchEvent(new w.Event('play'));
    await wait(90000); // a minute and a half without a sign-in
    const waiting = pending(looks).length, looked = looks.length;
    const sent = [];
    w.ApiClient = { accessToken: () => 't', getUrl: p => p, ajax(r) { sent.push(JSON.parse(r.data)); return Promise.resolve(); } };
    await wait(2100);
    check('report: still waiting after a minute and a half without a sign-in, one look at a time; sent once signed in, no look left', waiting === 1 && looked > 40 && sent.length === 1 && sent[0].length === 1 && sent[0][0].Fix === 'wake-audio' && sent[0][0].Count === 1 && !pending(looks).length,
        `${waiting} ${looked} ${pending(looks).length} ${JSON.stringify(sent)}`);
});
test('reports', async check => {
    // Hidden while a report waits for the sign-in (a signed-out tab left in the background): no look until it is shown.
    const { w } = await setup(['wake-audio'], { apiClient: false });
    const looks = [], sent = [];
    noteTimers(w, looks, ms => ms >= 1000);
    const hide = hidden => { Object.defineProperty(w.document, 'hidden', { value: hidden, configurable: true }); w.document.dispatchEvent(new w.Event('visibilitychange')); };
    const ctx = new w.AudioContext(), a = addMedia(w, 'audio');
    a.className = 'mediaPlayerAudio hide';
    ctx.createMediaElementSource(a);
    ctx.state = 'suspended';
    a.dispatchEvent(new w.Event('play'));
    await wait(5000);
    const before = looks.length;
    hide(true);
    await wait(60000);
    const hiddenLooks = looks.length - before, left = pending(looks).length;
    hide(false);
    hide(true);
    hide(false); // shown twice: still one look at a time
    const shown = pending(looks).length;
    w.ApiClient = { accessToken: () => 't', getUrl: p => p, ajax(r) { sent.push(JSON.parse(r.data)); return Promise.resolve(); } };
    await wait(2100);
    check('report: waiting for a sign-in, no look while the page is hidden; looked for again once shown, and sent', before > 0 && hiddenLooks === 0 && left === 0 && shown === 1 && sent.length === 1 && sent[0][0].Fix === 'wake-audio' && !pending(looks).length,
        `${before} ${hiddenLooks} ${left} ${shown} ${pending(looks).length} ${JSON.stringify(sent)}`);
});
function failingServer(fixes) {
    const pm = buggyPm(), timers = [], sent = [];
    const t = { pm, timers, sent, answer: () => Promise.resolve() };
    t.ready = setup(fixes, {
        apiClient: false,
        before: win => {
            win.NativeInterface = {};
            win.NavigationHelper = { playbackManager: pm };
            win.ApiClient = { accessToken: () => 't', getUrl: p => p, ajax(r) { sent.push({ url: r.url, body: JSON.parse(r.data) }); return t.answer(); } };
            noteTimers(win, timers, ms => ms > 30000);
        }
    });
    t.step = async id => { pm._loaded = false; await pm.play({ ids: [id] }); await wait(50); };
    t.applied = () => reported(sent).map(r => r.Count);
    return t;
}
test('reports', async check => {
    // The server not taking a report (restarting: 503): its count goes with the next report, a minute later.
    const t = failingServer(['stale-player']);
    const { w } = await t.ready;
    await wait(300);
    t.answer = () => Promise.reject({ status: 503 });
    await t.step('a');
    const resent = t.applied().join() === '1' && pending(t.timers).length === 1;
    await t.step('b');
    t.answer = () => Promise.resolve();
    await runNext(t.timers);
    await wait(50);
    check('report: not taken (503): sent again a minute later, with what stepped in since', resent && t.applied().join() === '1,2' && !pending(t.timers).length, t.applied().join() + ' ' + JSON.stringify(t.timers));
    // Refused (400: a fix this server doesn't know): final.
    t.answer = () => Promise.reject({ status: 400 });
    await t.step('c');
    await runNext(t.timers);
    await wait(50);
    check('report: refused (400): not sent again', t.applied().join() === '1,2,1' && !pending(t.timers).length, t.applied().join() + ' ' + JSON.stringify(t.timers));
});
test('reports', async check => {
    // The page hidden (another app, the screen off, a tab closing) while steps wait for their minute: sent then.
    const t = failingServer(['stale-player']);
    const { w } = await t.ready;
    await wait(300);
    await t.step('a');
    await t.step('b');
    const waited = t.applied().join() === '1' && pending(t.timers).length === 1;
    const hide = hidden => { Object.defineProperty(w.document, 'hidden', { value: hidden, configurable: true }); w.document.dispatchEvent(new w.Event('visibilitychange')); };
    hide(true);
    await wait(50);
    check('report: the page hidden while a step waits for its minute: sent then', waited && t.applied().join() === '1,1', t.applied().join());
    await t.step('c'); // still hidden: audio playing in the background, say
    check('report: ...a step while hidden waits for its minute again', t.applied().join() === '1,1' && t.timers.length === 2 && pending(t.timers).length === 1, t.applied().join() + ' ' + JSON.stringify(t.timers));
    hide(false);
    await wait(50);
    const shown = t.applied().join() === '1,1';
    hide(true);
    await wait(50);
    check('report: ...and goes when the page is next hidden, not when it comes back', shown && t.applied().join() === '1,1,1', t.applied().join());
});
test('reports', async check => {
    // The page hidden while a report is on its way, a step waiting behind it: that step goes as the report is
    // answered, not a minute later (Android may have stopped the app by then).
    const t = failingServer(['stale-player']);
    const { w } = await t.ready;
    await wait(300);
    let answer = null;
    t.answer = () => new Promise(resolve => { answer = resolve; });
    await t.step('a'); // sent at once, its answer held
    await t.step('b'); // waits behind it
    Object.defineProperty(w.document, 'hidden', { value: true, configurable: true });
    w.document.dispatchEvent(new w.Event('visibilitychange'));
    t.answer = () => Promise.resolve();
    answer();
    await wait(50);
    check('report: the page hidden while a report is on its way: what waits behind it goes as that one is answered', t.applied().join() === '1,1' && !t.timers.length, t.applied().join() + ' ' + JSON.stringify(t.timers));
});
test('reports', async check => {
    // Hidden and back again before the report on its way is answered: what waits behind it keeps its minute.
    const t = failingServer(['stale-player']);
    const { w } = await t.ready;
    await wait(300);
    let answer = null;
    t.answer = () => new Promise(resolve => { answer = resolve; });
    await t.step('a');
    await t.step('b');
    const hide = hidden => { Object.defineProperty(w.document, 'hidden', { value: hidden, configurable: true }); w.document.dispatchEvent(new w.Event('visibilitychange')); };
    hide(true);
    hide(false);
    t.answer = () => Promise.resolve();
    answer();
    await wait(50);
    check('report: hidden and shown again while a report is on its way: what waits behind it waits for its minute', t.applied().join() === '1' && pending(t.timers).length === 1, t.applied().join() + ' ' + JSON.stringify(t.timers));
});
test('reports', async check => {
    // A report held until a late sign-in: the next minute counts from its answer, so what stepped in while it waited
    // goes a minute later, not straight after it.
    const t = failingServer(['stale-player']);
    let token = null;
    const { w } = await t.ready;
    w.ApiClient.accessToken = () => token;
    await wait(300);
    await t.step('a'); // on the sign-in page
    await wait(60000);
    await t.step('b');
    await wait(240000);
    token = 't'; // signed in five minutes later
    await wait(2100); // the next look for the sign-in
    const next = pending(t.timers);
    check('report: held until a late sign-in: sent then, and what stepped in meanwhile a minute after it (the one minute timer set)', t.applied().join() === '1' && t.timers.length === 1 && next.length === 1 && next[0].ms > 59000 && next[0].ms <= 60000,
        t.applied().join() + ' ' + JSON.stringify(t.timers));
});
test('reports', async check => {
    // The clock set back after a report (a TV's clock put right): the next report waits a minute at most.
    const t = failingServer(['stale-player']);
    const { w } = await t.ready;
    let offset = 0;
    shiftClock(w, () => offset);
    await wait(300);
    offset = 3 * 3600000;
    await t.step('a');
    offset = 0;
    await t.step('b');
    check('report: the clock set back three hours after a report: the next waits a minute, not three hours', t.applied().join() === '1' && pending(t.timers).length === 1 && t.timers[0].ms <= 60000,
        t.applied().join() + ' ' + JSON.stringify(t.timers));
});
test('reports', async check => {
    // Checking, the server out of reach (a network error): the check's result is sent again a minute later.
    const t = failingServer('f=&c=stale-player');
    const { w } = await t.ready;
    await wait(300);
    t.answer = () => Promise.reject(new TypeError('Failed to fetch'));
    await t.step('a');
    const checked = () => t.sent.filter(x => /Checked$/.test(x.url)).map(x => x.body.Result);
    const first = checked().join() === 'bug' && pending(t.timers).some(h => h.ms === 60000);
    t.answer = () => Promise.resolve();
    await runAll(t.timers);
    await wait(50);
    check('report: a check\'s result not taken: sent again a minute later, then no more', first && checked().join() === 'bug,bug' && t.applied().join() === '1,1' && !pending(t.timers).length, checked().join() + ' ' + t.applied().join() + ' ' + JSON.stringify(t.timers));
});
