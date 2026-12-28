// ================================================================ next-stop (not reported)
'use strict';
const {
    appliedCount, appliedDetails, cachedView, checks, checksOf, filmItem, firesEmpty, firstStop, followed, heldBeforeAsked, introFilm, introTwice,
    letOn, liveChannels, modeOf, newQuality, nextStopDetail, nextStops, quiet, sheetHeld, songItem, test, THEME_PLAY, unanswered, until, viewDefaults, viewEvent, viewKey, wait
} = require('../shared');

test('next-stop', async check => {
    // Stop as the song ends, before nextTrack (while playbackManager asks for the user): the audio player holds nothing,
    // so Jellyfin hears nothing; the fix hands it the stop. Off: the next song plays, the queue kept.
    const runs = await Promise.all(['f=next-stop', 'f='].map(f => nextStops(f, 'audio')));
    for (const t of runs) { await t.ends(); await t.stop(); await t.user(); }
    const [fixed, off] = runs;
    check('next-stop: Stop as a song ends, before the next one is asked for: carried out (queue reset, nothing current, one playbackstop naming no next item), counted once', fixed.stopped() && appliedCount(fixed.w, 'next-stop') === 1 &&
        /carried out a Stop Jellyfin set aside/.test(appliedDetails(fixed.w, 'next-stop')[0]), nextStopDetail(fixed));
    check('next-stop: ...the next song never handed to the player, the ended song reported stopped once, playbackManager.stop\'s answer passed on', fixed.audio.plays === 0 && fixed.stoppedItems() === 'song1' && typeof (fixed.stopAnswer && fixed.stopAnswer.then) === 'function',
        `${fixed.audio.plays} ${fixed.stoppedItems()}`);
    await off.fetch(); await off.probe(); await off.load();
    check('next-stop: off: the Stop lost, the next song plays and the queue stays (the bug the fix is for)', off.startedItems() === 'song1,song2' && off.pm._currentPlayer === off.audio && off.pm.playlist.length === 2 && !off.stops(), nextStopDetail(off));
});
test('next-stop', async check => {
    // The fix failing as it carries out a Stop Jellyfin set aside (here the audio player refusing, once, to have its
    // stream let go): the stop as Jellyfin left it (no playbackstop, the queue kept), playbackManager.stop's answer
    // Jellyfin's, nothing thrown, the failure listed.
    const t = await nextStops('f=next-stop', 'audio');
    await t.ends();
    let stream = t.audio.streamInfo, refuse = true;
    Object.defineProperty(t.audio, 'streamInfo', { get: () => stream, set: v => { if (v === null && refuse) { refuse = false; throw new Error('stream held'); } stream = v; }, configurable: true });
    let threw = null;
    try { await t.stop(); await t.stopAnswer; } catch (e) { threw = e; }
    await t.step();
    const failed = t.w.__webClientFixes.failed;
    check('next-stop: the fix failing as it carries out the Stop: as Jellyfin left it, its answer passed on, nothing thrown, the failure listed', !threw && typeof (t.stopAnswer && t.stopAnswer.then) === 'function' && !t.stops() && t.pm.playlist.length === 2 && !appliedCount(t.w, 'next-stop') && failed.includes('could not hook playbackManager\'s stop: stream held'), threw + ' ' + nextStopDetail(t) + ' ' + failed.join(' | '));
});
test('next-stop', async check => {
    // The fix failing as it keeps the next item from playing after a Stop (here the player's stream before unreadable
    // as the fix lets the next one go): the play not started all the same, nothing thrown, the failure listed.
    const t = await nextStops('f=next-stop', 'audio');
    await t.ends(); await t.user(); await t.stop();
    Object.defineProperty(t.audio, '__wcfPlaying', { get: () => { throw new Error('no stream'); }, set: () => {}, configurable: true });
    let threw = null;
    try { await t.fetch(); } catch (e) { threw = e; }
    const failed = t.w.__webClientFixes.failed;
    check('next-stop: the fix failing as it holds the next item\'s play: not started all the same, nothing thrown, the failure listed', !threw && t.next.plays === 0 && t.startedItems() === 'song1' && failed.includes('could not hook a player\'s play: no stream'), threw + ' ' + nextStopDetail(t) + ' ' + failed.join(' | '));
});
test('next-stop', async check => {
    // The fix failing as it withholds the answer of a play under way at a Stop (here the song its source let in
    // refusing to be torn down): withheld all the same (never reported playing), nothing thrown, the failure listed.
    const t = await nextStops('f=next-stop', 'audio');
    await t.ends(); await t.user(); await t.fetch(); await t.stop();
    t.audio.destroy = () => { throw new Error('no destroy'); };
    let threw = null;
    try { await t.probe(); await t.load(); } catch (e) { threw = e; }
    const failed = t.w.__webClientFixes.failed;
    check('next-stop: the fix failing as it withholds a play\'s answer: withheld all the same, nothing thrown, the failure listed', !threw && t.startedItems() === 'song1' && failed.includes('could not hook a player\'s play: no destroy'), threw + ' ' + nextStopDetail(t) + ' ' + failed.join(' | '));
});
test('next-stop', async check => {
    // Stop once the next item is being fetched (onPlaybackChanging done): two songs, a film then a song (the video player
    // torn down, holding nothing), and two episodes (the video player fires 'stopped' empty, so Jellyfin stops, but the
    // episode's play comes after). The fix carries out the stop where Jellyfin didn't, and the next item's play isn't
    // started: never handed to the player, its stream let go, the spinner hidden.
    const runs = await Promise.all(['audio', 'mix', 'video'].map(kind => nextStops('f=next-stop', kind)));
    for (const t of runs) { await t.ends(); await t.user(); await t.stop(); await t.fetch(); }
    const [songs, mix, episodes] = runs;
    check('next-stop: Stop while the next item is fetched, two songs and a film then a song: carried out, the next item\'s play not started, counted once', [songs, mix].every(t => t.stopped() && t.next.plays === 0 && !t.next.streamInfo && appliedCount(t.w, 'next-stop') === 1),
        [songs, mix].map(nextStopDetail).join(' | '));
    check('next-stop: ...two episodes: Jellyfin\'s own stop kept, the next episode\'s play not started (its stream let go, the spinner hidden), counted once', episodes.stopped() && episodes.video.plays === 0 && !episodes.video.streamInfo && appliedCount(episodes.w, 'next-stop') === 1 &&
        /kept the next item from playing/.test(appliedDetails(episodes.w, 'next-stop')[0]), nextStopDetail(episodes));
    runs.forEach(t => t.w.close());
    const offs = await Promise.all(['audio', 'mix', 'video'].map(kind => nextStops('f=', kind)));
    for (const t of offs) { await t.ends(); await t.user(); await t.stop(); await t.fetch(); if (t.next === t.audio) { await t.probe(); } await t.load(); }
    check('next-stop: off: the next song plays after the Stop, and the episode after a Stop Jellyfin carried out (the bug the fix is for)', offs.every(t => t.startedItems().split(',').length === 2 && t.pm._currentPlayer === t.next) && offs[2].stops() === 1 && !offs[2].pm.playlist.length,
        offs.map(nextStopDetail).join(' | '));
});
test('next-stop', async check => {
    // Stop while the next item loads: the song's play probing its stream (no source yet, so Jellyfin hears nothing),
    // the episode's loading (Jellyfin stops it; its play, aborted, answers as if it played, htmlMediaHelper.js v12.4
    // lines 198-210, and onPlaybackStarted follows: the episode reported playing after the Stop, with nothing
    // loaded). Fixed: the stop carried out at once, the play's answer withheld, and the song stopped once its source
    // is set.
    const runs = await Promise.all(['audio', 'video', 'audio', 'video'].map((kind, i) => nextStops(i < 2 ? 'f=next-stop' : 'f=', kind)));
    for (const t of runs) { await t.ends(); await t.user(); await t.fetch(); await t.stop(); }
    const [song, episode, songOff, episodeOff] = runs;
    check('next-stop: Stop while the next song probes its stream: carried out at once', song.stops() === 1 && !song.pm.playlist.length && !song.pm._currentPlayer, nextStopDetail(song));
    await song.probe(); await song.load(); await songOff.probe(); await songOff.load();
    check('next-stop: ...its play\'s answer withheld (never reported playing), and the song its source let in torn down, Jellyfin stopped once', !song.src(song.audio) && song.startedItems() === 'song1' && !song.pm._currentPlayer && !song.pm.playlist.length && !song.spinner.shown && appliedCount(song.w, 'next-stop') === 1 && song.stops() === 1,
        nextStopDetail(song));
    check('next-stop: Stop while the next episode loads: Jellyfin\'s stop kept, the aborted play\'s answer withheld (not reported playing after the Stop), counted once', episode.stopped() && appliedCount(episode.w, 'next-stop') === 1 &&
        /loading at a Stop/.test(appliedDetails(episode.w, 'next-stop')[0]), nextStopDetail(episode));
    // The next song's file can't be played: its play fails once its source is set, which 12.4 reports as a start
    // before it handles the error (playbackmanager.js v12.4 lines 2774-2783).
    const [broken, brokenOff] = await Promise.all(['f=next-stop', 'f='].map(f => nextStops(f, 'audio')));
    for (const t of [broken, brokenOff]) {
        await t.ends(); await t.user(); await t.fetch(); await t.stop();
        t.media.playRejects = url => (/\/song2\//.test(url) ? 'NotSupportedError' : null);
        await t.probe();
    }
    check('next-stop: Stop while the next song probes its stream, its file then refused: the failed play\'s answer withheld (not reported playing after the Stop), counted once', broken.startedItems() === 'song1' && broken.stops() === 1 && !broken.pm._currentPlayer &&
        appliedCount(broken.w, 'next-stop') === 1 && brokenOff.startedItems() === 'song1,song2', [broken, brokenOff].map(nextStopDetail).join(' | '));
    check('next-stop: off: the song plays after the Stop, and the episode is reported playing after a Stop Jellyfin carried out, nothing loaded (the bug the fix is for)',
        songOff.startedItems() === 'song1,song2' && songOff.src(songOff.audio) && episodeOff.stops() === 1 && episodeOff.startedItems() === 'ep1,ep2' && episodeOff.pm._currentPlayer === episodeOff.video && !episodeOff.src(episodeOff.video),
        [songOff, episodeOff].map(nextStopDetail).join(' | '));
});
test('next-stop', async check => {
    // Stop while the next song probes its stream, then another song picked in the same player before that play
    // answers: the next song's answer still withheld, the picked song (its source set by then) left playing.
    const t = await nextStops('f=next-stop', 'audio');
    await t.ends(); await t.user(); await t.fetch(); await t.stop();
    await t.pick(songItem('song3')); await t.fetch();
    const both = t.audio.plays === 2; // the next song's play and the picked one's, each waiting for its probe
    await t.probe(); await t.load(); // the next song's answer, in the element both plays share
    const stream = () => t.audio.streamInfo && t.audio.streamInfo.item.Id;
    const withheld = t.startedItems() === 'song1' && !!t.src(t.audio) && stream() === 'song3'; // the element and the picked song's stream left to its play
    await t.probe(); await t.load();
    check('next-stop: another song picked after a Stop while the next one loaded: the next song\'s answer withheld, the picked song left playing', both && withheld && /\/song3\//.test(t.src(t.audio)) && stream() === 'song3' && t.startedItems() === 'song1,song3' &&
        t.pm._currentPlayer === t.audio && t.stops() === 1, `both ${both} withheld ${withheld} ${nextStopDetail(t)}`);
});
test('next-stop', async check => {
    // After a Stop in the gap, something else picked: the next item stays held. Its play coming after the pick isn't
    // started (Stop while the next song is fetched); one under way at the Stop (the song probing), answering once a
    // film picked plays in the video player, is withheld without touching the film: Jellyfin stopped once, the film's
    // queue kept, the song's media torn down. The held item picked again plays.
    const [late, under, again] = await Promise.all([1, 2, 3].map(() => nextStops('f=next-stop', 'audio')));
    await late.ends(); await late.user(); await late.stop(); late.pm.play({ items: [filmItem('film9')] }).catch(() => {}); await late.fetch();
    check('next-stop: something picked after a Stop while the next song was fetched: the song\'s play coming after not started', late.audio.plays === 0 && late.startedItems() === 'song1' && late.stops() === 1 && appliedCount(late.w, 'next-stop') === 1,
        nextStopDetail(late));
    await under.ends(); await under.user(); await under.fetch(); await under.stop();
    await under.pick(filmItem('film9')); await under.fetch(); await under.load();
    const filmPlays = under.startedItems() === 'song1,film9';
    await under.probe();
    const letIn = /\/song2\//.test(under.src(under.audio)); // the song's source, set at its probe's answer
    await under.load();
    check('next-stop: a film picked after a Stop while the next song loaded: the song withheld and torn down, the film left playing with its queue, Jellyfin stopped once',
        filmPlays && letIn && !under.src(under.audio) && /\/film9\//.test(under.src(under.video)) && under.pm._currentPlayer === under.video && under.pm.playlist.length === 1 && under.stops() === 1 && under.startedItems() === 'song1,film9',
        `film ${filmPlays} let in ${letIn} ${nextStopDetail(under)} video ${under.src(under.video)}`);
    await again.ends(); await again.user(); await again.stop(); again.pm.play({ items: [songItem('song2')] }).catch(() => {}); await again.fetch(); await again.fetch(); await again.probe(); // Jellyfin's own play of it, then the pick's
    await again.load();
    check('next-stop: the next song picked again after the Stop: it plays', again.audio.plays === 1 && again.startedItems() === 'song1,song2', nextStopDetail(again));
});
test('next-stop', async check => {
    // The withheld play's teardown failing (the player's stop and destroy throwing): its answer withheld all the same.
    // Another player's playbackstop naming nothing next as the Stop settles isn't Jellyfin stopping: the Stop is
    // carried out.
    const [failing, other] = await Promise.all([1, 2].map(() => nextStops('f=next-stop', 'audio')));
    await failing.ends(); await failing.user(); await failing.fetch(); await failing.stop();
    failing.audio.destroy = failing.audio.stop = () => { throw new Error('teardown failed'); };
    await failing.probe(); await failing.load();
    check('next-stop: the withheld play\'s teardown failing: not reported playing after the Stop', failing.startedItems() === 'song1', nextStopDetail(failing));
    await other.ends();
    await other.step(() => {
        other.pm.stop();
        other.w.Events.trigger(other.pm, 'playbackstop', [{ player: { id: 'remote', isLocalPlayer: false }, state: {}, nextItem: null }]);
    });
    await other.user();
    check('next-stop: another player\'s playbackstop naming nothing next as the Stop settles: the Stop still carried out', !other.pm.playlist.length && !other.pm._currentPlayer && other.audio.plays === 0 && appliedCount(other.w, 'next-stop') === 1,
        nextStopDetail(other));
});
test('next-stop', async check => {
    // A book in another plugin's player, then a song in Jellyfin's audio player: Stop while the song is fetched. With
    // that plugin's own fix (its player fires 'stopped' empty, as DogEar's does) Jellyfin stops, but the song's play
    // under way goes on: the song plays after the Stop. The fix holds the song (its play not started), and leaves the
    // other player alone: nothing handed to it, nothing judged. Without such a fix there, the Stop is that plugin's to
    // carry out: the song still held, the other player no longer current, or the next pick would be lost (3617).
    const runs = await Promise.all([['f=next-stop', { bookHears: true }], ['f=', { bookHears: true }], ['f=&c=next-stop', {}]].map(([f, o]) => nextStops(f, 'book', o)));
    const [fixed, off, deaf] = runs;
    let handed = 0;
    for (const t of runs) { await t.ends(); await t.user(); }
    deaf.w.Events.on(deaf.book, 'stopped', () => { handed++; }); // from the Stop on
    for (const t of runs) { await t.stop(); await t.fetch(); }
    check('next-stop: a book in another plugin\'s player, Stop while the song next is fetched: Jellyfin stopped by that plugin, the song\'s play coming after not started, counted once', fixed.stopped() && fixed.audio.plays === 0 && appliedCount(fixed.w, 'next-stop') === 1,
        nextStopDetail(fixed));
    await off.probe(); await off.load();
    check('next-stop: off: the song plays after the Stop (the bug the fix is for)', off.startedItems() === 'book1,song1' && off.stops() === 1, nextStopDetail(off));
    check('next-stop: another plugin\'s player hearing nothing: the song still held, nothing handed to that player, only the song\'s play judged', deaf.audio.plays === 0 && !handed && !deaf.pm._currentPlayer && checksOf(deaf) === 'next-stop:bug',
        `${nextStopDetail(deaf)} handed ${handed} ${checks(deaf.posts)}`);
});
test('next-stop', async check => {
    // A Stop just after a pick or Next, while playInternal checks the network (before onPlaybackChanging): Jellyfin
    // stops the song (its fade-out, then 'stopped'), and the new item's play that comes after (no player to stop by
    // then) isn't started. A film picked, the Stop's fade over before the checks end; Next (the same player) likewise;
    // and a film picked whose onPlaybackChanging comes during the Stop's fade-out and cuts it short (Jellyfin then
    // hears neither stop), the Stop carried out at that playbackstop. Off: the new item plays after the Stop.
    const o = { precheck: true };
    const runs = await Promise.all(['f=next-stop', 'f=next-stop', 'f=next-stop', 'f=', 'f=', 'f='].map(f => nextStops(f, 'audio', o)));
    const [film, next, cut, filmOff, nextOff, cutOff] = runs;
    for (const t of [film, filmOff]) { await t.pick(filmItem('film9')); await t.stop(); await t.fade(); await t.precheck(); await t.fetch(); }
    for (const t of [next, nextOff]) { await t.nextTrack(); await t.stop(); await t.fade(); await t.precheck(); await t.fetch(); }
    for (const t of [cut, cutOff]) { await t.pick(filmItem('film9')); await t.stop(); await t.precheck(); await t.fade(); await t.fetch(); }
    check('next-stop: Stop just after a film is picked, before Jellyfin stops the song: the song stopped as at any Stop, the film\'s play coming after not started (its stream let go, the spinner hidden), counted once',
        film.stopped() && film.video.plays === 0 && !film.video.streamInfo && appliedCount(film.w, 'next-stop') === 1 && /just after Next or a pick/.test(appliedDetails(film.w, 'next-stop')[0]), nextStopDetail(film));
    check('next-stop: ...the same after Next: the next song\'s play not started', next.stopped() && next.audio.plays === 0 && appliedCount(next.w, 'next-stop') === 1, nextStopDetail(next));
    check('next-stop: ...the film\'s onPlaybackChanging cutting the Stop\'s fade-out short: the Stop carried out at its playbackstop, the film not started, the song reported stopped once', cut.stopped() && cut.video.plays === 0 && cut.stoppedItems() === 'song1' && appliedCount(cut.w, 'next-stop') === 1,
        nextStopDetail(cut));
    await nextOff.probe(); await nextOff.load();
    for (const t of [filmOff, cutOff]) { await t.load(); }
    check('next-stop: off: the film, or the next song, plays after the Stop (the bug the fix is for)', filmOff.startedItems() === 'song1,film9' && nextOff.startedItems() === 'song1,song2' && cutOff.startedItems() === 'song1,film9',
        [filmOff, nextOff, cutOff].map(nextStopDetail).join(' | '));
});
test('next-stop', async check => {
    // A Stop while onPlaybackChanging fades the song out for a film picked (stop(true): another player next): passed
    // on, it cuts that fade-out short, neither stop ever settles and Jellyfin, deaf to the audio player until its own
    // stop ends, hears neither: the song left current, the queue kept, the spinner shown, the film never played. Fixed:
    // the Stop waits for that fade-out, then is carried out at the film's playbackstop, the film's play refused, and
    // playbackManager.stop's answer settles.
    const o = { precheck: true };
    const [fixed, off] = await Promise.all(['f=next-stop', 'f='].map(f => nextStops(f, 'audio', o)));
    // The Stop comes as the fade-out begins, no timer between them: the fade-out is 0.6 s of timers.
    for (const t of [fixed, off]) {
        await t.pick(filmItem('film9'));
        await t.atOnce(() => t.pm.release('precheck'));
        t.fading = t.audio._isFadingOut === true;
        await t.atOnce(() => { t.stopAnswer = t.pm.stop(); });
        t.atStop = t.fading && t.stops() === 0 && !!t.src(t.audio) && t.pm._currentPlayer === t.audio;
    }
    check('next-stop: Stop during the fade-out for a picked film: not passed on yet (the fade-out goes on)', fixed.atStop && off.fading, `fading ${fixed.fading} ${off.fading} ${nextStopDetail(fixed)}`);
    let answered = false;
    fixed.stopAnswer.then(() => { answered = true; });
    for (const t of [fixed, off]) { await t.fade(); }
    await fixed.fetch();
    check('next-stop: ...carried out once the fade-out ends: stopped as at any Stop, the song reported stopped once, the film not started, counted once, the Stop\'s answer settled',
        fixed.stopped() && fixed.stoppedItems() === 'song1' && fixed.video.plays === 0 && appliedCount(fixed.w, 'next-stop') === 1 && answered, `${nextStopDetail(fixed)} answered ${answered}`);
    await off.fetch();
    check('next-stop: off: the fade-out cut short, nothing more: the song current, the queue kept, the spinner shown, no stop reported, the film never played (the bug the fix is for)',
        off.pm._currentPlayer === off.audio && off.pm.playlist.length === 2 && off.spinner.shown && !off.stops() && !off.stoppedItems() && off.video.plays === 0, nextStopDetail(off));
});
test('next-stop', async check => {
    // Left alone: Next with no Stop (the next song plays; a Stop once it plays is Jellyfin's own); a pick after a Stop
    // in a move (the user's: it plays, the film the Stop was for doesn't). And a pick with nothing playing, once a Stop has
    // stopped the song: a first item, as on a fresh page, so a Stop while it is fetched keeps it from playing.
    const o = { precheck: true };
    const runs = await Promise.all([1, 2, 3].map(() => nextStops('f=&c=next-stop', 'audio', o)));
    const [plain, idle, again] = runs;
    await plain.nextTrack(); await plain.precheck(); await plain.fetch(); await plain.probe(); await plain.load(); await plain.stop(); await plain.fade();
    check('next-stop: Next, no Stop: the next song plays; a Stop once it plays is Jellyfin\'s own, nothing counted or judged', plain.startedItems() === 'song1,song2' && plain.stops() === 1 && !plain.src(plain.audio) && !appliedCount(plain.w, 'next-stop') && !checks(plain.posts).length,
        nextStopDetail(plain));
    await idle.stop(); await idle.fade();
    const quiet = idle.stops() === 1 && !appliedCount(idle.w, 'next-stop') && !checksOf(idle); // that Stop was Jellyfin's own
    await idle.pick(filmItem('film9')); await idle.stop(); await idle.precheck(); await idle.fetch();
    check('next-stop: a pick with nothing playing, once a song was stopped: a first item, as on a fresh page (its play not started after the Stop, the bug, counted once)', quiet && idle.startedItems() === 'song1' && idle.video.plays === 0 && !idle.pm._currentPlayer &&
        appliedCount(idle.w, 'next-stop') === 1 && checksOf(idle) === 'next-stop:bug', `quiet ${quiet} ${nextStopDetail(idle)} ${checksOf(idle)}`);
    await again.pick(filmItem('film9')); await again.stop(); await again.fade();
    again.pm.play({ items: [songItem('song3')] }).catch(() => {});
    await again.precheck(); await again.fetch(); // the film's
    await again.precheck(); await again.fetch(); await again.probe(); await again.load();
    check('next-stop: a pick after a Stop in a move: the user\'s, it plays; the film stopped doesn\'t, counted once', again.startedItems() === 'song1,song3' && again.video.plays === 0 && appliedCount(again.w, 'next-stop') === 1, nextStopDetail(again));
});
test('next-stop', async check => {
    // Checking and watching: the bug reported, and repaired. A Stop Jellyfin carried out with nothing played after,
    // Stop before nextTrack: a clean pass once 10 s have gone by where the player held nothing (a song's end, the
    // audio player hearing the Stop as a Jellyfin without the bug would); two episodes (the video player hears a Stop
    // even empty) tell nothing.
    const runs = await Promise.all([['f=&c=next-stop', 'audio'], ['f=&w=next-stop', 'audio'], ['f=&c=next-stop', 'audio', { fixedStop: true }], ['f=&c=next-stop', 'video'],
        ['f=&c=next-stop', 'video'], ['f=&c=next-stop', 'audio', { fixedStop: true }]].map(([f, kind, o]) => nextStops(f, kind, o)));
    const [asked, watched, clean, episodes, late, live] = runs;
    for (const t of [asked, watched]) { await t.ends(); await t.user(); await t.stop(); await t.fetch(); }
    for (const t of [clean, episodes]) { await t.ends(); await t.stop(); await t.user(); }
    await late.ends(); await late.user(); await late.stop(); await late.fetch();
    // The next item a Live TV channel, its stream open on the server.
    await live.ends(); await live.user(); await live.stop();
    const opened = liveChannels(live, [live.audio]);
    await live.fetch();
    // A radio channel next, its HEAD request held at the Stop: its answer is withheld, and its stream closed.
    const radio = await nextStops('f=next-stop', 'audio'), tuned = liveChannels(radio, [radio.audio]);
    await radio.ends(); await radio.user(); await radio.fetch(); await radio.stop(); await radio.probe(); await radio.load();
    check('next-stop: a radio channel next, loading at the Stop: not playing after it, its stream closed once', radio.stopped() && tuned.ends() === 'encoding 1,close 1', `${tuned.ends()} ${nextStopDetail(radio)}`);
    await wait(10100);
    check('next-stop check: the bug, once, and repaired', checksOf(asked) === 'next-stop:bug' && asked.stopped() && asked.next.plays === 0, `${checks(asked.posts)} ${nextStopDetail(asked)}`);
    check('next-stop watch: the bug reported, and the fix back on (repaired)', checksOf(watched) === 'next-stop:bug' && watched.stopped() && modeOf(watched.w, 'next-stop') === 'fix', checksOf(watched));
    check('next-stop check: Jellyfin carrying out a Stop the player held nothing for (a song\'s end), nothing played after: a clean pass, nothing counted', clean.stopped() && checksOf(clean) === 'next-stop:clean' && !appliedCount(clean.w, 'next-stop'), `${checks(clean.posts)} ${nextStopDetail(clean)}`);
    check('next-stop check: ...a Live TV channel next, coming after it: not started either, its stream closed; the bug, no clean pass', live.audio.plays === 0 && opened.ends() === 'encoding 1,close 1' && checksOf(live) === 'next-stop:bug', `${opened.ends()} ${checks(live.posts)} ${nextStopDetail(live)}`);
    check('next-stop check: two episodes, the video player hearing the Stop even empty: no clean pass, nothing judged', episodes.stopped() && !checks(episodes.posts).length, `${checks(episodes.posts)} ${nextStopDetail(episodes)}`);
    check('next-stop check: Jellyfin carrying out the Stop, the next episode\'s play coming after: the bug, no clean pass', checksOf(late) === 'next-stop:bug' && late.stopped(), `${checks(late.posts)} ${nextStopDetail(late)}`);
});
test('next-stop', async check => {
    // Left alone: songs in another plugin's player (no gap opens, its play not wrapped: the Stop is Jellyfin's, and
    // the next song plays as Jellyfin has it), or in one of Jellyfin's with a queue of its own (handed the songs at
    // the pick, it moves on by itself: playbackManager stops nothing and announces nothing); a Stop once the next
    // song plays (the gap closed at playbackstart); a Stop with nothing next.
    const runs = await Promise.all([['audio', { other: true }], ['audio', { ownQueue: true }], ['audio'], ['audio']].map(([kind, o]) => nextStops('f=&c=next-stop', kind, o)));
    const [other, ownQueue, after, plain] = runs;
    await other.ends(); await other.stop(); await other.user(); await other.fetch(); await other.probe(); await other.load();
    await ownQueue.stop();
    const handed = ownQueue.audio.played.join(); // the list, at the pick: playbackManager goes on to nothing
    await ownQueue.step();
    check('next-stop: another plugin\'s player (its play not wrapped), or one with a queue of its own (handed the list): the Stop left to Jellyfin, nothing counted or judged', !Object.prototype.hasOwnProperty.call(other.audio, '__wcfNextPlay') && other.startedItems() === 'song1,song2' &&
        handed === 'song1,song2' && ownQueue.audio.plays === 0 && !ownQueue.pm.stops.length && [other, ownQueue].every(t => !appliedCount(t.w, 'next-stop') && !checks(t.posts).length), [other, ownQueue].map(t => `${nextStopDetail(t)} ${checks(t.posts)}`).join(' | ') + ' handed ' + handed);
    await after.ends(); await after.user(); await after.fetch(); await after.probe(); await after.load(); await after.stop(); await after.fade();
    check('next-stop: a Stop once the next song plays: Jellyfin\'s own, nothing counted or judged', after.startedItems() === 'song1,song2' && after.stops() === 1 && !after.src(after.audio) && !after.pm.playlist.length && !appliedCount(after.w, 'next-stop') && !checks(after.posts).length, nextStopDetail(after));
    await plain.stop(); await plain.fade();
    check('next-stop: a Stop while a song plays: Jellyfin\'s own, nothing counted or judged', plain.stops() === 1 && !plain.src(plain.audio) && !plain.pm.playlist.length && plain.stoppedItems() === 'song1' && !appliedCount(plain.w, 'next-stop') && !checks(plain.posts).length, nextStopDetail(plain));
});
test('next-stop', async check => {
    // Left alone: a playbackManager.stop naming a player that isn't current, jellyfin-web's own (remotecontrolautoplay's
    // of the local player a remote device took over from, a failed play's cleanup), not the user's Stop. In a gap (a
    // film ending, a song next: the audio player stopped, holding nothing, so Jellyfin hears nothing) and in a move (a
    // film picked during a song: the video player stopped before onPlaybackChanging): nothing held, counted or judged,
    // and the song, and the film, play.
    const [inGap, inMove] = await Promise.all([nextStops('f=&c=next-stop', 'mix'), nextStops('f=&c=next-stop', 'audio', { precheck: true })]);
    await inGap.ends();
    await inGap.step(() => { inGap.pm.stop(inGap.audio); });
    await inGap.user(); await inGap.fetch(); await inGap.probe(); await inGap.load();
    await inMove.pick(filmItem('film9'));
    await inMove.step(() => { inMove.pm.stop(inMove.video); });
    await inMove.precheck(); await inMove.fade(); await inMove.fetch(); await inMove.load();
    check('next-stop: a stop of a player that isn\'t current, in a gap: Jellyfin\'s own, the song next plays, nothing counted or judged', inGap.startedItems() === 'film1,song1' && inGap.pm._currentPlayer === inGap.audio &&
        !appliedCount(inGap.w, 'next-stop') && !checks(inGap.posts).length, `${nextStopDetail(inGap)} ${checks(inGap.posts)}`);
    check('next-stop: ...in a move: the film picked plays, nothing counted or judged', inMove.startedItems() === 'song1,film9' && inMove.pm._currentPlayer === inMove.video &&
        !appliedCount(inMove.w, 'next-stop') && !checks(inMove.posts).length, `${nextStopDetail(inMove)} ${checks(inMove.posts)}`);
});
// Player let go (nothing current, no playerchange) as onPlaybackChanging's stop leaves it holding nothing: DogEar
// does that with its own, stale-player with Jellyfin's in the Android app.
const letGoAtStop = (t, player) => t.w.Events.on(t.pm, 'playbackstop', (e, info) => { if (info.player === player && info.nextItem && !player.streamInfo) { t.pm._currentPlayer = null; } });
test('next-stop', async check => {
    // A book in another plugin's player, then a song: that plugin lets its player go as onPlaybackChanging's stop
    // leaves it holding nothing, so the now-playing bar's Stop still names it. With none current, a stop naming the
    // player the gap began from is the user's: the song held, as for a Stop naming none.
    const t = await nextStops('f=next-stop', 'book', { bookHears: true });
    letGoAtStop(t, t.book);
    await t.ends(); await t.user();
    const letGo = t.pm._currentPlayer === null;
    await t.step(() => { t.pm.stop(t.book); });
    await t.fetch();
    check('next-stop: a book\'s player let go by its plugin, the bar\'s Stop naming it while the song next is fetched: the song\'s play not started, counted once', letGo && t.stopped() && t.audio.plays === 0 && appliedCount(t.w, 'next-stop') === 1,
        `let go ${letGo} ${nextStopDetail(t)}`);
});
test('next-stop', async check => {
    // Jellyfin's audio player let go (nothing current) as onPlaybackChanging's stop leaves it holding nothing, a film
    // picked (stale-player does that in the Android app), then a Stop naming no player while the film is fetched (the
    // app's notification): Jellyfin's stop given the player the gap began from, as the bar's Stop gives it, so it is
    // carried out at once, the film next in Jellyfin's video player or in the app's (handed the list, held too).
    const [web, own] = await Promise.all([false, true].map(async appVideo => {
        const t = await nextStops('f=next-stop', 'audio', { appVideo });
        letGoAtStop(t, t.audio);
        await t.pick(filmItem('film9')); await t.fade();
        const letGo = t.pm._currentPlayer === null;
        await t.stop();
        t.atStop = { letGo, stops: t.stops(), queue: t.pm.playlist.length, current: t.pm._currentPlayer && t.pm._currentPlayer.id };
        await t.fetch();
        return t;
    }));
    const atStopOk = t => t.atStop.letGo && t.atStop.stops === 1 && !t.atStop.queue && !t.atStop.current;
    check('next-stop: the audio player let go as a film was picked, a Stop naming no player while the film is fetched: carried out at once (Jellyfin\'s stop given the audio player), the film\'s play not started, counted once',
        atStopOk(web) && web.stopped() && web.video.plays === 0 && appliedCount(web.w, 'next-stop') === 1, `${JSON.stringify(web.atStop)} ${nextStopDetail(web)}`);
    check('next-stop: ...the film for the Android app\'s player (a queue of its own): carried out at once all the same, and the list it is handed after the Stop not played', atStopOk(own) && own.video.plays === 0 && appliedCount(own.w, 'next-stop') === 1, `${JSON.stringify(own.atStop)} ${nextStopDetail(own)}`);
});
test('next-stop', async check => {
    // The film handed to the Android app's player with no Stop: that ends its gap (the app's player never becomes current
    // nor announces playbackstart), so a Stop naming no player later, with none current (a theme song's stopIfPlaying,
    // a remote's Stop), is Jellyfin's own: nothing held, counted or judged.
    // And a Stop just after the film is picked (a move: the song still playing), which Jellyfin carries out: the list
    // it then hands the app's player isn't played.
    const [t, moved] = await Promise.all([nextStops('f=&c=next-stop', 'audio', { appVideo: true }), nextStops('f=next-stop', 'audio', { appVideo: true, precheck: true })]);
    letGoAtStop(t, t.audio);
    await t.pick(filmItem('film9')); await t.fade(); await t.fetch();
    const played = t.video.plays === 1 && t.exo.played.join() === 'film9';
    await t.stop();
    check('next-stop: the film handed to the Android app\'s player ends its gap: a Stop naming no player after is Jellyfin\'s own, nothing counted or judged', played && t.stops() === 0 && !appliedCount(t.w, 'next-stop') && !checks(t.posts).length,
        `played ${played} ${nextStopDetail(t)} ${checks(t.posts)}`);
    await moved.pick(filmItem('film9')); await moved.stop(); await moved.fade(); await moved.precheck(); await moved.fetch();
    check('next-stop: ...a Stop just after the film is picked: carried out, the list the app\'s player is handed after not played, counted once', moved.stopped() && moved.video.plays === 0 && appliedCount(moved.w, 'next-stop') === 1, nextStopDetail(moved));
});
test('next-stop', async check => {
    // Stop naming no player before the player's play: 12.4's stop has no player to act on, and the song plays.
    const [on, off, checked, watched, named, film] = await Promise.all(['f=next-stop', 'f=', 'f=&c=next-stop', 'f=&c=&w=next-stop', 'f=next-stop'].map(f => firstStop(f)).concat(firstStop('f=next-stop', { film: true })));
    for (const t of [on, off, checked, watched, film]) {
        await t.pick(); await t.pm.stop(); await t.fetched();
    }
    check('next-stop: a Stop while a first song is fetched, no player current: the song\'s play not started, nothing reported playing, counted once',
        !on.startedItems() && !on.plays() && !on.pm.getCurrentPlayer() && appliedCount(on.w, 'next-stop') === 1 && !on.w.__webClientFixes.failed.length, on.detail());
    check('next-stop: ...a first film, fetched: the same', !film.startedItems() && !film.plays() && appliedCount(film.w, 'next-stop') === 1, film.detail());
    check('next-stop: ...off: the song plays, as Jellyfin has it', off.startedItems() === 'song1' && off.plays() && !appliedCount(off.w, 'next-stop'), off.detail());
    check('next-stop: ...checking: the bug, and repaired', !checked.startedItems() && checksOf(checked) === 'next-stop:bug', checked.detail());
    check('next-stop: ...watching: the bug reported, and repaired from then on', !watched.startedItems() && checksOf(watched) === 'next-stop:bug' && appliedCount(watched.w, 'next-stop') === 1, watched.detail());
    // A stop naming a player (jellyfin-web's own clean-up of a player) isn't the user's.
    await named.pick(); await named.pm.stop(named.video); await named.fetched();
    check('next-stop: ...a stop naming a player: left to Jellyfin, the song plays, nothing counted', named.startedItems() === 'song1' && !appliedCount(named.w, 'next-stop'), named.detail());
});
// One item pressed twice, the ways the script has it: from its start each press is handed a copy of the item (shared: a
// number for each play, step 1); from a place (Resume) both presses have the page's one item, the second's options
// taking the first's place on it (playbackmanager.js v12.4 2353).
const PLACE = { startPositionTicks: 600000000 };
const WAYS = [undefined, PLACE];
// Whether nothing plays or is current, the spinner off, and nothing failed.
const nothingOn = t => !t.plays() && !t.elements().some(el => el.getAttribute('src') && !el.paused) && !t.pm.getCurrentPlayer() && !t.spinner.shown && !t.w.__webClientFixes.failed.length;
// Whether nothing plays, loads or is shown as playing, the spinner off, the fix having stepped in once and nothing failed.
const allStopped = t => !t.startedItems() && !t.element() && !t.loading().length && !t.pm.getCurrentPlayer() && !t.spinner.shown && appliedCount(t.w, 'next-stop') === 1 && !t.w.__webClientFixes.failed.length;
test('next-stop', async check => {
    // Stop once the player's play is under way (its file slow to come): the load is ended at the Stop, as the
    // player's own stop would end it, and its answer withheld. A film's too: torn down before it begins to play, it
    // never asks for the video page.
    // The players are registered once the fixes are there, as on a page of jellyfin-web's (here and below).
    const fresh = (fixes, opts) => firstStop(fixes, Object.assign({ slow: true, registered: true }, opts));
    const [song, film, checked, watched, off, clean] = await Promise.all([fresh('f=next-stop'), fresh('f=next-stop', { film: true }), fresh('f=&c=next-stop', { film: true }),
        fresh('f=&c=&w=next-stop', { film: true }), fresh('f=', { film: true }), fresh('f=&c=next-stop')]);
    for (const t of [song, film, checked, watched, off]) {
        await t.pick(); await t.fetched();
        t.el = t.element();
        t.under = !!t.el && t.spinner.shown;
        await t.pm.stop(); await followed();
        t.atStop = !t.element() && !t.w.document.querySelector('video') && !(t.el && t.el.getAttribute('src'));
        if (t.el && t.el.getAttribute('src')) { t.media.metadata(t.el, 180); }
        await followed();
    }
    check('next-stop: a Stop while a first song\'s file loads: not reported playing, its element emptied, counted once', song.under && allStopped(song), song.detail());
    check('next-stop: ...a first film\'s file: ended at the Stop (its element emptied and out of the page before the file comes), not reported playing, the spinner hidden, counted once', film.under && film.atStop && allStopped(film), `${film.atStop} ${film.detail()}`);
    check('next-stop: ...checking: the bug, and repaired', checked.atStop && allStopped(checked) && checksOf(checked) === 'next-stop:bug', checked.detail());
    check('next-stop: ...watching: left to load at the Stop, the bug reported as the film is about to play, and repaired', watched.under && !watched.atStop && allStopped(watched) && checksOf(watched) === 'next-stop:bug' && modeOf(watched.w, 'next-stop') === 'fix', `${watched.atStop} ${watched.detail()}`);
    check('next-stop: ...off: the film plays', off.under && off.startedItems() === 'film1' && off.plays(), off.detail());
    // The film picked again plays, once.
    film.pm.unhold('playbackInfo'); film.media.defaultDuration = 180;
    film.pm.play({ items: [film.item] }).catch(() => {});
    await until(() => film.startedItems() === 'film1', 30000);
    check('next-stop: ...the film picked again after that: it plays, once', film.startedItems() === 'film1' && film.plays() && film.w.document.querySelectorAll('video').length === 1 && appliedCount(film.w, 'next-stop') === 1, film.detail());
    // No Stop: the first song plays, and a Stop once it plays is Jellyfin's own: nothing counted or judged.
    await clean.pick(); await clean.fetched(); await clean.arrive();
    const played = clean.startedItems() === 'song1' && clean.plays();
    await clean.pm.stop(); await clean.faded();
    check('next-stop: a first song with no Stop plays; a Stop once it plays is Jellyfin\'s: nothing counted or judged', played && !clean.plays() && !appliedCount(clean.w, 'next-stop') && !checksOf(clean), clean.detail());
});
test('next-stop', async check => {
    // A Stop with nothing playing stops every play asked for before it, by the plays' numbers, wherever each is. A
    // film's Play, or its Resume (WAYS), pressed twice (with skipped-load, which drops the first press's load, and
    // without): Stop while the second press's file loads, or while the server is asked for its stream.
    const twice = async (fixes, asked, press) => {
        const t = await firstStop(fixes, { slow: true, film: true, registered: true });
        await t.pick(t.item, press); await t.fetched(); await until(() => t.loading().length > 0, 30000);
        await t.pick(t.item, press); await followed();
        if (!asked) { const n = t.media.loads.length; await t.fetched(); await until(() => t.media.loads.length > n, 30000); }
        await t.pm.stop(); await followed();
        if (asked) { await t.fetched(); }
        await t.arriveAll();
        return t;
    };
    // Each name: the run from its start, and the one from a place.
    const [loads, asked, both, bothAsked, off] = await Promise.all([['f=next-stop', false], ['f=next-stop', true], ['f=next-stop,skipped-load', false], ['f=next-stop,skipped-load', true], ['f=skipped-load', false]]
        .map(([fixes, early]) => Promise.all(WAYS.map(press => twice(fixes, early, press)))));
    const said = ts => ts.map(t => t.detail()).join(' | ');
    check('next-stop: a film picked twice with nothing playing, Stop while the second press\'s file loads: nothing plays or is shown as playing, the spinner hidden; from its start and from a place', [...loads, ...both].every(nothingOn), said([...loads, ...both]));
    check('next-stop: ...Stop while the server is asked for the second press\'s stream: the same', [...asked, ...bothAsked].every(nothingOn), said([...asked, ...bothAsked]));
    check('next-stop: ...counted once each, skipped-load on too', [...loads, ...asked, ...both, ...bothAsked].every(t => appliedCount(t.w, 'next-stop') === 1), said([...loads, ...asked, ...both, ...bothAsked]));
    check('next-stop: ...off, skipped-load alone: the film plays after the Stop (Jellyfin\'s bug)', off.every(t => t.plays() && t.startedItems() === 'film1'), said(off));
});
test('next-stop', async check => {
    // Two items picked while neither has started, then Stop: neither plays, whichever the server answers first, and
    // whether one of them already loads in its player.
    const two = async (fixes, order, under) => {
        const t = await firstStop(fixes, { slow: true, registered: true }), items = { song: songItem('song1'), film: filmItem('film1') };
        await t.pick(items[order[0]]);
        if (under) { await t.fetched(); await until(() => t.loading().length > 0, 30000); }
        await t.pick(items[order[1]]);
        await t.pm.stop(); await followed();
        while (t.pm.held('playbackInfo')) { await t.fetched(); }
        await t.arriveAll();
        return t;
    };
    const runs = await Promise.all(['f=next-stop', 'f=next-stop,skipped-load'].flatMap(f => [['song', 'film'], ['film', 'song']].flatMap(order => [false, true].map(under => two(f, order, under)))));
    check('next-stop: two items picked before either starts, then Stop: neither plays nor is reported playing, counted once, with skipped-load and without',
        runs.every(allStopped), runs.map(t => t.detail()).join(' | '));
    const off = await two('f=skipped-load', ['song', 'film'], true);
    check('next-stop: ...off: one plays after the Stop (Jellyfin\'s bug)', !!off.startedItems() && off.plays(), off.detail());
});
// items played, the first one started.
const playFirst = async (t, items, options) => {
    t.pm.unhold('playbackInfo');
    t.pm.play(Object.assign({ items }, options)).catch(() => {});
    await until(() => t.startedItems() === items[0].Id, 30000); await followed();
};
// steps, by name, does[step] or else pick(step) for each; then every wait before the players are asked, and for a
// stream, answered in turn, rounds times, and every file there.
const runSteps = async (t, steps, does, pick, rounds) => {
    for (const step of steps.split(' ')) { await (does[step] || (() => pick(step)))(); await followed(); }
    for (let i = 0; i < rounds; i++) {
        for (const gate of ['precheck', 'playbackInfo']) {
            if (t.pm.held(gate)) { t.pm.release(gate); await followed(); }
        }
    }
    await t.arriveAll();
};
// Another plugin's player listed, which plays books alone, beside Jellyfin's.
const BESIDE_BOOKS = { registered: true, players: p => [Object.assign(p.another('dogearplayer'), { canPlayItem: item => /^book/.test(item.Id) }), p.audio, p.video] };
test('next-stop', async check => {
    // A Stop before playbackManager has asked its players about the item: the play is refused there, with nothing
    // asked of the server for it. And what is picked after the Stop plays, the stopped one never.
    const [early, found, later, app] = await Promise.all([firstStop('f=next-stop', { film: true, registered: true }), firstStop('f=next-stop', { film: true }), firstStop('f=next-stop', { slow: true, film: true, registered: true }), firstStop('f=next-stop', { film: true, app: true, registered: true })]);
    for (const t of [early, found]) {
        await heldBeforeAsked(t);
        await t.pm.stop(); t.pm.unhold('precheck'); t.pm.release('precheck'); await followed();
    }
    check('next-stop: a Stop before the players are asked about a first film: refused there (the server not asked for its stream), counted once', !early.pm.held('playbackInfo') && allStopped(early), `asked ${early.pm.held('playbackInfo')} ${early.detail()}`);
    // Players the page had before the fixes are given their part only at a first start: the film is stopped as it
    // is handed to its player.
    const asked = found.pm.held('playbackInfo');
    await found.fetched();
    check('next-stop: ...the players registered before the fixes: the film not handed to its player, counted once', asked === 1 && allStopped(found), `asked ${asked} ${found.detail()}`);
    await later.pick(); await later.fetched(); await until(() => later.loading().length > 0, 30000);
    const el = later.loading().pop();
    await later.pm.stop(); await followed();
    later.pm.unhold('playbackInfo'); later.media.defaultDuration = 180;
    later.pm.play({ items: [songItem('song2')] }).catch(() => {});
    await until(() => later.startedItems() === 'song2', 30000);
    if (el) { later.media.metadata(el, 180); await followed(); }
    check('next-stop: a song picked after a Stop in a first film\'s load: the song alone plays', !!el && later.startedItems() === 'song2' && later.plays() && later.w.document.querySelectorAll('video').length === 0 && later.pm.getCurrentPlayer() === later.audio && !later.w.__webClientFixes.failed.length, later.detail());
    // The Android app's own player, handed the list once the server has answered: not handed it after a Stop.
    await app.pick(); await app.pm.stop(); await app.fetched();
    check('next-stop: a Stop while a first film for the Android app\'s player is fetched: its list not handed over, counted once', !app.exo.played.length && appliedCount(app.w, 'next-stop') === 1 && !app.w.__webClientFixes.failed.length, `${app.exo.played} ${app.detail()}`);
});
test('next-stop', async check => {
    // A film handed to its player before the player has made its element (the page's first video waits for the
    // player's style sheet): nothing to tear down at the Stop, so the load is torn down as it answers. Its Play, or
    // its Resume (WAYS), pressed twice by then, with skipped-load on, which hands the player the newer press alone:
    // the same.
    const waiting = async (fixes, presses, press) => {
        const go = [];
        const t = await firstStop(fixes, { slow: true, film: true, registered: true, players: p => {
            const play = p.video.play;
            p.video.play = function (o) { return new Promise(resolve => { go.push(resolve); }).then(() => play.call(this, o)); };
            return [p.audio, p.video];
        } });
        for (let i = 0; i < presses; i++) { await t.pick(t.item, press); }
        for (let i = 0; i < presses; i++) { await t.fetched(); }
        await until(() => go.length > 0, 30000); await followed();
        t.none = !t.w.document.querySelector('video');
        await t.pm.stop(); await followed();
        go.forEach(resolve => resolve());
        await t.arriveAll();
        return t;
    };
    const [once, twices, offs] = await Promise.all([waiting('f=next-stop', 1), Promise.all(WAYS.map(press => waiting('f=next-stop,skipped-load', 2, press))), Promise.all(WAYS.map(press => waiting('f=skipped-load', 2, press)))]);
    check('next-stop: a Stop before a first film\'s player has made its element: torn down as its play answers, not reported playing, counted once', once.none && allStopped(once) && !once.w.document.querySelector('video'), once.detail());
    check('next-stop: ...pressed twice by then, from its start or from a place, skipped-load on too: the same', twices.every(twice => twice.none && allStopped(twice) && !twice.w.document.querySelector('video')), twices.map(t => t.detail()).join(' | '));
    check('next-stop: ...off, skipped-load alone: the film plays after the Stop (Jellyfin\'s bug)', offs.every(off => off.none && off.plays() && !!off.startedItems()), offs.map(t => t.detail()).join(' | '));
});
test('next-stop', async check => {
    // A film's Resume pressed twice on its page hands playbackManager the page's one item both times (itemDetails
    // v12.4 1973-1976), and the second press's options take the first's place on it (playbackmanager.js 2353): each
    // press still goes by its own number. So it does for its Play, each press with a copy of the item (WAYS). Stop
    // while the server is asked for both, or once the first loads.
    const same = async (fixes, under, press) => {
        const t = await firstStop(fixes, { slow: true, film: true, registered: true });
        await t.pick(t.item, press); await t.pick(t.item, press);
        if (under) { await t.fetched(); await followed(); }
        await t.pm.stop(); await followed();
        while (t.pm.held('playbackInfo')) { await t.fetched(); }
        await t.arriveAll();
        return t;
    };
    const runs = await Promise.all(WAYS.flatMap(press => ['f=next-stop', 'f=next-stop,skipped-load'].flatMap(f => [false, true].map(under => same(f, under, press)))));
    check('next-stop: a film\'s one item picked twice before the server answers, then Stop: neither press plays, counted once, with skipped-load and without, from its start and from a place',
        runs.every(allStopped), runs.map(t => t.detail()).join(' | '));
    const offs = await Promise.all(WAYS.map(press => same('f=skipped-load', false, press)));
    check('next-stop: ...off: the film plays after the Stop (Jellyfin\'s bug)', offs.every(off => off.plays() && !!off.startedItems()), offs.map(t => t.detail()).join(' | '));
});
// A first Stop with Jellyfin Desktop's players (mpv's), whose queue playbackManager runs as it does jellyfin-web's.
const desktop = (fixes, opts) => firstStop(fixes, Object.assign({ slow: true, registered: true, players: p => [p.another('mpvaudioplayer'), p.another('mpvvideoplayer', 'video')] }, opts));
test('next-stop', async check => {
    // Jellyfin Desktop's players (mpv's), whose queue playbackManager runs as it does jellyfin-web's. A first song
    // under way in the audio one at the Stop: its answer withheld, the player torn down. A film's intro under way in
    // the video one is left to Jellyfin (it can't be kept from asking for the video page): the Stop is lost, and the
    // film, of the same play, follows its intro.
    const [song, off, film] = await Promise.all([desktop('f=next-stop'), desktop('f='), desktop('f=next-stop', { film: true, pm: { intros: () => [filmItem('film0')] } })]);
    for (const t of [song, off, film]) { await t.pick(); await t.fetched(); await until(() => t.loading().length > 0, 30000); await t.pm.stop(); await followed(); await t.arriveAll(); }
    check('next-stop: a Stop while a first song loads in Jellyfin Desktop\'s audio player: not reported playing, torn down, counted once', allStopped(song), song.detail());
    check('next-stop: ...off: the song plays', off.plays() && off.startedItems() === 'song1', off.detail());
    const intro = film.startedItems() === 'film0' && film.plays();
    const asked = film.pm.held('playbackInfo');
    film.media.finish(film.element()); await until(() => film.pm.held('playbackInfo') > asked, 5000).catch(() => {});
    if (film.pm.held('playbackInfo')) { await film.fetched(); await film.arriveAll(); }
    check('next-stop: a Stop while a film\'s intro loads in Jellyfin Desktop\'s video player is left to Jellyfin: the intro plays, and the film after it; nothing counted or judged',
        intro && film.startedItems() === 'film0,film1' && film.leftAlone() && !film.w.__webClientFixes.failed.length, `intro ${intro} ${film.detail()}`);
});
test('next-stop', async check => {
    // A book opened in Jellyfin's book player (handed the play's options, playbackmanager.js v12.4 2290-2298), Stop
    // while it opens: left to Jellyfin, as any play under way outside jellyfin-web's audio and video players but a
    // song's. Its play answers, and nothing is counted or judged.
    let open = null;
    const reader = { name: 'Book Player', type: 'mediaplayer', id: 'bookplayer', isLocalPlayer: true, canPlayMediaType: mediaType => mediaType === 'Book', stop: () => Promise.resolve(), destroy() {} };
    const t = await firstStop('f=next-stop', { registered: true, players: p => { reader.play = () => new t.w.Promise(resolve => { open = resolve; }); return [p.audio, p.video, reader]; } });
    let answered = false;
    t.pm.play({ items: [Object.assign(songItem('book1'), { MediaType: 'Book', Type: 'Book' })] }).then(() => { answered = true; }, () => { answered = true; });
    await until(() => !!open, 30000);
    await t.pm.stop(); await followed();
    open(); await followed();
    check('next-stop: a Stop while a book opens in Jellyfin\'s book player is left to Jellyfin: its play answers, nothing counted or judged', answered && !appliedCount(t.w, 'next-stop') && !checksOf(t) && !t.w.__webClientFixes.failed.length, `answered ${answered} ${t.detail()}`);
});
test('next-stop', async check => {
    // The page's one item pressed twice with an intro before it: each press's intro has its number from the film's
    // options (playbackmanager.js v12.4 2353, 2366), on that press's own copy of the film. Stop before the players
    // are asked about either: both were asked for before it, and neither's intro plays.
    const t = await introTwice('f=next-stop');
    await t.pm.stop();
    await letOn(t); await t.arriveAll();
    check('next-stop: a film with an intro, its one item pressed twice, Stop before the players are asked: neither press plays, counted once', allStopped(t), t.detail());
});
test('next-stop', async check => {
    // The same, the Stop between the two presses' asks: the first press's intro, asked about before the Stop, has
    // its stream withheld by its number; the second press is refused where the players are asked.
    const between = async fixes => {
        const t = await introTwice(fixes);
        t.pm.release('precheck'); await followed();
        await t.pm.stop(); await followed();
        await letOn(t); await t.arriveAll();
        return t;
    };
    const runs = await Promise.all([between('f=next-stop'), between('f=next-stop,skipped-load')]);
    check('next-stop: a film with an intro pressed twice, Stop once the players were asked about the first press alone: neither press plays, counted once, with skipped-load and without',
        runs.every(allStopped), runs.map(t => t.detail()).join(' | '));
});
test('next-stop', async check => {
    // The same film, Play, Stop, Play, both presses' intros asked about after the Stop: each press has a copy of the
    // page's item, so its intro reads its own number (shared: a number for each play, step 1). The first press, asked
    // for before the Stop, goes no further; the second plays its intro, alone.
    const stopThenPlay = async fixes => {
        const t = await introFilm(fixes);
        await heldBeforeAsked(t);
        await t.pm.stop(); await followed();
        t.pm.play({ items: [t.item] }).catch(() => {});
        await until(() => t.pm.held('precheck') > 1, 30000);
        await letOn(t); await t.arriveAll();
        return t;
    };
    const runs = await Promise.all([stopThenPlay('f=next-stop'), stopThenPlay('f=next-stop,skipped-load')]);
    check('next-stop: a film with an intro, Play, Stop, Play, the players asked about both after the Stop: the second press\'s intro plays alone, with skipped-load and without',
        runs.every(t => t.startedItems() === 'film0' && t.plays() && t.w.document.querySelectorAll('video').length === 1 && appliedCount(t.w, 'next-stop') === 1 && !t.w.__webClientFixes.failed.length),
        runs.map(t => `videos ${t.w.document.querySelectorAll('video').length} ${t.detail()}`).join(' | '));
});
test('next-stop', async check => {
    // Play All in a filtered view (filtered-play asks what is in the albums shown before playbackManager has the
    // play), Stop while it asks: the play, numbered from its press, goes no further once the answers come.
    const album = Id => ({ Id, Type: 'MusicAlbum', IsFolder: true, ServerId: 'srv1' });
    const filtered = async fixes => {
        const answers = [];
        const t = await firstStop(fixes, { registered: true, made: pm => {
            pm.translateItemsForPlayback = ([item]) => new Promise(resolve => answers.push(() => resolve([songItem(item.Id + '-1'), songItem(item.Id + '-2')])));
            pm.getItemsForPlayback = () => Promise.resolve({ Items: [] });
        } });
        t.pm.play({ items: [album('a1'), album('a2')], queryOptions: { ParentId: 'lib', SortBy: ['SortName'], SortOrder: ['Ascending'] } }).catch(() => {});
        await until(() => answers.length > 1, 30000);
        await t.pm.stop(); await followed();
        answers.forEach(a => a()); await followed();
        t.pm.unhold('playbackInfo'); while (t.pm.held('playbackInfo')) { await t.fetched(); }
        await t.arriveAll();
        return t;
    };
    const runs = await Promise.all([filtered('f=next-stop,filtered-play'), filtered('f=next-stop,skipped-load,filtered-play')]);
    check('next-stop: a Stop while filtered-play asks what to queue for Play All: nothing plays once it knows, counted once, with skipped-load and without',
        runs.every(t => !t.startedItems() && !t.plays() && !t.spinner.shown && appliedCount(t.w, 'next-stop') === 1 && !t.w.__webClientFixes.failed.length), runs.map(t => t.detail()).join(' | '));
    // The same for films, with the library they are of asked for what is on its other pages.
    const answers = [], page = await firstStop('f=next-stop,filtered-play', { registered: true, made: pm => { pm.translateItemsForPlayback = items => Promise.resolve(items); pm.getItemsForPlayback = () => Promise.resolve({ Items: [] }); } });
    page.w.ApiClient.getItems = () => new Promise(resolve => answers.push(resolve));
    const films = ['a', 'b', 'c'].map(filmItem), { items } = await cachedView(page.w, viewKey('lib', 'movies', viewDefaults()), films, 2);
    page.pm.play({ items, queryOptions: { ParentId: 'lib', SortBy: ['SortName'], SortOrder: ['Ascending'] } }).catch(() => {});
    await until(() => answers.length, 30000);
    await page.pm.stop(); await followed();
    answers[0]({ Items: films }); await followed();
    page.pm.unhold('playbackInfo'); while (page.pm.held('playbackInfo')) { await page.fetched(); }
    await page.arriveAll();
    check('next-stop: ...nor films, where it asks the library for the other pages\' too',
        !page.startedItems() && !page.plays() && !page.spinner.shown && appliedCount(page.w, 'next-stop') === 1 && appliedCount(page.w, 'filtered-play') === 1 && !page.w.__webClientFixes.failed.length, page.detail());
    // Something picked after such a Stop plays: the number kept for the filtered play is below its own.
    const after = await firstStop('f=next-stop,skipped-load,filtered-play', { registered: true, made: pm => { pm.translateItemsForPlayback = () => new Promise(() => {}); } });
    after.pm.play({ items: [album('a1')], queryOptions: { ParentId: 'lib', SortBy: ['SortName'], SortOrder: ['Ascending'] } }).catch(() => {});
    await followed(); await after.pm.stop(); await followed();
    after.pm.unhold('playbackInfo'); after.pm.play({ items: [after.item] }).catch(() => {});
    await until(() => after.startedItems() === 'song1', 30000); await followed();
    check('next-stop: ...a song picked after that Stop plays', after.startedItems() === 'song1' && after.plays() && !appliedCount(after.w, 'next-stop'), after.detail());
});
test('next-stop', async check => {
    // A book bound for another plugin's player, Stop before the players are asked about it: left to that plugin, as
    // it is once the server is asked for its stream. Jellyfin asks every player that plays the media type (3057),
    // Jellyfin's audio player among them, whose answer here isn't a refusal while another plugin's player is listed.
    const others = async early => {
        let book = null;
        const t = await firstStop('f=next-stop', { registered: true, players: p => {
            book = Object.assign(p.another('dogearplayer'), { name: 'DogEar', priority: -2, canPlayItem: item => /^book/.test(item.Id) }); book.plays = 0;
            const play = book.play; book.play = function () { book.plays++; return play.apply(this, arguments); };
            return [book, p.audio, p.video];
        } });
        if (early) { t.pm.hold('precheck'); }
        t.pm.play({ items: [songItem('book1')] }).catch(() => {});
        await until(() => t.pm.held(early ? 'precheck' : 'playbackInfo') > 0, 30000);
        await t.pm.stop(); await followed();
        if (early) { t.pm.unhold('precheck'); t.pm.release('precheck'); await followed(); }
        while (t.pm.held('playbackInfo')) { await t.fetched(); }
        await followed();
        return { t, book };
    };
    const runs = await Promise.all([others(true), others(false)]);
    check('next-stop: a book for another plugin\'s player, Stop before the players are asked or after: handed to that player, nothing counted or judged',
        runs.every(r => r.book.plays === 1 && !appliedCount(r.t.w, 'next-stop') && !checksOf(r.t) && !r.t.w.__webClientFixes.failed.length), runs.map(r => `plays ${r.book.plays} ${r.t.detail()}`).join(' | '));
    // A song picked with another plugin's player listed, Stop before the players are asked: not refused there, and
    // not started as Jellyfin's audio player is handed it.
    const song = await firstStop('f=next-stop', BESIDE_BOOKS);
    await heldBeforeAsked(song);
    await song.pm.stop(); song.pm.unhold('precheck'); song.pm.release('precheck'); await followed();
    const asked = song.pm.held('playbackInfo');
    while (song.pm.held('playbackInfo')) { await song.fetched(); }
    await song.arriveAll();
    check('next-stop: ...a song for Jellyfin\'s player then: the server asked for its stream, the song not started, counted once', asked === 1 && allStopped(song), `asked ${asked} ${song.detail()}`);
});
test('next-stop', async check => {
    // Another plugin's player listed. A song picked (held before the players are asked), Stop, another song picked,
    // which plays; then the first is asked about: with a player current, it is refused there, the last point before
    // Jellyfin stops that player for it (playbackmanager.js v12.4 2638-2646), and the second song plays on.
    const t = await firstStop('f=next-stop', BESIDE_BOOKS);
    await heldBeforeAsked(t);
    await t.pm.stop(); t.pm.unhold('precheck'); await followed();
    await t.pick(songItem('song2')); await t.fetched(); await t.arrive();
    await until(() => t.startedItems() === 'song2', 30000); await followed();
    t.pm.release('precheck'); await followed();
    const asked = t.pm.held('playbackInfo');
    while (t.pm.held('playbackInfo')) { await t.fetched(); }
    await t.arriveAll();
    check('next-stop: another plugin\'s player listed, a song stopped before its start asked about while a later pick plays: refused there, that pick plays on, counted once',
        asked === 0 && t.plays() && t.startedItems() === 'song2' && appliedCount(t.w, 'next-stop') === 1 && !t.w.__webClientFixes.failed.length, `asked ${asked} ${t.detail()}`);
    // The same for a book bound for that plugin's player: Jellyfin would stop the song for it after that Stop.
    let book = null;
    const b = await firstStop('f=next-stop', { registered: true, players: p => {
        book = Object.assign(p.another('dogearplayer'), { canPlayItem: item => /^book/.test(item.Id) }); book.plays = 0;
        const play = book.play; book.play = function () { book.plays++; return play.apply(this, arguments); };
        return [book, p.audio, p.video];
    } });
    await heldBeforeAsked(b, [songItem('book1')]);
    await b.pm.stop(); b.pm.unhold('precheck'); await followed();
    await b.pick(songItem('song2')); await b.fetched(); await b.arrive();
    await until(() => b.startedItems() === 'song2', 30000); await followed();
    b.pm.release('precheck'); await followed();
    const fetching = b.pm.held('playbackInfo');
    while (b.pm.held('playbackInfo')) { await b.fetched(); }
    await b.arriveAll();
    check('next-stop: ...a book for that plugin\'s player: refused there too, never handed to that player, the pick plays on',
        fetching === 0 && book.plays === 0 && b.plays() && b.startedItems() === 'song2' && appliedCount(b.w, 'next-stop') === 1 && !b.w.__webClientFixes.failed.length, `asked ${fetching} plays ${book.plays} ${b.detail()}`);
});
test('next-stop', async check => {
    // A play refused where the players are asked keeps its number on its options, which are its first item's by then
    // (playbackmanager.js v12.4 2353): another press of that item object may still have it to read.
    // app: the Android app's player. A film picked (the server asked for it), picked again (held before the players
    // are asked), Stop; the second press is refused where they are asked; the first press's list, which reads its
    // number from the item's options, isn't handed over (WAYS).
    const apps = await Promise.all(WAYS.map(async press => {
        const app = await firstStop('f=next-stop', { film: true, app: true, registered: true });
        await app.pick(app.item, press);
        await heldBeforeAsked(app, undefined, press);
        await app.pm.stop(); app.pm.unhold('precheck'); app.pm.release('precheck'); await followed();
        app.waiting = app.pm.held('playbackInfo');
        while (app.pm.held('playbackInfo')) { await app.fetched(); }
        await followed();
        return app;
    }));
    check('next-stop: the app\'s player, a film picked twice, Stop, the second press refused where the players are asked: the first press\'s list isn\'t handed over; from its start and from a place', apps.every(app => app.waiting === 1 && !app.exo.played.length), apps.map(app => `waiting ${app.waiting} handed ${app.exo.played.length} ${app.detail()}`).join(' | '));
    // intro: a film's Play (an intro before it, held before the players are asked) and its Resume (no intro), Stop;
    // the Resume is asked about first and refused, then the Play's intro, which reads its number from its own copy
    // of the film: refused too.
    const intro = await introFilm('f=next-stop');
    await heldBeforeAsked(intro);
    intro.pm.unhold('precheck');
    intro.pm.play(Object.assign({ items: [intro.item] }, PLACE)).catch(() => {});
    await intro.pm.stop(); await followed(); await followed();
    const resumed = intro.pm.held('playbackInfo');
    intro.pm.release('precheck'); await followed();
    const asked = intro.pm.held('playbackInfo');
    while (intro.pm.held('playbackInfo')) { await intro.fetched(); }
    await intro.arriveAll();
    check('next-stop: a film\'s Play with an intro, then its Resume, Stop, the Resume asked about first: neither plays', resumed === 0 && asked === 0 && !intro.startedItems(), `resume asked ${resumed} intro asked ${asked} ${intro.detail()}`);
    // older: the same two presses for the app's player with skipped-load alone, then a song picked: the second press,
    // refused as the older pick, leaves the first press's list its number, and only the song plays.
    const olders = await Promise.all(WAYS.map(async press => {
        const older = await firstStop('f=skipped-load', { film: true, app: true, registered: true });
        await older.pick(older.item, press);
        await heldBeforeAsked(older, undefined, press);
        older.pm.unhold('precheck');
        await older.pick(songItem('song2'));
        older.pm.release('precheck'); await followed();
        while (older.pm.held('playbackInfo')) { await older.fetched(); }
        await older.arriveAll();
        return older;
    }));
    check('next-stop: ...skipped-load alone, a film picked twice for the app\'s player, then a song: the film\'s list isn\'t handed over, the song plays; from its start and from a place', olders.every(older => !older.exo.played.length && older.startedItems() === 'song2'), olders.map(older => `handed ${older.exo.played.length} skipped ${appliedCount(older.w, 'skipped-load')} ${older.detail()}`).join(' | '));
    // Two songs played, stopped before the players are asked; then a play of the same two item objects, the other
    // first: the first play's song, at its turn, has that play's number on its stream (3222, 2761), but was asked for
    // after it.
    const t = await firstStop('f=next-stop', { registered: true }), a = t.item, b = songItem('song2');
    await heldBeforeAsked(t, [a, b]);
    await t.pm.stop(); t.pm.unhold('precheck'); t.pm.release('precheck'); await followed();
    const refused = t.pm.held('playbackInfo') === 0;
    t.pm.play({ items: [b, a] }).catch(() => {});
    await until(() => t.pm.held('playbackInfo') > 0, 30000);
    await t.fetched(); await t.arrive(); await until(() => t.startedItems() === 'song2', 30000); await followed();
    t.pm.unhold('playbackInfo'); t.media.defaultDuration = 180;
    t.media.finish(t.element());
    await until(() => t.startedItems() === 'song2,song1');
    check('next-stop: a play refused where the players are asked, its item queued again by a later play of the same item objects: it plays at its turn', refused && t.startedItems() === 'song2,song1' && !t.w.__webClientFixes.failed.length, `refused ${refused} ${t.detail()}`);
});
test('next-stop', async check => {
    // Stop in a picked song's gap, then Stop again with nothing playing: the song's play, refused by its number, was
    // the held gap's one play too. A film whose intro is that song, picked after, plays.
    const t = await firstStop('f=next-stop', { registered: true, pm: { intros: () => [songItem('song2')] } });
    t.pm.unhold('playbackInfo');
    t.pm.play({ items: [songItem('song1')] }).catch(() => {});
    await until(() => t.startedItems() === 'song1', 30000);
    t.pm.hold('playbackInfo');
    await t.pick(songItem('song2'));
    await t.pm.stop(); await followed();
    const stopped = !t.pm.getCurrentPlayer();
    await t.pm.stop(); await followed();
    await t.fetched();
    const held = t.startedItems() === 'song1' && !t.plays();
    t.pm.unhold('playbackInfo');
    t.pm.play({ items: [filmItem('film9')] }).catch(() => {});
    await until(() => /song2/.test(t.startedItems()), 5000).catch(() => {});
    check('next-stop: a song stopped in its gap and again with nothing playing: not started; as another pick\'s intro after that, it plays', stopped && held && t.startedItems() === 'song1,song2' && !t.w.__webClientFixes.failed.length, `stopped ${stopped} held ${held} ${t.detail()}`);
});
test('next-stop', async check => {
    // The same with a converted song, which hls.js plays: ended with the song, first or after a film. Left on the
    // player, it takes the emptied element for an error and plays the song on, with no player for a Stop to reach
    // (seen live on 12.4: still sounding 20 s after the Stop).
    const [first, after] = await Promise.all([firstStop('f=next-stop', { slow: true, converted: true }), firstStop('f=next-stop', { slow: true, converted: true })]);
    await afterSong(after, filmItem('film0'));
    for (const t of [first, after]) {
        const n = t.Hls.instances.length;
        await t.pick(); await t.fetched();
        await until(() => t.Hls.instances.length > n && t.loading().length > 0, 30000);
        t.own = t.Hls.instances[n];
        const el = t.loading().pop();
        await t.pm.stop(); t.media.metadata(el, 180); await followed();
        t.left = () => `hls.js destroyed ${t.own.destroyed} on the player ${!!t.audio._hlsPlayer} asked ${t.own.calls} ${t.detail()}`;
    }
    const ended = t => t.own.destroyed && !t.audio._hlsPlayer && !t.element() && !t.pm.getCurrentPlayer() && appliedCount(t.w, 'next-stop') === 1 && !t.w.__webClientFixes.failed.length;
    check('next-stop: a Stop while a first converted song loads: its hls.js ended with it, counted once', ended(first) && !first.startedItems(), first.left());
    check('next-stop: ...a converted song picked over a film: the same', ended(after) && after.startedItems() === 'film0', after.left());
});
test('next-stop', async check => {
    // Next, Previous or a queue entry while a first song is fetched, before the Stop or after it: with no queue yet
    // (set as the song starts, playbackmanager.js v12.4 2369-2374) Jellyfin does nothing with it, and the Stop holds.
    const presses = [pm => pm.nextTrack(), pm => pm.previousTrack(), pm => pm.setCurrentPlaylistItem('none')];
    const runs = await Promise.all(presses.flatMap(press => [true, false].map(async before => {
        const t = await firstStop('f=next-stop');
        await t.pick();
        if (before) { press(t.pm); }
        await t.pm.stop();
        if (!before) { press(t.pm); }
        await t.fetched();
        return t;
    })));
    check('next-stop: Next, Previous or a queue entry pressed while a first song is fetched, before or after the Stop: not started, counted once',
        runs.every(t => !t.startedItems() && !t.plays() && appliedCount(t.w, 'next-stop') === 1 && !t.w.__webClientFixes.failed.length), runs.map(t => t.detail()).join(' | '));
});
test('next-stop', async check => {
    // A Stop while a song's file loads holds that load alone: an album played next that starts with the same song is
    // the user's, and plays (its first song known only once the server has answered). For a first song, and for one
    // picked over a film. And with a second Stop, before the album's song reaches its player, the load the first
    // Stop held is still torn down as it arrives.
    const album = async (t, song = 'song1') => {
        const n = t.pm.held('playbackInfo'), item = Object.assign(songItem('album1'), { IsFolder: true });
        t.pm.play({ items: [item] }).catch(() => {});
        Object.assign(item, { Id: song, IsFolder: false }); // the server's answer: the album's first song
        await followed(() => { while (t.pm.held('precheck')) { t.pm.release('precheck'); } }); // nextStops holds the pre-play checks
        await until(() => t.pm.held('playbackInfo') > n, 30000);
    };
    const [first, after, twice] = await Promise.all([1, 2, 3].map(() => firstStop('f=next-stop', { slow: true })));
    await afterSong(after, filmItem('film0'));
    for (const t of [first, after, twice]) {
        await t.pick(); await t.fetched();
        await until(() => t.loading().length > 0, 30000);
        const el = t.loading().pop();
        await t.pm.stop();
        await album(t);
        if (t === twice) { await t.pm.stop(); }
        await t.fetched();
        t.media.metadata(el, 180); await followed();
    }
    const plays = (t, items) => t.startedItems() === items && t.plays() && !!t.pm.getCurrentPlayer() && !t.w.__webClientFixes.failed.length;
    // Next while the next song's play waits for its HEAD request asks for that song again (the queue is still at the
    // one before): a Stop then holds that second play, as it does the first, whether it comes before or after
    // onPlaybackChanging's playbackstop for it (past the pre-play checks). And with a film picked after the Stop, the
    // film alone plays.
    const agains = await Promise.all([{}, { precheck: true }].map(o => nextStops('f=next-stop', 'audio', o))), other = await nextStops('f=next-stop', 'audio');
    await other.ends(); await other.user(); await other.fetch(); // its play under way
    await other.nextTrack(); await other.stop(); await other.pick(filmItem('film9')); await other.fetch(); await other.fetch(); await other.probe();
    if (other.next.plays > 1) { await other.probe(); }
    while (other.loading().length) { await other.load(); }
    check('next-stop: ...a film picked after that Stop: the film alone plays', other.startedItems() === 'song1,film9' && other.next.plays === 1, nextStopDetail(other));
    for (const t of agains) {
        const checked = async () => { if (t.pm.held('precheck')) { await t.precheck(); } };
        await t.ends(); await t.user(); await checked(); await t.fetch(); // its play under way
        t.once = t.next.plays === 1;
        await t.nextTrack(); await t.stop(); await checked(); await t.fetch(); await t.probe();
        if (t.next.plays > 1) { await t.probe(); }
        if (t.loading().length) { await t.load(); }
    }
    check('next-stop: Next while the next song\'s play is under way, then Stop: that song\'s second play held too', agains.every(t => t.once && t.next.plays === 1 && t.stopped()), agains.map(nextStopDetail).join(' | '));
    // The same second play under another entry of the queue than the first's: the next song picked on its album's page
    // (no entry of the queue yet), then Next; and its second entry in the queue chosen as the first one's loads.
    const [page, dup] = await Promise.all([1, 2].map(() => nextStops('f=next-stop', 'audio')));
    dup.pm.queue({ items: [songItem('song2')] });
    await dup.ends(); await dup.user();
    await page.pick(songItem('song2')); await page.fade();
    for (const t of [page, dup]) {
        await t.fetch();
        t.once = t.next.plays === 1;
        await (t === page ? t.nextTrack() : t.step(() => t.pm.setCurrentPlaylistItem(t.pm.playlist[2].PlaylistItemId)));
        t.asked = t.pm.held('playbackInfo') === 1;
        await t.stop(); await t.fetch(); await t.probe();
        if (t.next.plays > 1) { await t.probe(); }
        while (t.loading().length) { await t.load(); }
    }
    check('next-stop: ...the song picked on its page, then Next, then Stop: the queue\'s own play of it held too', page.once && page.asked && page.next.plays === 1 && page.stopped(), `${page.once} ${page.asked} ${page.next.plays} ${nextStopDetail(page)}`);
    // The album's queue is its own: its first song chosen again there plays, the load the Stop held still unanswered.
    const again = await nextStops('f=next-stop', 'audio');
    await again.ends(); await again.user(); await again.fetch(); await again.stop();
    await album(again, 'song2'); await again.fetch(); await again.probe(true); await again.load();
    again.once = again.startedItems();
    await again.step(() => again.pm.setCurrentPlaylistItem(again.pm.playlist[0].PlaylistItemId));
    await again.fade(); await again.fetch(); await again.probe(true); await again.load();
    check('next-stop: an album played after a Stop in its first song\'s load, that song chosen again in the album\'s queue: it plays', again.once === 'song1,song2' && again.startedItems() === 'song1,song2,song2' && !again.w.__webClientFixes.failed.length, `${again.once} ${again.next.plays} ${nextStopDetail(again)}`);
    check('next-stop: ...its second entry in the queue chosen, then Stop: the same', dup.once && dup.asked && dup.next.plays === 1 && dup.stopped(), `${dup.once} ${dup.asked} ${dup.next.plays} ${nextStopDetail(dup)}`);
    check('next-stop: an album played after a Stop in its first song\'s load: it plays', plays(first, 'song1'), first.detail());
    check('next-stop: ...that song picked over a film: the same', plays(after, 'film0,song1'), after.detail());
    check('next-stop: ...a second Stop before the album\'s song reaches its player: nothing plays, the first load torn down', !twice.startedItems() && !twice.plays() && !twice.element(), twice.detail());
});
test('next-stop', async check => {
    // A Stop holds every load under way, the one that answers last too: a song's HEAD request answered after the
    // later play's (Next as it loaded asked for the song again), or after another song's, picked and stopped as well.
    // Left alone, it plays with no player for a Stop to reach (seen live on 12.4). After a song the user picked and
    // left to play, it is Jellyfin's: ending it would end that song.
    const [again, other, left] = await Promise.all([1, 2, 3].map(() => nextStops('f=next-stop', 'audio')));
    const sounding = t => t.elements().some(el => el.getAttribute('src') && !el.paused);
    for (const t of [again, other, left]) {
        await t.ends(); await t.user(); await t.fetch(); // its play under way
        if (t === again) { await t.nextTrack(); await t.fetch(); }
        await t.stop();
        if (t !== again) { await t.pick(songItem('song3')); await t.fetch(); }
        if (t === other) { await t.stop(); }
        t.both = t.next.plays === 2;
        await t.probe(true);
        if (t.loading().length) { await t.load(); }
        t.before = t.startedItems();
        await t.probe();
        t.late = sounding(t) || t.loading().length > 0;
        if (t.loading().length) { await t.load(); }
    }
    const detail = t => `both ${t.both} before ${t.before} late ${t.late} sounding ${sounding(t)} ${nextStopDetail(t)}`;
    const silent = t => t.both && t.late && !sounding(t) && !t.src(t.audio) && t.startedItems() === 'song1' && !t.pm.getCurrentPlayer() && !t.w.__webClientFixes.failed.length;
    check('next-stop: Next while a song loads, then Stop, its first load answering last: ended too, nothing sounds', silent(again), detail(again));
    check('next-stop: ...another song picked and stopped as it loads, the first song\'s load answering last: the same', silent(other), detail(other));
    check('next-stop: ...that other song left to play: it isn\'t ended', left.both && left.before === 'song1,song3' && !!left.src(left.audio) && !!left.pm.getCurrentPlayer(), detail(left));
});
test('next-stop', async check => {
    // Something picked after the Stop is the user's: it plays. And a first play that fails without a word (its
    // PlaybackInfo refused) ends its move: a Stop after it holds nothing.
    const [picked, failed] = await Promise.all([firstStop('f=next-stop'), firstStop('f=next-stop')]);
    await picked.pick(); await picked.pm.stop();
    await picked.pick(songItem('song2'));
    await picked.fetched(); await picked.fetched();
    check('next-stop: a song picked after a Stop in a first song\'s load plays', picked.startedItems().split(',').indexOf('song2') >= 0 && picked.plays(), picked.detail());
    await failed.pick(); failed.pm.release('playbackInfo', new Error('refused')); await followed();
    await failed.pm.stop();
    await failed.pick(songItem('song2')); await failed.fetched();
    check('next-stop: a first play that failed, then a Stop, then a song picked: it plays, nothing counted', failed.startedItems() === 'song2' && !appliedCount(failed.w, 'next-stop'), failed.detail());
});
// The theme's page left: jellyfin-web's own stop of the theme, naming no player, comes once another page is shown.
const show = (t, options = {}, params = {}) => viewEvent(t.w.document.body, 'viewshow', { params, options });
// jellyfin-web's own stop of its theme media, in that event's turn; settled, and that turn over.
const leave = async t => { show(t); await (t.stop ? t.stop() : t.pm.stop()); await wait(0); };
// A request of jellyfin-web's for an item, or its theme media (what): run its answer's coming.
const asks = (t, id, what = '') => {
    const asked = new t.w.XMLHttpRequest();
    asked.open('GET', `http://server/Items/${id}${what}?userId=user1`);
    return () => asked.dispatchEvent(new t.w.Event('loadend'));
};
// An item's page opened, for which jellyfin-web asks for its theme media: run the answer's coming, in whose turn it plays
// that media, or stops what another page's plays.
const opens = (t, id) => { show(t, {}, { serverId: 'server', id }); return asks(t, id, '/ThemeMedia'); };
test('next-stop', async check => {
    // jellyfin-web's theme media stops by itself, naming no player (themeMediaPlayer's stopIfPlaying), on a page with
    // no theme once a theme has played, in the turn of that page's viewshow (leave). Any other is the user's, a first
    // item's too.
    const t = await firstStop('f=&c=next-stop');
    await t.pick(songItem('theme1'), THEME_PLAY); await t.fetched();
    const themed = t.startedItems() === 'theme1';
    const first = await firstStop('f=&c=next-stop');
    await first.pick(songItem('theme1'), THEME_PLAY); await first.pm.stop(); await first.fetched();
    check('next-stop: a stop naming no player while a first theme is fetched: the theme is no first item to hold, left to play, nothing judged', first.startedItems() === 'theme1' && first.leftAlone(), first.detail());
    const named = await firstStop('f=next-stop');
    await named.pick(songItem('theme1'), THEME_PLAY); await named.fetched();
    await named.pm.stop(named.pm.getCurrentPlayer()); await named.faded(); // the user's, naming the player: jellyfin-web still makes its own
    await named.pick(); await leave(named); await named.fetched();
    check('next-stop: a stop naming no player while a first song loads, in the turn another page is shown in: jellyfin-web\'s own, the song left to play', named.startedItems() === 'theme1,song1' && named.leftAlone(), named.detail());
    await leave(t); await t.faded();
    await t.pick(); await t.pm.stop(); await t.fetched();
    check('next-stop: the theme stopped by jellyfin-web, a Stop while a first song loads is the user\'s: the song isn\'t started, counted once',
        themed && t.startedItems() === 'theme1' && nothingOn(t) && appliedCount(t.w, 'next-stop') === 1, t.detail());
    await t.pick(songItem('song2')); await t.fetched(); await t.pm.stop(); await t.faded();
    await t.pick(songItem('song3')); await t.pm.stop(); await t.fetched();
    check('next-stop: ...and after something else has started and stopped', t.startedItems() === 'theme1,song2' && nothingOn(t) && appliedCount(t.w, 'next-stop') === 2, t.detail());
});

test('next-stop', async check => {
    // A first Live TV channel: the server opened its stream before the player's play, and closes it only at a stop
    // report, which a play refused never makes: closed by the fix. And in a SyncPlay group, which waits for each
    // member's start: left to play.
    const [live, group] = await Promise.all([firstStop('f=&c=next-stop'), firstStop('f=&c=next-stop')]);
    await live.pick();
    live.goLive();
    await live.pm.stop(); await live.fetched();
    check('next-stop: a Stop while a first Live TV channel opens: not started, its stream closed once, counted once',
        !live.startedItems() && nothingOn(live) && live.ends() === 'encoding 1,close 1' && appliedCount(live.w, 'next-stop') === 1, live.ends() + ' ' + live.detail());
    group.pm.syncPlayEnabled = true;
    await group.pick(); await group.pm.stop(); await group.fetched();
    check('next-stop: a Stop while a SyncPlay group\'s first item loads: left to play (the group waits for each member\'s start), nothing counted or judged',
        group.startedItems() === 'song1' && group.leftAlone(), group.detail());
});
// The same harness with a song playing first (not a first item): afterSong(t, item) plays it (song0, or a film) and waits for its start.
const afterSong = async (t, item = songItem('song0')) => {
    t.pm.unhold('playbackInfo');
    t.pm.play({ items: [item] }).catch(() => {});
    await until(() => !!t.element(), 30000);
    await t.arrive();
    await until(() => t.startedItems() === item.Id, 30000);
    t.pm.hold('playbackInfo');
};
// film1 picked over a playing theme video, its file loading: its element in t.el. live: a channel.
const themeVideo = async t => {
    await t.pick(filmItem('themevideo'), THEME_PLAY); await t.fetched(); await t.arrive();
    await until(() => t.startedItems() === 'themevideo', 30000);
};
const filmOverTheme = async (t, live) => {
    await themeVideo(t);
    await filmLoads(t, live);
};
const filmLoads = async (t, live) => {
    await t.pick(filmItem('film1'));
    if (live) { t.goLive(t.video); }
    await t.fetched();
    await until(() => t.loading().length > 0, 30000);
    t.el = t.loading().pop();
};
// Whether that film was stopped as it loaded: nothing plays, nothing more started.
const stoppedFilm = t => t.startedItems() === 'themevideo' && !t.plays() && !t.pm.getCurrentPlayer() && appliedCount(t.w, 'next-stop') === 1;
test('next-stop', async check => {
    // Next within a theme's own items: jellyfin-web's stop holds the next theme, as a user's Stop. And a film
    // picked while a theme video plays, stopped by the bar as its file loads: withheld, as after another film.
    const [next, film] = await Promise.all([firstStop('f=next-stop', { slow: true }), firstStop('f=&c=next-stop', { slow: true })]);
    await next.pick(songItem('theme1'), Object.assign({ items: [songItem('theme1'), songItem('theme2')] }, THEME_PLAY)); await next.fetched(); await next.arrive();
    await until(() => next.startedItems() === 'theme1', 30000);
    const n = next.pm.held('playbackInfo');
    next.pm.nextTrack();
    await until(() => next.pm.held('playbackInfo') > n, 30000);
    await next.pm.stop(); await next.fetched();
    check('next-stop: a stop naming no player after Next within a theme\'s items: the next theme not started', next.startedItems() === 'theme1' && appliedCount(next.w, 'next-stop') >= 1, next.detail());
    await filmOverTheme(film);
    await film.pm.stop(film.pm.getCurrentPlayer());
    if (film.el) { film.media.metadata(film.el, 180); }
    await followed();
    check('next-stop: a film picked while a theme video plays, the bar\'s Stop while its file loads: the film not reported playing, counted once', !!film.el && stoppedFilm(film) && checksOf(film) === 'next-stop:bug' && !film.w.__webClientFixes.failed.length, film.detail());
});
test('next-stop', async check => {
    // Back on the theme's own page from the queue's, where the theme plays on: jellyfin-web makes no stop of it
    // (themeMediaPlayer.js v12.4 112), so one naming no player as an item loads is the user's (a remote's).
    const back = await firstStop('f=next-stop', { slow: true }), page = () => opens(back, 'album1');
    page()(); await back.pick(songItem('theme1'), THEME_PLAY); await back.fetched(); await back.arrive(); await until(() => back.startedItems() === 'theme1', 30000);
    show(back, { supportsThemeMedia: true }); page();
    await back.pick(); await back.pm.stop(); await back.fetched(); await wait(20);
    check('next-stop: the queue opened from a theme\'s page, and back, an item picked, a Stop naming no player: the user\'s, the item not started', back.startedItems() === 'theme1' && !back.plays() && appliedCount(back.w, 'next-stop') >= 1, back.detail());
    // A book of another plugin's player that tells nothing of its stop ends, and Stop comes before Jellyfin's own Next.
    const book = await nextStops(['next-stop'], 'book');
    await book.ends(); await book.stop(); await book.user(); await book.fetch(); await wait(3000);
    check('next-stop: a Stop as another plugin\'s book ends, before Jellyfin asks for the next song: the song isn\'t started', book.startedItems() === 'book1' && !book.src(book.audio) && !book.spinner.shown, nextStopDetail(book));
});
test('next-stop', async check => {
    // A Stop as a song ends, before Jellyfin asks for the next one, whose play so never comes; then an album picked by its
    // Id, which comes to that song by itself.
    const t = await firstStop('f=next-stop'), { pm } = t;
    await playFirst(t, ['song1', 'song2'].map(songItem));
    pm.hold('user'); t.media.finish(t.element()); await until(() => pm.held('user'), 30000); await followed();
    await pm.stop(); await t.faded(); pm.unhold('user'); pm.release('user'); await followed();
    pm.play({ items: [songItem('song0')] }).catch(() => {}); await until(() => t.startedItems() === 'song1,song0', 30000); await followed();
    pm.queue({ items: [songItem('song2')] }); await followed(); // out of the fix's sight, as an album's songs are
    t.media.finish(t.element()); await wait(3000);
    check('next-stop: a Stop as a song ends, then an album picked that goes on to the song that was next: it plays', t.startedItems() === 'song1,song0,song2' && t.plays() && !t.w.__webClientFixes.failed.length, t.detail());
});
// The calls of a player's stop from here on.
const countStops = player => {
    let n = 0;
    const stop = player.stop;
    player.stop = function () { n++; return stop.apply(this, arguments); };
    return () => n;
};
test('next-stop', async check => {
    // Something picked while a theme plays. bar: the now-playing bar's Stop, naming the player, is the user's. two:
    // a theme picked while one plays (the next page's theme): a stop naming no player is for both.
    const [bar, two] = await Promise.all([firstStop('f=next-stop'), firstStop('f=next-stop', { slow: true })]);
    for (const t of [bar, two]) {
        await t.pick(songItem('theme1'), THEME_PLAY); await t.fetched();
        if (t === two) { await t.arrive(); }
        await until(() => t.startedItems() === 'theme1', 30000);
    }
    await bar.pick();
    await bar.pm.stop(bar.pm.getCurrentPlayer());
    await bar.fetched(); await wait(20);
    check('next-stop: an item picked while a theme plays, a Stop naming the player (the bar\'s): the user\'s, the item not started', bar.startedItems() === 'theme1' && appliedCount(bar.w, 'next-stop') >= 1, bar.detail());
    await two.pick(songItem('theme2'), THEME_PLAY);
    await two.pm.stop(); await two.fetched(); await wait(20);
    check('next-stop: a theme picked while a theme plays, a stop naming no player: for both, the second not started', two.startedItems() === 'theme1' && appliedCount(two.w, 'next-stop') >= 1, two.detail());
});
test('next-stop', async check => {
    // jellyfin-web's own stop of its theme, naming no player, as the user leaves the theme's page before the item
    // picked there starts (themeMediaPlayer.js v12.4 54-60; seen live on 12.4: the film picked never played): not
    // held as the user's, whenever it comes. own: while the item is fetched. under: once it loads in the theme's
    // player. fade: while the theme fades out for a film (passed on, it would cut the fade short, and
    // onPlaybackChanging's stop would never end: answered with nothing done).
    const [own, under, twice, fade] = await Promise.all([firstStop('f=&c=next-stop')].concat([1, 2, 3].map(() => firstStop('f=&c=next-stop', { slow: true }))));
    for (const t of [own, under, twice, fade]) {
        await t.pick(songItem('theme1'), THEME_PLAY); await t.fetched();
        if (t !== own) { await t.arrive(); }
        await until(() => t.startedItems() === 'theme1', 30000);
    }
    await own.pick();
    await leave(own);
    await own.fetched(); await wait(20);
    check('next-stop: a stop naming no player after an item was picked while a theme played (jellyfin-web\'s own, on leaving the theme\'s page): the item plays, nothing counted or judged',
        own.startedItems() === 'theme1,song1' && own.leftAlone(), own.detail());
    // The same where a song asked for after the theme started before it.
    const behind = await firstStop('f=&c=next-stop');
    await heldBeforeAsked(behind, [songItem('theme1')], THEME_PLAY); behind.pm.unhold('precheck');
    await behind.pick(songItem('song2')); await behind.fetched(); await until(() => behind.startedItems() === 'song2', 30000);
    behind.pm.release('precheck'); await until(() => behind.pm.held('playbackInfo') > 0, 30000);
    await behind.fetched(); await until(() => behind.startedItems() === 'song2,theme1', 30000);
    await behind.pick(); await leave(behind); await behind.fetched(); await wait(20);
    check('next-stop: ...the theme started after a song asked for later: the item picked over it plays', behind.startedItems() === 'song2,theme1,song1' && behind.leftAlone(), behind.detail());
    await under.pick(); await under.fetched();
    await until(() => under.loading().length > 0, 5000);
    const el = under.loading().pop();
    await leave(under);
    if (el) { under.media.metadata(el, 180); }
    await until(() => under.startedItems() === 'theme1,song1', 3000);
    check('next-stop: ...while the item picked loads in the theme\'s player: the item plays, nothing counted or judged', !!el && under.startedItems() === 'theme1,song1' && under.leftAlone(), under.detail());
    await twice.pick(); await twice.fetched();
    await until(() => twice.loading().length > 0, 5000);
    await leave(twice); await twice.pm.stop();
    if (twice.loading().length) { twice.media.metadata(twice.loading().pop(), 180); }
    await wait(20);
    check('next-stop: ...a second one there: the user\'s, the song not started', twice.startedItems() === 'theme1' && !twice.plays() && appliedCount(twice.w, 'next-stop') === 1, twice.detail());
    const theme = fade.element();
    const stops = countStops(fade.audio);
    await fade.pick(filmItem('film1')); fade.pm.release('playbackInfo'); // a film: the audio player fades out only for another player's item
    await until(() => theme.volume < 1, 3000); // fading out, 0.7 s in all
    fade.fading = theme.volume < 1 && !theme.paused;
    await leave(fade);
    const reached = stops(); // onPlaybackChanging's alone
    await until(() => fade.loading().length > 0, 3000);
    if (fade.loading().length) { fade.media.metadata(fade.loading().pop(), 180); }
    await until(() => fade.startedItems() === 'theme1,film1', 3000);
    check('next-stop: ...while the theme fades out for a film picked: not passed on to the player, the film plays, nothing counted or judged', fade.fading && reached === 1 && fade.startedItems() === 'theme1,film1' && !appliedCount(fade.w, 'next-stop') && !checksOf(fade), `${reached} ${fade.detail()}`);
});
test('next-stop', async check => {
    // The same stop once the item picked loads in the video player, which played the theme video: passed on, it ends
    // that load, whose play answers all the same (seen live on 12.4 with no plugin: the film never played, was
    // reported playing at 0:00, and lost its saved place). A film and a channel (its stream opened on the server).
    // off, watched: without the fix. again, named: one more Stop while the film loads, naming no player or the player
    // (the user's: a remote's, the now-playing bar's): carried out as any.
    const [film, live, off, watched, again, named] = await Promise.all(['f=&c=next-stop', 'f=&c=next-stop', 'f=', 'f=&c=&w=next-stop', 'f=&c=next-stop', 'f=&c=next-stop'].map(f => firstStop(f, { slow: true })));
    for (const t of [film, live, off, watched, again, named]) {
        await filmOverTheme(t, t === live);
        await leave(t);
        if (t === again) { await t.pm.stop(); }
        if (t === named) { await t.pm.stop(t.video); }
        if (t.el) { t.media.metadata(t.el, 180); }
        await followed();
    }
    await Promise.all([film, live].map(t => until(() => t.startedItems() === 'themevideo,film1', 3000)));
    const alone = await firstStop('f=&c=next-stop', { slow: true }); // nothing picked over it: the stop is the theme's
    await alone.pick(filmItem('themevideo'), THEME_PLAY); await alone.fetched(); await alone.arrive();
    await until(() => alone.startedItems() === 'themevideo', 30000);
    const played = alone.plays();
    await leave(alone); await followed();
    check('next-stop: a stop naming no player with nothing picked over the theme video: the theme stopped, nothing counted or judged', played && !alone.plays() && !alone.pm.getCurrentPlayer() && !appliedCount(alone.w, 'next-stop') && !checksOf(alone), alone.detail());
    check('next-stop: a stop naming no player while a film loads over a theme video (jellyfin-web\'s own, on leaving the theme\'s page): the film plays, nothing counted or judged', !!film.el && film.startedItems() === 'themevideo,film1' && film.el.isConnected && film.leftAlone(), film.detail());
    check('next-stop: ...a channel: the same', !!live.el && live.startedItems() === 'themevideo,film1' && live.el.isConnected && live.leftAlone(), live.detail());
    await film.pm.stop(); await followed();
    check('next-stop: ...and the next Stop, once the film plays, stops it', !film.plays() && !film.pm.getCurrentPlayer() && !appliedCount(film.w, 'next-stop'), film.detail());
    for (const [t, what] of [[again, 'a second one'], [named, 'one naming the player (the bar\'s)']]) {
        check(`next-stop: ...${what} while the film still loads: the user's, the film stopped, counted once`, !!t.el && !t.el.isConnected && stoppedFilm(t), t.detail());
    }
    check('next-stop: ...off: the film reported started, its element out of the page (Jellyfin\'s bug)', !!off.el && off.startedItems() === 'themevideo,film1' && !off.el.isConnected && !off.plays(), off.detail());
    check('next-stop: ...only watching for the bug: that stop Jellyfin\'s, the film not reported playing after it, the bug reported', !!watched.el && stoppedFilm(watched) && checksOf(watched) === 'next-stop:bug', watched.detail());
});
test('next-stop', async check => {
    // A remote's Stop on another page, as a film loads over a theme video, is taken for jellyfin-web's own (answered, the film loads on);
    // then another film, or the same one, is picked: the first one's late start has jellyfin-web owe its theme no stop
    // any more (themeMediaPlayer.js v12.4 135-141), so a second Stop is the user's, while the server is asked for the
    // film or as its file loads.
    for (const [again, loads] of [['film2', false], ['film2', true], ['film1', true]]) {
        const t = await firstStop('f=next-stop', { slow: true });
        await filmOverTheme(t);
        await leave(t);
        const n = t.media.loads.length;
        await t.pick(filmItem(again));
        if (loads) { await t.fetched(); await until(() => t.media.loads.length > n, 30000); }
        const starts = t.starts();
        await t.pm.stop(); await followed(); if (!loads) { await t.fetched(); }
        const el = t.element(); if (el) { t.media.metadata(el, 180); await followed(); }
        check(`next-stop: a stop naming no player after each of two picks over a theme (${again}, ${loads ? 'its file loading' : 'fetched'}): the second is the user's`, t.starts() === starts && !t.plays() && !t.pm.getCurrentPlayer() && appliedCount(t.w, 'next-stop') === 1, t.detail());
    }
});
test('next-stop', async check => {
    // ...and outside the fade it is passed on to Jellyfin's stop, like any stop that isn't the user's, so that the
    // stop wrappers beneath (another plugin's) get it.
    const t = await nextStops('f=&c=next-stop', 'audio', { themed: true }); // song1, playing, is a theme
    const stops = countStops(t.audio);
    await t.pick(songItem('song3'));
    const before = stops(); // onPlaybackChanging's
    await leave(t); await t.fetch(); await t.probe(); await t.load();
    check('next-stop: a stop naming no player after a pick over a theme, the player holding nothing: passed on to Jellyfin\'s stop, the item picked plays, nothing counted or judged',
        before === 1 && stops() === 2 && t.startedItems() === 'song1,song3' && !appliedCount(t.w, 'next-stop') && !checks(t.posts).length, `${before} ${stops()} ${nextStopDetail(t)}`);
});
test('next-stop', async check => {
    // ...and when the theme reaches its own end between the pick and the pick's onPlaybackChanging (its playbackstop
    // names what is queued behind the theme, and comes first): the pick is still one made over a theme.
    const t = await nextStops('f=&c=next-stop', 'audio', { themed: true, precheck: true }); // song1, playing, is a theme; song2 behind it
    await t.pick(songItem('song3'));
    await t.ends(); await t.precheck();
    await leave(t); await t.fetch();
    try { await t.probe(true); await t.load(); } catch (e) { /* held: no file asked for */ }
    check('next-stop: a stop naming no player after a pick over a theme that ended meanwhile: the item picked plays, nothing counted or judged',
        /(^|,)song3$/.test(t.startedItems()) && !appliedCount(t.w, 'next-stop') && !checks(t.posts).length, nextStopDetail(t));
});
test('next-stop', async check => {
    // A pick over a theme that fails without a playback event (nothing to play: playbackmanager.js v12.4 2337-2341)
    // is over once its play has answered: a Stop naming no player between two theme songs later is held as before.
    const t = await firstStop('f=next-stop');
    t.pm.play(Object.assign({ items: [songItem('theme1'), songItem('theme2'), songItem('theme3')] }, THEME_PLAY)).catch(() => {});
    await until(() => t.pm.held('playbackInfo') > 0, 30000);
    await t.fetched();
    await until(() => t.startedItems() === 'theme1', 30000);
    t.pm.play({ items: [] }).catch(() => {}); await followed();
    t.media.finish(t.element()); await followed();
    await until(() => t.pm.held('playbackInfo') > 0, 30000);
    await t.fetched();
    await until(() => t.startedItems() === 'theme1,theme2', 30000);
    t.media.finish(t.element()); await followed();
    await t.pm.stop();
    await wait(50);
    while (t.pm.held('playbackInfo')) { await t.fetched(); }
    await wait(50);
    check('next-stop: a pick over a theme that failed without a word, then a Stop naming no player between two later theme songs: the next one not started', t.startedItems() === 'theme1,theme2' && appliedCount(t.w, 'next-stop') >= 1, t.detail());
});
test('next-stop', async check => {
    // failed: two picks over a theme, the second with nothing to play: it answers at once, with no playback event
    // (playbackmanager.js v12.4 2337-2341), while the first still loads, and jellyfin-web still owes its theme a
    // stop. started: a pick over a theme has started (jellyfin-web owes none from then on: themeMediaPlayer.js
    // v12.4 135-141), so a Stop naming no player while the next pick is fetched is the user's.
    const [failed, started] = await Promise.all([firstStop('f=&c=next-stop'), firstStop('f=next-stop')]);
    for (const t of [failed, started]) {
        await t.pick(songItem('theme1'), THEME_PLAY); await t.fetched();
        await until(() => t.startedItems() === 'theme1', 30000);
    }
    failed.pm.hold('precheck'); // the first pick held before onPlaybackChanging
    failed.pm.play({ items: [failed.item] }).catch(() => {});
    await until(() => failed.pm.held('precheck') > 0, 30000);
    failed.pm.play({ items: [] }).catch(() => {}); await followed();
    failed.pm.release('precheck');
    await until(() => failed.pm.held('playbackInfo') > 0, 30000);
    await leave(failed);
    await failed.fetched(); await wait(20);
    check('next-stop: a stop naming no player after a second pick over a theme failed without a word, the first still loading: the first plays, nothing counted or judged',
        failed.startedItems() === 'theme1,song1' && failed.leftAlone(), failed.detail());
    await started.pick(); await started.fetched();
    await until(() => started.startedItems() === 'theme1,song1', 30000);
    await started.pick(songItem('song2'));
    await started.pm.stop();
    await started.fetched(); await wait(20);
    check('next-stop: a pick over a theme has started, a Stop naming no player while the next pick is fetched: the user\'s, that pick not started',
        started.startedItems() === 'theme1,song1' && appliedCount(started.w, 'next-stop') >= 1, started.detail());
});
test('next-stop', async check => {
    // A theme ending into an item queued behind it (Add to queue, Play next): what is coming isn't a theme's, so a
    // stop naming no player in that gap may be jellyfin-web's own of its theme, and isn't held: passed on to
    // Jellyfin, the queued song plays, as without the fix.
    const t = await nextStops('f=&c=next-stop', 'audio', { themed: true }); // song1, playing, is a theme
    await t.ends(); await leave(t); await t.user(); await t.fetch(); await t.probe(); await t.load();
    check('next-stop: a stop naming no player as a theme ends into a queued song: not held, the song plays, nothing counted or judged', t.startedItems() === 'song1,song2' && !appliedCount(t.w, 'next-stop') && !checks(t.posts).length, nextStopDetail(t));
    const fetched = await nextStops('f=&c=next-stop', 'audio', { themed: true });
    await fetched.ends(); await fetched.user(); await leave(fetched); await fetched.fetch(); await fetched.probe(); await fetched.load();
    check('next-stop: ...a stop while the queued song is fetched: the same', fetched.startedItems() === 'song1,song2' && !appliedCount(fetched.w, 'next-stop') && !checks(fetched.posts).length, nextStopDetail(fetched));
});
test('next-stop', async check => {
    // A theme video asks for no video page (fullscreen false), so its play under way is withheld like a song's:
    // after a theme song (another player) and after a theme video.
    const [song, video] = await Promise.all([firstStop('f=next-stop', { slow: true }), firstStop('f=next-stop', { slow: true })]);
    for (const t of [song, video]) {
        const before = t === song ? songItem('theme1') : filmItem('themevideo1');
        await t.pick(before, THEME_PLAY); await t.fetched(); await t.arrive();
        await until(() => t.startedItems() === before.Id, 30000);
        await t.pick(filmItem('themevideo2'), THEME_PLAY); await t.fetched();
        await until(() => t.loading().length > 0, 30000);
        const el = t.loading().pop();
        await t.pm.stop();
        if (el) { t.media.metadata(el, 180); }
        await followed();
        t.el = el;
    }
    check('next-stop: a stop while a theme video loads after a theme song: withheld (not reported playing), counted once', !!song.el && song.startedItems() === 'theme1' && appliedCount(song.w, 'next-stop') === 1, song.detail());
    check('next-stop: ...after a theme video: withheld, counted once', !!video.el && video.startedItems() === 'themevideo1' && appliedCount(video.w, 'next-stop') === 1, video.detail());
});
test('next-stop', async check => {
    // A film after a film, in the same player (as an episode after another): its page is up already, so a Stop while
    // its file loads is still carried out, its play's answer withheld.
    const t = await firstStop('f=next-stop', { slow: true });
    await afterSong(t, filmItem('film0'));
    await t.pick(filmItem('film1')); await t.fetched();
    await until(() => t.loading().length > 0, 30000);
    const el = t.loading().pop();
    await t.pm.stop();
    t.media.metadata(el, 180); await followed();
    check('next-stop: a film picked while a film plays, Stop while its file loads: withheld (not reported playing), counted once', t.startedItems() === 'film0' && appliedCount(t.w, 'next-stop') === 1, t.detail());
});
// Picked twice: item (a film, or a song) picked, and picked again as the first pick's file loads, over over (an item
// that plays; none: nothing playing), then held as the server is asked for the second's stream. A film is resumed, or
// with opts.start played from its start (WAYS): bothWays runs a test of it each way. loads2(): that one
// answered, its file asked for. newStarts(): the starts reported since (the first press's load, ended by the second,
// is one). stoppedOnce(): stopped for good, none more since the Stop (atStop), counted once. ghost(): whether Jellyfin has an item playing with nothing loaded.
const pickedTwice = async (fixes, over, item = filmItem('film1'), opts = {}) => {
    const t = await firstStop(fixes, Object.assign({ slow: true }, opts)), press = item.MediaType === 'Video' && !opts.start ? PLACE : undefined;
    if (over) { await afterSong(t, over); }
    const before = t.starts();
    await t.pick(item, press); await t.fetched(); await until(() => t.loading().length > 0, 30000);
    t.first = t.loading().pop();
    await t.pick(item, press); await followed();
    t.loads2 = async () => { const n = t.media.loads.length; await t.fetched(); await until(() => t.media.loads.length > n && t.loading().length > 0, 30000); };
    t.newStarts = () => t.starts() - before;
    t.ghost = () => !!t.pm.getCurrentPlayer() && !t.element();
    t.quiet = () => !t.pm.getCurrentPlayer() && !t.element() && !t.w.__webClientFixes.failed.length;
    t.stoppedOnce = () => t.quiet() && t.newStarts() === t.atStop && appliedCount(t.w, 'next-stop') === 1;
    t.twice = () => `new starts ${t.newStarts()} ghost ${t.ghost()} element ${!!t.element()} ${t.detail()}`;
    return t;
};
// fn(check, picked), a test, once for each way of pickedTwice (picked).
const bothWays = fn => [false, true].forEach(start => test('next-stop', check => fn(
    (name, ok, detail) => check(`${name} (a film ${start ? 'played from its start' : 'resumed'})`, ok, detail),
    (fixes, over, item, opts) => pickedTwice(fixes, over, item, Object.assign({ start }, opts)))));
bothWays(async (check, picked) => {
    // Resume pressed twice, then Stop while the second press's file loads: the load the Stop ended answers as if it
    // had started (playWithPromise swallows its AbortError), and Jellyfin has the film playing with nothing loaded.
    const film0 = filmItem('film0'), song = songItem('song1');
    const runs = await Promise.all([picked('f=next-stop', film0), picked('f=', film0), picked('f=&c=next-stop', film0), picked('f=&c=&w=next-stop', film0),
        picked('f=next-stop', null), picked('f=', null), picked('f=next-stop', songItem('song0'), song), picked('f=&c=&w=next-stop', null)]);
    const [on, off, checked, watched, fresh, freshOff, songs, freshWatched] = runs;
    for (const t of runs) {
        await t.loads2(); t.atStop = t.newStarts();
        await t.pm.stop(t.pm.getCurrentPlayer()); await followed(); await wait(1500);
    }
    check('next-stop: a film picked twice over another, Stop while the second loads: stopped, nothing reported playing after it, counted once', on.stoppedOnce(), on.twice());
    check('next-stop: ...off: reported playing after the Stop, nothing loaded (Jellyfin\'s bug)', off.ghost() && off.newStarts() > off.atStop, off.twice());
    check('next-stop: ...checking: the bug, and repaired', checked.quiet() && checksOf(checked) === 'next-stop:bug', checked.twice());
    check('next-stop: ...watching: the bug reported, and repaired', watched.quiet() && checksOf(watched) === 'next-stop:bug' && modeOf(watched.w, 'next-stop') === 'fix', watched.twice());
    check('next-stop: ...with nothing playing before: stopped, nothing reported playing after it, counted once', fresh.stoppedOnce(), fresh.twice());
    check('next-stop: ...off: reported playing after the Stop', freshOff.ghost() && freshOff.newStarts() > freshOff.atStop, freshOff.twice());
    check('next-stop: ...watching: the bug reported, and repaired', freshWatched.quiet() && checksOf(freshWatched) === 'next-stop:bug' && modeOf(freshWatched.w, 'next-stop') === 'fix', freshWatched.twice());
    check('next-stop: ...a song picked twice over another: stopped, nothing reported playing after it, counted once', songs.stoppedOnce(), songs.twice());
});
bothWays(async (check, picked) => {
    // The Stop while the server is asked for the second press's stream: the late start of the first press's load,
    // ended by the second, doesn't end the second's gap (it did, and the Stop was lost: the film played after it). And
    // with no Stop: the film plays, and nothing is counted or judged.
    const film0 = filmItem('film0');
    const [asked, off, played, fresh] = await Promise.all([picked('f=next-stop', film0), picked('f=', film0), picked('f=&c=next-stop', film0), picked('f=&c=next-stop', null)]);
    for (const t of [asked, off]) {
        t.atStop = t.newStarts();
        await t.pm.stop(t.pm.getCurrentPlayer()); await followed(); await t.fetched(); await followed();
        const el = t.element(); if (el) { t.media.metadata(el, 180); await followed(); }
    }
    check('next-stop: a film picked twice, Stop while the server is asked for the second: not started, counted once', asked.stoppedOnce(), asked.twice());
    check('next-stop: ...off: it plays after the Stop (Jellyfin\'s bug)', off.plays(), off.twice());
    for (const t of [played, fresh]) { await t.loads2(); await t.arrive(); await until(() => t.plays(), 30000); }
    check('next-stop: a film picked twice, no Stop: it plays, nothing counted or judged', played.leftAlone() && !!played.pm.getCurrentPlayer(), played.twice());
    check('next-stop: ...with nothing playing before: it plays, nothing counted or judged', fresh.leftAlone() && !!fresh.pm.getCurrentPlayer(), fresh.twice());
});
bothWays(async (check, picked) => {
    // A SyncPlay group waits for each member's start: an ended load's answer is left to Jellyfin.
    const t = await picked('f=&c=next-stop', null, undefined, { made: pm => { pm.syncPlayEnabled = true; } });
    await t.loads2(); t.atStop = t.newStarts();
    await t.pm.stop(t.pm.getCurrentPlayer()); await followed();
    check('next-stop: a film picked twice in a SyncPlay group, Stop while the second loads: its answer left to Jellyfin', t.newStarts() > t.atStop && !appliedCount(t.w, 'next-stop') && !checksOf(t), t.twice());
});
bothWays(async (check, picked) => {
    // The Stop before the second press's <video> has its source (updateVideoUrl's request: a live conversion on iOS
    // and macOS): the player's destroy takes the element out of the page, and the play gives it its source after.
    let answer = null, wait2 = false;
    const t = await picked('f=next-stop', null, undefined, { updateVideoUrl: () => (wait2 ? new Promise(resolve => { answer = resolve; }) : Promise.resolve()) });
    wait2 = true;
    await t.fetched(); await until(() => !!answer, 30000);
    // the first press's load is still on: its start makes the player current
    t.media.metadata(t.first, 180); await followed();
    await t.pm.stop(t.pm.getCurrentPlayer()); await followed();
    answer(); await followed();
    const orphan = t.elements().filter(el => el.getAttribute('src'));
    orphan.forEach(el => t.media.metadata(el, 180)); await followed();
    check('next-stop: ...a Stop before the second\'s element has its source: nothing reported playing after it, no video playing out of the page', t.quiet() && !t.elements().some(el => el.getAttribute('src') && !el.paused), `${t.twice()} orphans ${orphan.length}`);
});
test('next-stop', async check => {
    // A load ended by another pick, nobody pressing Stop, is left to Jellyfin: its late start moves the queue on, and
    // gives onPlaybackChanging the stream it reads at the next pick (playbackmanager.js v12.4 3617). Next pressed four
    // times, each as the film before loads; and three films picked over one, the third while the server is asked for the
    // second. The same as with the fix off.
    const run = async fixes => {
        const t = await firstStop(fixes, { slow: true }), ids = ['e1', 'e2', 'e3', 'e4', 'e5', 'e6'];
        await t.pick(filmItem('e1'), { items: ids.map(filmItem) }); await t.fetched(); await t.arrive(); await until(() => t.startedItems() === 'e1', 30000);
        for (let i = 0; i < 4; i++) {
            const n = t.media.loads.length;
            t.pm.nextTrack(); await until(() => t.pm.held('playbackInfo') > 0, 30000);
            await t.fetched(); await until(() => t.media.loads.length > n, 30000);
        }
        t.nexts = t.played().join();
        const m = await firstStop(fixes, { slow: true });
        await afterSong(m, filmItem('film0'));
        await m.pick(filmItem('film1')); await m.fetched(); await until(() => m.loading().length > 0, 30000);
        await m.pick(filmItem('film2')); await followed();
        m.pm.play({ items: [filmItem('film3')] }).catch(() => {});
        await until(() => m.pm.held('playbackInfo') > 1, 3000); while (m.pm.held('playbackInfo')) { await m.fetched(); await followed(); }
        t.picks = m.played().join();
        return t;
    };
    const [on, off] = await Promise.all([run('f=next-stop'), run('f=')]);
    check('next-stop: Next pressed again and again as each film loads: the queue moves on as Jellyfin has it', on.nexts === off.nexts && /e3/.test(on.nexts), `${on.nexts} | ${off.nexts}`);
    check('next-stop: a third film picked while the server is asked for the second: it isn\'t lost', on.picks === off.picks && /film3/.test(on.picks), `${on.picks} | ${off.picks}`);
});
test('next-stop', async check => {
    // A song picked as another one loads, whose late start has the queue at it; Previous, which has nowhere to go
    // (Jellyfin does nothing), then Stop, while the server is asked for the song picked: it is still the one coming.
    const t = await firstStop('f=next-stop', { slow: true });
    await afterSong(t);
    await t.pick(songItem('song1')); await t.fetched(); await until(() => t.loading().length > 0, 30000);
    await t.pick(songItem('song2')); await followed();
    const late = t.startedItems() === 'song0,song1';
    t.pm.previousTrack(); await followed();
    await t.pm.stop(t.pm.getCurrentPlayer()); await followed(); if (t.pm.held('playbackInfo')) { await t.fetched(); }
    check('next-stop: Previous with nothing before, then Stop, as a song picked over a loading one is fetched: not started, counted once', late && t.startedItems() === 'song0,song1' && !t.plays() && !t.pm.getCurrentPlayer() && appliedCount(t.w, 'next-stop') === 1, `late ${late} ${t.detail()}`);
    check('next-stop: ...the song whose late start the server was told: reported stopped too, the server showing nothing', t.stoppedItems() === 'song0,song1,song1', t.stoppedItems());
});
test('next-stop', async check => {
    // A remote's Stop as a film loads over a theme, another page shown and the server not yet asked all about it; another
    // film picked, and jellyfin-web's own stop then comes with that answer: the first is the user's, this one isn't.
    const t = await firstStop('f=next-stop', { slow: true });
    await filmOverTheme(t); const answered = opens(t, 'page2'); await wait(0); await t.pm.stop(); await followed();
    const stopped = stoppedFilm(t);
    await heldBeforeAsked(t, [filmItem('film2')]);
    answered(); await t.pm.stop(); await followed();
    t.pm.unhold('precheck'); t.pm.release('precheck'); await until(() => t.pm.held('playbackInfo') > 0, 30000); await t.fetched();
    await until(() => t.loading().length > 0, 30000); const el = t.loading().pop(); if (el) { t.media.metadata(el, 180); await followed(); }
    check('next-stop: a Stop naming no player as a film loads over a theme, jellyfin-web\'s own still to come for the page shown since: the user\'s, the film not started; another film picked before that one comes plays', stopped && /film2$/.test(t.startedItems()) && t.plays() && appliedCount(t.w, 'next-stop') === 1, `${stopped} ${t.detail()}`);
});
test('next-stop', async check => {
    // A song picked twice over another, each held at the audio player's HEAD probe, then Stop; the probes answered last
    // first: the first pick's load, the last to answer, is torn down (the second's, begun since, was stopped too).
    const probes = [];
    let held = false;
    const t = await firstStop('f=next-stop', { head: () => (held ? new Promise(resolve => { probes.push(() => resolve('audio/mpeg')); }) : Promise.resolve('audio/mpeg')) });
    t.pm.unhold('playbackInfo');
    t.pm.play({ items: [songItem('song0')] }).catch(() => {}); await until(() => t.startedItems() === 'song0', 30000);
    held = true;
    for (let i = 1; i < 3; i++) { t.pm.play({ items: [songItem('song1')] }).catch(() => {}); await until(() => probes.length === i, 30000); }
    await t.pm.stop(t.pm.getCurrentPlayer()); await followed(); await wait(1500);
    for (const answer of probes.reverse()) { answer(); await followed(); }
    await wait(1000);
    check('next-stop: a song picked twice, Stop, the two loads answering in the other order: nothing plays with no player to stop it', probes.length === 2 && !t.plays() && !t.pm.getCurrentPlayer(), `probes ${probes.length} ${t.detail()}`);
});
test('next-stop', async check => {
    // ...picked once over another film, its Stop then: in the item's gap, the same.
    let answer = null, held = false;
    const t = await firstStop('f=next-stop', { slow: true, updateVideoUrl: () => (held ? new Promise(resolve => { answer = resolve; }) : Promise.resolve()) });
    await afterSong(t, filmItem('film0')); held = true;
    await t.pick(filmItem('film1')); await t.fetched(); await until(() => !!answer, 30000);
    await t.pm.stop(t.pm.getCurrentPlayer()); await followed();
    answer(); await followed();
    t.elements().filter(el => el.getAttribute('src')).forEach(el => t.media.metadata(el, 180)); await followed();
    check('next-stop: a film picked over another, Stop before its element has its source: not reported playing, no video playing out of the page',
        t.startedItems() === 'film0' && !t.elements().some(el => el.getAttribute('src') && !el.paused) && appliedCount(t.w, 'next-stop') === 1 && !t.w.__webClientFixes.failed.length, t.detail());
});
test('next-stop', async check => {
    // A film picked twice as its page's theme video loads (nothing plays, and no first item is held once a theme has
    // played): Stop while the server is asked for the second press's stream.
    const t = await firstStop('f=next-stop', { slow: true });
    await t.pick(filmItem('themevideo'), THEME_PLAY);
    for (let i = 0; i < 2; i++) { await t.fetched(); await until(() => t.loading().length > 0, 30000); await t.pick(filmItem('film1')); await followed(); }
    await t.pm.stop(t.pm.getCurrentPlayer()); await followed(); await t.fetched(); await followed();
    const el = t.element(); if (el) { t.media.metadata(el, 180); await followed(); }
    check('next-stop: a film picked twice as a theme video loads, Stop while the server is asked for the second: not playing, not reported playing after it', !t.plays() && !t.pm.getCurrentPlayer() && !t.w.__webClientFixes.failed.length, t.detail());
});
test('next-stop', async check => {
    // A Live TV channel stopped as it loads: a stop report naming its stream may leave that open on the server, which
    // had no start of it reported, so the fix closes it. One picked over a film: its answer is withheld. One picked twice over nothing: the first
    // press's late start made that stream the player's, so the Stop's report names that one; the second's answer is
    // withheld too, and its stream closed by the fix.
    const live = async (over, twice) => {
        const t = await firstStop('f=next-stop', { slow: true });
        if (over) { await afterSong(t, over); }
        await t.pick(filmItem('channel')); t.goLive(t.video); await t.fetched(); await until(() => t.loading().length > 0, 30000);
        if (twice) { const n = t.media.loads.length; await t.pick(filmItem('channel')); await t.fetched(); await until(() => t.media.loads.length > n, 30000); }
        t.atStop = t.starts();
        await t.pm.stop(t.pm.getCurrentPlayer()); await followed(); await wait(1500);
        return t;
    };
    const [once, twice] = await Promise.all([live(filmItem('film0')), live(null, true)]);
    check('next-stop: a channel picked over a film, Stop while it loads: reported stopped, its stream closed once, not playing after it', once.ends() === 'encoding 1,close 1' && once.stoppedItems() === 'film0,channel' && once.starts() === once.atStop && !once.pm.getCurrentPlayer(), once.detail());
    check('next-stop: ...picked twice over nothing: nothing plays after it, and the second\'s stream, which no stop report names, is closed', twice.starts() === twice.atStop && !twice.plays() && !twice.pm.getCurrentPlayer() && twice.ends() === 'report 1,encoding 2,close 2', twice.ends() + ' ' + twice.detail());
    // Its file loading, picked over nothing, a song or a film, its player's play never answered (hls.js's, once ended):
    // ended at the Stop, counted then, and no spinner left turning.
    const silent = async (fixes, over) => {
        const t = await firstStop(fixes, { slow: true, registered: true, players: unanswered('channel').players });
        if (over) { await afterSong(t, over); }
        await t.pick(filmItem('channel')); t.goLive(t.video); await t.fetched(); await until(() => t.loading().length > 0, 30000);
        await t.pm.stop(t.pm.getCurrentPlayer()); await followed(); await wait(1500);
        return t;
    };
    const [first, song, film, filmOff] = await Promise.all([silent('f=next-stop'), silent('f=next-stop', songItem('song0')), silent('f=next-stop', filmItem('film0')), silent('f=', filmItem('film0'))]);
    for (const [t, what, ends] of [[first, 'nothing', 'encoding 1,close 1'], [song, 'a song', 'encoding 1,close 1'], [film, 'a film', 'encoding 1,close 1']]) {
        check(`next-stop: a channel picked over ${what}, Stop while it loads, its play never answered: nothing plays, no spinner, its stream closed once`,
            nothingOn(t) && !t.spinner.shown && t.ends() === ends && !t.w.__webClientFixes.failed.length, `${t.ends()} ${t.detail()}`);
    }
    check('next-stop: ...counted at the Stop where Jellyfin sets it aside', appliedCount(first.w, 'next-stop') === 1 && appliedCount(song.w, 'next-stop') === 1, first.detail() + ' | ' + song.detail());
    // Over a film, then a song: the channel's stream is closed at Jellyfin's stop for the song. Its play answers
    // only after a Stop pressed as the song loads: withheld, and its stream not closed a second time.
    const { answer, players } = unanswered('channel'), late = await firstStop('f=next-stop', { slow: true, registered: true, players });
    await afterSong(late, filmItem('film0'));
    await late.pick(filmItem('channel')); late.goLive(late.video); await late.fetched(); await until(() => late.loading().length > 0, 30000);
    await late.pick(songItem('song1')); await late.fetched(); await followed();
    await late.pm.stop(late.pm.getCurrentPlayer()); await followed(); answer(); await followed(); await wait(1500);
    check('next-stop: a channel that a song is picked over, answering after a Stop: its stream closed once', late.ends() === 'encoding 1,close 1' && late.startedItems() === 'film0' && nothingOn(late), late.ends() + ' ' + late.detail());
    check('next-stop: ...off: over a film, the spinner turns on (the bug)', filmOff.spinner.shown, filmOff.detail());
});
test('next-stop', async check => {
    // Not a first item (a song plays): a film picked, Stop once its player's play is under way: ended there, before it
    // begins to play and asks for the video page, which would go Home (seen live on 12.4). A song the same way. The
    // first <video> held up (sheetHeld), the film's element comes after the Stop: torn down as it answers, having
    // asked for no page. Watching, the film is ended once the bug is seen. Off, it plays.
    const sheet = sheetHeld();
    const runs = await Promise.all([['f=next-stop'], ['f=next-stop'], ['f=&c=next-stop'], ['f=&c=&w=next-stop'], ['f='], ['f=next-stop', { players: sheet.players }]].map(([f, more]) => firstStop(f, Object.assign({ slow: true }, more))));
    const [film, song, asked, watched, off, late] = runs;
    for (const t of runs) {
        await afterSong(t);
        t.w.Events.on(t.video, 'playing', () => { t.page = t.page || t.video._currentPlayOptions.fullscreen; }); // htmlVideoPlayer/plugin.js v12.4 1126
        await t.pick(t === song ? songItem('song1') : filmItem('film1')); await t.fetched();
        await until(() => t.loading().length > 0, t === late ? 2000 : 30000); // the song before fades out first (0.7 s)
        const el = t.loading().pop();
        t.under = !!el;
        await t.pm.stop(); await followed();
        t.atStop = nothingOn(t) && !t.loading().length && !t.pm.playlist.length;
        if (t === late) { sheet.come(); await followed(); await t.arriveAll(); }
        if (el) { t.media.metadata(el, 180); }
        await followed();
    }
    const kept = t => t.atStop && t.startedItems() === 'song0' && nothingOn(t) && !t.page && !t.w.document.querySelector('video') && appliedCount(t.w, 'next-stop') === 1;
    check('next-stop: a film picked while a song plays, Stop while its file loads: ended at the Stop, never shown as playing nor asking for the video page, counted once',
        film.under && kept(film) && asked.under && kept(asked) && /next-stop:bug/.test(checksOf(asked)), film.detail() + ' | asked ' + asked.detail());
    check('next-stop: ...watching: the same, once the bug is seen', watched.under && kept(watched) && /next-stop:bug/.test(checksOf(watched)), watched.detail());
    check('next-stop: ...a song picked the same way', song.under && kept(song), song.detail());
    check('next-stop: ...the film\'s element made only after the Stop', !late.under && kept(late), late.detail());
    check('next-stop: ...off: the film plays (the bug)', off.startedItems() === 'song0,film1' && off.page, off.detail());
});
test('next-stop', async check => {
    // A film whose play never answers once ended (hls.js's), picked over a song, or over a book in another plugin's
    // player that hears no stop while empty. Stop while it loads, the fix only watching or on: no spinner left. Then a
    // song picked plays: no player is left current holding nothing, where that pick would be lost (3617).
    // early: the Stop as the film is fetched, its play refused as that answers.
    const run = async (fixes, over, early) => {
        const { players } = unanswered('film1');
        const t = await firstStop(fixes, { slow: true, registered: true, players: p => { players(p); return BESIDE_BOOKS.players(p); } });
        await afterSong(t, songItem(over));
        await t.pick(filmItem('film1')); if (early) { await wait(3000); } else { await t.fetched(); await until(() => t.loading().length > 0, 30000); }
        await t.pm.stop(t.pm.getCurrentPlayer()); await followed(); if (early) { await t.fetched(); } await wait(1500);
        t.atStop = `${nothingOn(t)} ${t.spinner.shown}`;
        await t.pick(songItem('song2')); await t.fetched(); await t.arriveAll();
        return t;
    };
    const [watched, book, bookOn, early] = await Promise.all([run('f=&c=&w=next-stop', 'song0'), run('f=next-stop', 'book1'), run('f=next-stop,skipped-load', 'book1'), run('f=next-stop', 'book1', true)]);
    for (const [t, what] of [[watched, 'over a song, the fix watching'], [book, 'over a book'], [bookOn, 'over a book, skipped-load on'], [early, 'over a book, fetched only after the Stop']]) {
        check(`next-stop: a film picked ${what}, Stop while it loads, its play never answered: nothing plays, no spinner, and a song picked then plays`,
            t.atStop === 'true false' && /,song2$/.test(t.startedItems()) && t.plays() && quiet(t), `${t.atStop} ${t.detail()}`);
    }
});
test('next-stop', async check => {
    // Checking, on a Jellyfin whose audio player reports its stop while empty: a film ended by the fix at the Stop never
    // shows whether Jellyfin would have started it, so that Stop is no clean pass. (With nothing loading it is.)
    const run = async loads => {
        const t = await firstStop('f=&c=next-stop', { slow: true, registered: true, players: unanswered('film1').players });
        firesEmpty(t.w, t.audio);
        await afterSong(t);
        await t.pick(filmItem('film1')); if (loads) { await t.fetched(); await until(() => t.loading().length > 0, 30000); } else { await wait(1500); }
        await t.pm.stop(t.pm.getCurrentPlayer()); await followed(); await wait(11000);
        return t;
    };
    const [ended, fetched] = await Promise.all([run(true), run(false)]);
    check('next-stop check: a film ended as it loads by a Stop Jellyfin carries out: no clean pass', !checksOf(ended) && nothingOn(ended), ended.detail());
    check('next-stop check: ...the film still being fetched: one', checksOf(fetched) === 'next-stop:clean' && nothingOn(fetched), fetched.detail());
});
test('next-stop', async check => {
    // Watching, a film loading at a Stop is ended only once the bug shows, as an item asked for before that Stop comes:
    // another film picked since in the same player isn't ended with it, loaded again (a new quality) or not.
    for (const again of [false, true]) {
        const t = await firstStop('f=&c=&w=next-stop', { slow: true, registered: true });
        await t.pick(filmItem('film1')); await t.fetched(); await until(() => t.loading().length > 0, 30000);
        await heldBeforeAsked(t, [songItem('song2')]);
        await t.pm.stop(); await followed();
        t.pm.unhold('precheck'); await t.pick(filmItem('film3')); await t.fetched(); await t.arriveAll();
        if (again) { const n = t.media.loads.length; newQuality(t); await until(() => t.media.loads.length > n, 30000); await t.arriveAll(); }
        const before = t.plays() && t.pm.getCurrentPlayer() === t.video;
        t.pm.release('precheck'); await followed(); while (t.pm.held('playbackInfo')) { await t.fetched(); } await t.arriveAll();
        const film = t.elements().find(el => /film3/.test(el.getAttribute('src') || ''));
        check(`next-stop: watching: a film picked after a Stop${again ? ', then loaded again,' : ''} plays on as the bug shows, another film having loaded in its player at the Stop`,
            before && !!film && film.isConnected && !film.paused && checksOf(t) === 'next-stop:bug' && !t.w.__webClientFixes.failed.length, `${before} ${!!film} ${t.detail()}`);
    }
});
test('next-stop', async check => {
    // A film playing, another picked and being fetched, then a song: skipped-load lets the video player go for the song
    // and tears it down (rule 8), and a Stop then has no player to reach: carried out at once, not at the song's coming.
    for (const bar of [false, true]) {
        const t = await firstStop('f=next-stop,skipped-load', { slow: true, registered: true });
        await afterSong(t, filmItem('film0'));
        await t.pick(filmItem('film1')); await wait(3000);
        await t.pick(songItem('song2')); await wait(1000);
        await t.pm.stop(bar ? t.video : undefined); await followed();
        const atStop = `${t.pm.stops.filter(info => !info.nextItem).length} ${t.pm.playlist.length} ${t.spinner.shown} ${!!t.pm.getCurrentPlayer()}`;
        t.pm.unhold('playbackInfo'); await letOn(t); await t.arriveAll();
        check(`next-stop: a song picked as a second film is fetched, a Stop ${bar ? 'on the now-playing bar' : 'naming no player'} as the song is: stopped at once, nothing plays`,
            atStop === '1 0 false false' && t.startedItems() === 'film0' && nothingOn(t), `${atStop} ${t.detail()}`);
    }
});
test('next-stop', async check => {
    // The user's Stop naming no player on the theme's own page (a remote's) is the user's: jellyfin-web stops its theme
    // only once another page is shown. home: the theme stopped so, then a film picked, the page left as it loads:
    // jellyfin-web's own stop, still owed, isn't the user's. film: the film loading over the theme. queue: the same, the
    // queue's page opened meanwhile, where jellyfin-web leaves its theme alone too.
    const [home, film, queue] = await Promise.all([1, 2, 3].map(() => firstStop('f=next-stop', { slow: true })));
    await home.pick(songItem('theme1'), THEME_PLAY); await home.fetched(); await home.arrive(); await until(() => home.startedItems() === 'theme1', 30000);
    await home.pm.stop(); await home.faded();
    await home.pick(filmItem('film1')); await leave(home); await home.fetched(); await home.arriveAll();
    check('next-stop: a theme stopped by a Stop naming no player, a film picked, its page left as it loads: the film plays', home.startedItems() === 'theme1,film1' && home.leftAlone(), home.detail());
    await filmOverTheme(film); await film.pm.stop(); await followed(); film.media.metadata(film.el, 180); await followed();
    check('next-stop: a Stop naming no player on the theme\'s page as a film loads over it: the film isn\'t started', stoppedFilm(film), film.detail());
    await filmOverTheme(queue); show(queue, { supportsThemeMedia: true }); await wait(0); await queue.pm.stop(); await followed(); queue.media.metadata(queue.el, 180); await followed();
    check('next-stop: ...on the queue\'s page, opened as the film loads: nor there', stoppedFilm(queue), queue.detail());
});
test('next-stop', async check => {
    // The user's Stop as a theme song fades out for a film waits for that fade; jellyfin-web's own of its theme, come
    // meanwhile, doesn't cut it short (Jellyfin would hear no stop): the theme stops, and the film isn't started.
    const both = await firstStop('f=next-stop');
    await both.pick(songItem('theme1'), THEME_PLAY); await both.fetched(); await until(() => both.startedItems() === 'theme1', 30000);
    const theme = both.element();
    await both.pick(filmItem('film1')); both.pm.release('playbackInfo'); await until(() => theme.volume < 1, 3000);
    const fades = !theme.paused, first = both.pm.stop();
    await wait(50); const stillFades = !theme.paused; show(both); both.pm.stop(); await first; await followed(); await wait(1500);
    check('next-stop: a Stop as a theme fades out for a film, then jellyfin-web\'s own of its theme in the same fade: stopped, the film not started', fades && stillFades && nothingOn(both) && !both.spinner.shown && both.stoppedItems() === 'theme1' && both.startedItems() === 'theme1', `${fades} ${stillFades} stopped ${both.stoppedItems()} ${both.detail()}`);
    // A hidden page's timers wait up to a second: the turn is over at the next message all the same.
    const hidden = await firstStop('f=next-stop', { slow: true });
    hidden.w.MessageChannel = function () { const port1 = this.port1 = { close() {} }; this.port2 = { postMessage: () => setTimeout(() => port1.onmessage(), 0) }; };
    await filmOverTheme(hidden); const later = hidden.w.setTimeout;
    hidden.w.setTimeout = function (fn, ms) { return later.call(this, fn, Math.max(ms || 0, 1000)); };
    show(hidden, { supportsThemeMedia: true }); await wait(5); hidden.pm.stop(); hidden.w.setTimeout = later; await followed(); await hidden.arriveAll();
    check('next-stop: a remote\'s Stop just after a page is shown, in a hidden page: the user\'s, the film isn\'t started', stoppedFilm(hidden), hidden.detail());
    // No theme has played: a stop in such a turn is nobody's but the user's.
    const plain = await firstStop('f=next-stop', { slow: true });
    await afterSong(plain); await plain.pick(filmItem('film1')); await leave(plain); await plain.fetched(); await plain.arriveAll();
    check('next-stop: a Stop naming no player in the turn a page is shown in, no theme played: the user\'s, the film isn\'t started', plain.startedItems() === 'song0' && nothingOn(plain), plain.detail());
    // jellyfin-web's stop of its theme comes in the turn of the server's answer about another page's item, or that item's
    // theme media, as a film picked since loads (themeMediaPlayer.js v12.4 80-114). late: the theme itself, slow to be
    // named, plays with that page already open. person: an item of a kind with no theme media (63-71). own: a Stop naming
    // no player once that answer has come, the page having the same theme, is the user's.
    const run = async (page, stop) => {
        const t = await firstStop('f=next-stop', { slow: true });
        await page(t); await stop(t); await followed(); await t.arriveAll();
        return t;
    };
    const answered = {}, own = t => t.pm.stop(), web = t => { answered[t.page](); return t.pm.stop(); };
    const late = async t => { t.page = 'late'; const theme = opens(t, 'page1'); answered.late = opens(t, 'page2'); await wait(50); theme(); await filmOverTheme(t); };
    const person = async t => { t.page = 'person'; await themeVideo(t); show(t, {}, { serverId: 'server', id: 'person1' }); answered.person = asks(t, 'person1'); await wait(50); opens(t, 'page1')(); await filmLoads(t); };
    const same = async t => { await themeVideo(t); opens(t, 'page2')(); await wait(50); await filmLoads(t); };
    const [slow, left, users] = await Promise.all([run(late, web), run(person, web), run(same, own)]);
    for (const [t, what] of [[slow, 'a page\'s theme that plays once the next page is open'], [left, 'a person\'s page opened and left before the film was picked']]) {
        check(`next-stop: jellyfin-web's stop of its theme come late, as a film loads (${what}): the film plays`, t.startedItems() === 'themevideo,film1' && t.leftAlone(), t.detail());
    }
    check('next-stop: a Stop naming no player as a film loads, another page of the same theme shown before: the user\'s, the film isn\'t started', stoppedFilm(users), users.detail());
});
test('next-stop', async check => {
    // A channel picked over a film, loaded again (a new quality) before its first play answers, then Stop: Jellyfin's
    // report names the second stream, which is the one the server opened for the first: not closed again as that answers.
    const { answer, players } = unanswered('channel'), t = await firstStop('f=next-stop', { slow: true, registered: true, players });
    await afterSong(t, filmItem('film0'));
    await t.pick(filmItem('channel')); t.goLive(t.video); await t.fetched(); await until(() => t.loading().length > 0, 30000);
    const n = t.media.loads.length;
    newQuality(t); await until(() => t.media.loads.length > n, 30000); await t.arriveAll();
    await t.pm.stop(t.pm.getCurrentPlayer()); await followed(); answer(); await followed(); await wait(1500);
    check('next-stop: a channel loaded again as it loads, then Stop: its stream closed once, by the report', t.ends().split(',').filter(e => /report|close/.test(e)).join() === 'report 1' && nothingOn(t), t.ends() + ' ' + t.detail());
});
test('next-stop', async check => {
    // A song playing, a film picked, then another as the first is fetched: skipped-load lets the audio player go for it
    // (rule 8), and the now-playing bar still shows the song. Stop, naming none (a remote's) or that player (the bar's):
    // nothing plays, the queue is emptied and Jellyfin told, once. And the first film loading, not fetched.
    for (const [bar, loads] of [[false, false], [true, false], [false, true], [true, true]]) {
        const t = await firstStop('f=next-stop,skipped-load', { slow: true, registered: true });
        await afterSong(t);
        await t.pick(filmItem('film1')); await wait(3000);
        if (loads) { await t.fetched(); }
        await t.pick(filmItem('film2')); await wait(1000);
        const none = !t.pm.getCurrentPlayer(), queued = t.pm.playlist.length;
        await t.pm.stop(bar ? t.audio : undefined); await followed();
        const stops = t.pm.stops.filter(info => !info.nextItem).length;
        const atStop = !t.pm.playlist.length && !t.spinner.shown && !t.pm.getCurrentPlayer();
        t.pm.unhold('playbackInfo'); await letOn(t); await t.arriveAll();
        check(`next-stop: a Stop ${bar ? 'on the now-playing bar' : 'naming no player'} after two films picked over a song, the first one ${loads ? 'loading' : 'being fetched'}: nothing plays, and Jellyfin stops`,
            none && queued === 1 && atStop && stops === 1 && t.startedItems() === 'song0' && nothingOn(t), `${none} ${queued} ${atStop} ${stops} ${t.detail()}`);
    }
});
test('next-stop', async check => {
    // Not a first item: a Live TV channel picked while a song plays, Stop before its play reaches the player. The
    // server opened its stream at the PlaybackInfo and closes it only at a stop report: refused, it stayed open on
    // the tuner (seen live on 12.4), unless the fix closes it. A song the same way is refused.
    const [live, song] = await Promise.all([firstStop('f=&c=next-stop'), firstStop('f=next-stop')]);
    for (const t of [live, song]) {
        await afterSong(t);
        await t.pick(songItem('song1'));
        if (t === live) {
            t.goLive();
        }
        await t.pm.stop(); await t.fetched();
    }
    check('next-stop: a Live TV channel picked while a song plays, Stop before it starts: not started, its stream closed once',
        live.startedItems() === 'song0' && nothingOn(live) && live.ends() === 'encoding 1,close 1' && !live.w.__webClientFixes.failed.length, live.ends() + ' ' + live.detail());
    check('next-stop: ...a song picked the same way: not started', song.startedItems() === 'song0' && appliedCount(song.w, 'next-stop') >= 1, song.detail());
});
test('next-stop', async check => {
    // Stop while the song playing fades out for a film picked, then a song picked before the fade-out ends: the film is
    // refused as its player is handed its stream, and the song plays, though Jellyfin has the audio player current with
    // no stream (it throws there at a pick: playbackmanager.js v12.4 3617). later: the song reaches the players after
    // that (before it, only skipped-load has it play). Then a Stop stops the song.
    const run = async (fixes, later) => {
        const t = await nextStops(fixes, 'audio', { precheck: true, registered: true });
        await t.pick(filmItem('film9')); await t.precheck(); await t.stop();
        await t.pick(songItem('song3')); await t.fade();
        if (!later) { await t.precheck(); }
        await t.fetch();
        if (later) { await t.precheck(); }
        if (t.pm.held('playbackInfo')) { await t.fetch(); await t.probe(); await t.load(); } // else the song is lost
        t.played3 = t.startedItems() === 'song1,song3' && !!t.src(t.audio) && t.video.plays === 0 && t.pm._currentPlayer === t.audio;
        await t.stop(); await t.fade();
        return t;
    };
    const runs = await Promise.all([run('f=next-stop', true), run('f=next-stop,skipped-load', true), run('f=next-stop,skipped-load', false)]);
    check('next-stop: Stop as a song fades out for a film, then another song picked before that ends: the film doesn\'t play, the song does, and Stop stops it', runs.every(t => t.played3 && !t.src(t.audio) && !t.pm._currentPlayer && !t.w.__webClientFixes.failed.length), runs.map(t => t.played3 + ' ' + nextStopDetail(t)).join(' | '));
});
test('next-stop', async check => {
    // The same with an item that has no Id (a web trailer: playTrailers, playbackmanager.js v12.4 4040-4047), and with the
    // film for the Android app's own player, handed a list (2493-2505): the song plays there too.
    const run = async (opts, item) => {
        const t = await nextStops('f=next-stop', 'audio', Object.assign({ precheck: true, registered: true }, opts));
        await t.pick(item); await t.precheck(); await t.stop();
        if (opts.noId) { delete item.Id; } // the fake begins no play of an item without one
        await t.pick(songItem('song3')); await t.fade();
        for (let i = 0; i < 3 && t.pm.held('playbackInfo'); i++) { await t.fetch(); }
        const refused = t.video.plays === 0 && !t.src(t.audio);
        await t.precheck();
        if (t.pm.held('playbackInfo')) { await t.fetch(); await t.probe(); await t.load(); } // else the song is lost
        return refused && t.startedItems() === 'song1,song3' && t.video.plays === 0 && quiet(t) ? '' : `refused ${refused} plays ${t.video.plays} ${nextStopDetail(t)}`;
    };
    const [noId, app] = await Promise.all([run({ noId: true }, filmItem('trailer1')), run({ appVideo: true }, filmItem('film9'))]);
    check('next-stop: ...a web trailer (no Id) instead of the film: the song picked after the Stop plays', !noId, noId);
    check('next-stop: ...the film for the Android app\'s own player: the song picked after the Stop plays', !app, app);
});
test('next-stop', async check => {
    // The same, as far as the film refused, and what follows before the song plays. Jellyfin has stopped by then, so all
    // of it goes as with nothing playing:
    // - a second Stop, by the now-playing bar (naming the player it shows: playerchange) or naming none, before the song
    //   is asked about (asked), or a film picked instead of it as its file loads: it doesn't play;
    // - the film picked again, after such a Stop, as the first of an album or a season (whose own Id the pick names);
    // - a book in another plugin's player picked instead, and a Stop naming no player: passed on as it came.
    // Each also with the film a web trailer (no Id) or for the Android app's own player (above), where the test can.
    const refused = async ([fixes, kind], second) => {
        const t = await nextStops(fixes, 'audio', { precheck: true, registered: true, appVideo: kind === 'app' });
        t.bar = t.audio;
        t.w.Events.on(t.pm, 'playerchange', (e, player) => { t.bar = player; });
        const film = filmItem('film9');
        await t.pick(film); await t.precheck(); await t.stop();
        if (kind === 'trailer') { delete film.Id; }
        await t.pick(second); await t.fade();
        for (let i = 0; i < 3 && t.pm.held('playbackInfo'); i++) { await t.fetch(); }
        t.how = `${fixes} ${kind} ${second.Id}`;
        return t;
    };
    const went = t => `${t.how}: ${nextStopDetail(t)} plays ${t.audio.plays},${t.video.plays},${t.book.plays} counted ${appliedCount(t.w, 'next-stop')} failed ${t.w.__webClientFixes.failed}`;
    const on = kind => ['f=next-stop', 'f=next-stop,skipped-load'].map(fixes => [fixes, kind]);
    const each = async (run, ...kinds) => (await Promise.all(kinds.flatMap(on).map(run))).flat().filter(Boolean);
    const asked = (fixes, named) => refused(fixes, songItem('song3')).then(async t => {
        await t.step(() => t.pm.stop(named ? t.bar : undefined));
        await t.precheck();
        if (t.pm.held('playbackInfo')) { await t.fetch(); }
        return t.stopped() && t.audio.plays === 0 && appliedCount(t.w, 'next-stop') === 2 ? '' : named + ' ' + went(t);
    });
    let wrong = await each(f => Promise.all([asked(f, true), asked(f, false)]), 'film', 'trailer', 'app');
    check('next-stop: ...a second Stop once the film is refused, before the song reaches its player: the song doesn\'t play, Jellyfin has stopped, each Stop counted', !wrong.length, wrong.join(' | '));
    wrong = await each(async f => {
        const t = await refused(f, filmItem('film3'));
        await t.precheck(); await t.fetch();
        const under = t.video.plays === 1;
        await t.stop();
        t.loading().forEach(el => t.media.metadata(el, 180));
        await t.step();
        return under && t.stopped() ? '' : went(t);
    }, 'film', 'trailer');
    check('next-stop: ...a film picked instead, a Stop naming no player as its file loads: it doesn\'t play', !wrong.length, wrong.join(' | '));
    wrong = await each(async f => {
        const t = await refused(f, songItem('song3'));
        await t.stop(); await t.precheck();
        if (t.pm.held('playbackInfo')) { await t.fetch(); }
        const season = { Id: 'season1', Type: 'Season', MediaType: 'Video', ServerId: 'srv' }; // the pick names it alone; its first item follows
        await t.step(() => { t.pm.play({ items: [season] }).catch(() => {}); Object.assign(season, filmItem('film9')); });
        await t.precheck(); await t.fetch();
        return t.video.plays === 1 ? '' : went(t);
    }, 'film');
    check('next-stop: ...the film picked again after that Stop, as the first of its season: it plays', !wrong.length, wrong.join(' | '));
    wrong = await each(async f => {
        const t = await refused(f, songItem('book3'));
        await t.precheck(); await t.fetch();
        const audio = countStops(t.audio);
        await t.stop();
        return t.book.plays === 1 && !audio() ? '' : audio() + ' ' + went(t);
    }, 'film', 'trailer', 'app');
    check('next-stop: ...a book in another plugin\'s player picked instead, a Stop naming no player: Jellyfin\'s audio player isn\'t named for it', !wrong.length, wrong.join(' | '));
});
['film', 'trailer', 'app'].forEach(kind => test('next-stop', async check => {
    // The same, each way at once: what the first Stop waits for (a film, a web trailer, a film for the Android app's own
    // player), whether a theme has played on the page (its stops can't be told from the user's before a first start), what
    // follows that Stop (another song, Next, both), and when a second Stop comes: in the fade-out, or once the film is
    // refused. Nothing plays after it.
    const run = async (fixes, theme, then, fading) => {
        const t = await firstStop(fixes, { registered: true, app: kind === 'app' }), { pm } = t;
        const began = async (id, options) => {
            pm.play(options).catch(() => {});
            await until(() => (t.startedItems() || '').split(',').pop() === id, 30000);
            await followed();
        };
        const picked = async item => { pm.play({ items: [item] }).catch(() => {}); await followed(); };
        const answered = async gate => { while (pm.held(gate)) { pm.release(gate); await followed(); } };
        const stop = async () => { pm.stop(); await followed(); };
        pm.unhold('playbackInfo');
        if (theme) { await began('theme1', Object.assign({ items: [songItem('theme1')] }, THEME_PLAY)); }
        await began('song1', { items: [songItem('song1'), songItem('song2')] });
        pm.hold('playbackInfo'); pm.hold('precheck');
        const film = filmItem('film9');
        await picked(film); await answered('precheck');
        const playing = t.plays();
        await stop();
        if (kind === 'trailer') { delete film.Id; } // the fake begins no play of an item without one
        if (then !== 'Next') { await picked(songItem('song3')); }
        if (then !== 'a song') { pm.nextTrack(); await followed(); }
        if (fading) { await stop(); }
        await t.faded(); await answered('playbackInfo');
        if (!fading) { await stop(); }
        for (let i = 0; i < 4; i++) { await answered('precheck'); await answered('playbackInfo'); }
        await t.arriveAll();
        const right = playing && !t.element() && !pm.getCurrentPlayer() && !pm.playlist.length && !(t.exo && t.exo.played.length) && !t.w.__webClientFixes.failed.length;
        return right ? '' : `${fixes} ${kind}${theme ? ' after a theme' : ''}, ${then}, ${fading ? 'fading' : 'refused'}: playing ${playing} ${t.detail()}`;
    };
    const runs = ['f=next-stop', 'f=next-stop,skipped-load'].flatMap(fixes => [false, true].flatMap(theme =>
        ['a song', 'Next', 'a song, Next'].flatMap(then => [false, true].map(fading => run(fixes, theme, then, fading)))));
    const wrong = (await Promise.all(runs)).filter(Boolean);
    check(`next-stop: ...(${kind}) another song picked, Next, or both, after a theme or not, then a second Stop: nothing plays`, !wrong.length, `${wrong.length} of ${runs.length}: ${wrong.slice(0, 6).join(' | ')}`);
}));
['pick', 'Next'].forEach(from => test('next-stop', async check => {
    // The same, in each order of the answers: the film's stream comes before what is picked after the Stop is asked about
    // (info), after it (asked), or that is asked about in the fade-out still, cutting it short (fading). With the film
    // picked, or Next's (no number), for jellyfin-web's player or the Android app's. The Stop is carried out as the
    // fade-out ends, so that what is picked plays, alone, with its queue; and a second Stop, by the now-playing bar
    // (naming the player it shows), stops it, once the song is no longer playing (faded).
    const run = async (fixes, app, later, order, faded) => {
        const t = await firstStop(fixes, { registered: true, app }), { pm } = t;
        const release = async gate => { if (pm.held(gate)) { pm.release(gate); await followed(); } };
        const film = id => /^film/.test(id);
        pm.unhold('playbackInfo');
        pm.play({ items: [songItem('song1'), from === 'Next' ? filmItem('film9') : songItem('song2')] }).catch(() => {});
        await until(() => t.startedItems() === 'song1', 30000); await followed();
        let bar = pm.getCurrentPlayer();
        t.w.Events.on(pm, 'playerchange', (e, player) => { bar = player; });
        pm.hold('playbackInfo'); pm.hold('precheck');
        if (from === 'Next') { pm.nextTrack(); } else { pm.play({ items: [filmItem('film9')] }).catch(() => {}); }
        await followed(); await release('precheck');
        const playing = t.plays();
        pm.stop(); await followed();
        pm.play({ items: [film(later) ? filmItem(later) : songItem(later)] }).catch(() => {}); await followed();
        if (order === 'fading') { await release('precheck'); }
        await t.faded();
        if (faded) { pm.stop(bar || undefined); await followed(); }
        if (order === 'info') { await release('playbackInfo'); }
        for (let i = 0; i < 4; i++) { await release('precheck'); await release('playbackInfo'); }
        await t.arriveAll();
        const sounding = t.elements().filter(el => el.getAttribute('src') && !el.paused).length;
        const lists = t.exo ? t.exo.played.length : 0, inApp = app && film(later);
        const silent = faded || inApp; // no song or film of the page's sounding at the end
        const right = playing && t.startedItems() === (silent ? 'song1' : 'song1,' + later) && quiet(t) && lists === (inApp && !faded ? 1 : 0) &&
            sounding === (silent ? 0 : 1) && pm.playlist.map(i => i.Id).join() === (silent ? '' : later) && appliedCount(t.w, 'next-stop') === (faded ? 2 : 1);
        return right ? '' : `${fixes}${app ? ' app' : ''}, ${later}, ${order}${faded ? ', a second Stop' : ''}: playing ${playing} lists ${lists} queue ${pm.playlist.map(i => i.Id)} ${t.detail()}`;
    };
    const runs = ['f=next-stop', 'f=next-stop,skipped-load,stale-player'].flatMap(fixes => [false, true].flatMap(app =>
        ['song3', 'film3', 'film9'].flatMap(later => ['info', 'asked', 'fading'].flatMap(order => [false, true].map(faded => run(fixes, app, later, order, faded))))));
    const wrong = (await Promise.all(runs)).filter(Boolean);
    check(`next-stop: Stop as a song fades out for a film (${from}), then something picked, whichever answer comes first: that plays, the film doesn't, and a second Stop stops it`, !wrong.length, `${wrong.length} of ${runs.length}: ${wrong.slice(0, 6).join(' | ')}`);
}));
test('next-stop', async check => {
    // Stop as a song fades out for a film, Next, and Stop again in that fade-out: Next's song, asked about before it ends
    // and answered more than 2 s later (NEXT_WAIT, how long a Stop waits for a fade-out), doesn't play.
    const run = async fixes => {
        const t = await firstStop(fixes, { registered: true }), { pm } = t, step = async f => { f(); await followed(); };
        pm.unhold('playbackInfo');
        pm.play({ items: [songItem('song1'), songItem('song2')] }).catch(() => {});
        await until(() => t.startedItems() === 'song1', 30000); await followed();
        pm.hold('playbackInfo'); pm.hold('precheck');
        await step(() => { pm.play({ items: [filmItem('film9')] }).catch(() => {}); }); await step(() => pm.release('precheck'));
        await step(() => { pm.stop(); }); await step(() => pm.nextTrack()); await step(() => { pm.stop(); });
        await step(() => pm.release('precheck'));
        await wait(3000);
        while (pm.held('playbackInfo')) { await t.fetched(); }
        await t.arriveAll();
        return t.startedItems() === 'song1' && !t.element() && !pm.getCurrentPlayer() && quiet(t) ? '' : `${fixes}: ${t.detail()}`;
    };
    const wrong = (await Promise.all(['f=next-stop', 'f=next-stop,skipped-load'].map(run))).filter(Boolean);
    check('next-stop: Stop, Next and Stop as a song fades out for a film, Next\'s song answered 3 s later: nothing plays', !wrong.length, wrong.join(' | '));
});
test('next-stop', async check => {
    // Next's play has no number: it is told by the queue's entry it goes on to. Steps over the first song of a queue: an
    // Id picks that item, next and stop are the buttons (bar: naming the player), repeat sets Repeat One, ask answers the oldest wait before
    // the players are asked (asks: the two oldest at once), info the oldest for a stream, fade waits for the fade-out.
    const run = async ([queue, steps, wanted, fixes = 'f=next-stop']) => {
        const t = await firstStop(fixes, { registered: true }), { pm } = t, item = id => (/^film/.test(id) ? filmItem(id) : songItem(id));
        const pick = (ids, options) => { pm.play(Object.assign({ items: ids.split(' ').map(item) }, options)).catch(() => {}); };
        const first = queue.split(' ')[0];
        await playFirst(t, queue.split(' ').map(item), /^theme/.test(queue) ? THEME_PLAY : {});
        pm.hold('playbackInfo'); pm.hold('precheck');
        const does = {
            next: () => { pm.nextTrack(); }, stop: () => { pm.stop(); }, bar: () => { pm.stop(t.audio); }, fade: () => t.faded(), repeat: () => { pm.setRepeatMode('RepeatOne'); },
            ask: () => pm.release('precheck'), asks: async () => { pm.release('precheck'); await null; pm.release('precheck'); }, info: () => pm.release('playbackInfo'), themefilm: () => pick('film1', THEME_PLAY)
        };
        await runSteps(t, steps, does, pick, 6);
        const on = t.elements().filter(el => el.getAttribute('src') && !el.paused).map(el => /(film|song|theme)\d+/.exec(el.getAttribute('src'))[0]).join('+') || 'nothing';
        return on === wanted && t.startedItems() === first + (wanted === 'nothing' ? '' : ',' + wanted) && quiet(t) && !(pm.getCurrentPlayer() && !pm.getCurrentPlayer().streamInfo) ? '' : `${fixes}: ${queue}: ${steps}: ${on} ${t.detail()}`;
    };
    const cases = [
        // Next again after the Stop is wanted, also as its own stop cuts the fade-out short, for the same film.
        ['song1 film9 song3', 'next ask stop next ask fade', 'film9'],
        // Next pressed behind a pick, or twice, or stopped twice, then something picked: that alone plays.
        ['song1 song2', 'film9 ask next stop film7 fade', 'film7'],
        ['song1 film2 song4', 'next next ask stop song11 fade', 'song11'],
        ['song1 song2 film4', 'film11 ask stop next stop ask fade film12', 'film12'],
        // The film Next went on to, picked after the Stop, starts once.
        ['song1 film9', 'next ask stop film9 fade ask', 'film9'],
        // With Repeat One on, next-repeat has Next go on to the entry after.
        ['song1 song2 song4', 'repeat film9 ask next stop film7 fade', 'film7', 'f=next-stop,next-repeat'],
        ['song1 film2 song4', 'repeat next next ask stop song11 fade', 'song11', 'f=next-stop,next-repeat'],
        // Next's song, asked about once the song picked after the Stop plays, doesn't stop that one.
        ['song1 song2', 'next stop song3', 'song3'],
        // Two picks asked about within one turn, the first one's own stop naming the next item in it: both are asked about.
        ['song1 song2', 'song3 song4 asks info', 'song4', 'f=next-stop,skipped-load'],
        // Watching: the Stop is carried out once the bug has been seen.
        ['song1 song2', 'film9 ask stop song3 fade info', 'song3', 'f=&w=next-stop'],
        // skipped-load gives the theme's player a stream to hold its place: a Stop there is one in the pick's move.
        ['theme1', 'themefilm ask stop song11 fade stop stop', 'nothing', 'f=next-stop,skipped-load'],
        ['theme1', 'themefilm ask stop song11 fade bar', 'nothing', 'f=next-stop,skipped-load']
    ];
    const wrong = (await Promise.all(cases.map(run))).filter(Boolean);
    check('next-stop: Next, picks and Stops around a fade-out: what was asked for after the last Stop plays, alone', !wrong.length, `${wrong.length} of ${cases.length}: ${wrong.join(' | ')}`);
});
test('next-stop', async check => {
    // Previous back to the first item picked, whose options are the pick's own, then Stop and a pick: the pick plays,
    // alone. Pressed twice too; and with Repeat All, Next goes round to it.
    const run = async ([steps, wanted, fixes = 'f=next-stop']) => {
        const t = await firstStop(fixes, { registered: true }), { pm } = t;
        await playFirst(t, ['song1', 'song2'].map(songItem));
        pm.setRepeatMode('RepeatAll');
        pm.nextTrack();
        await until(() => t.startedItems() === 'song1,song2', 30000); await followed();
        pm.hold('playbackInfo'); pm.hold('precheck');
        const does = { prev: () => pm.previousTrack(), next: () => pm.nextTrack(), stop: () => { pm.stop(); }, fade: () => t.faded(), ask: () => pm.release('precheck') };
        await runSteps(t, steps, does, id => { pm.play({ items: [songItem(id)] }).catch(() => {}); }, 8);
        await wait(1000); // a Stop's fade-out over
        const player = pm.getCurrentPlayer();
        return t.startedItems() === 'song1,song2' + (wanted ? ',' + wanted : '') && t.plays() === !!wanted && !!(player && player.streamInfo) === !!wanted && quiet(t) ? '' : `${fixes}: ${steps}: ${t.detail()}`;
    };
    const cases = [['prev stop song3', 'song3'], ['next stop song3', 'song3'], ['prev prev stop song3', 'song3'], ['prev stop fade song3', 'song3'], ['prev stop', ''], ['prev stop prev', 'song1'],
        ['prev stop song3', 'song3', 'f=next-stop,skipped-load'], ['prev ask prev', 'song1'], ['prev', 'song1']];
    const wrong = (await Promise.all(cases.map(run))).filter(Boolean);
    check('next-stop: Previous, or Next with Repeat All, to the queue\'s first item, Stop, then a pick: the pick plays, alone', !wrong.length, `${wrong.length} of ${cases.length}: ${wrong.join(' | ')}`);
});
test('next-stop', async check => {
    // Stop as a song ends, before Jellyfin asks for the next one: that one's play never comes. An album picked after,
    // the same song its first: a play asked for since the Stop, it goes on. (album1: what the
    // fake's server answers for the album, its first song.)
    const run = async first => {
        const t = await firstStop('f=next-stop', { registered: true, pm: { library: { album1: songItem(first) } } });
        t.pm.hold('user');
        await playFirst(t, ['song1', 'song2'].map(songItem));
        t.media.finish(t.element()); await until(() => t.pm.held('user'), 30000); await followed();
        t.pm.stop(); await followed();
        t.pm.unhold('user'); while (t.pm.held('user')) { t.pm.release('user'); await followed(); }
        t.pm.play({ ids: ['album1'] }).catch(() => {});
        await followed(); await t.arriveAll();
        return t.startedItems() === 'song1,' + first && t.plays() && !t.spinner.shown && quiet(t) ? '' : `${first}: ${t.detail()}`;
    };
    const wrong = (await Promise.all(['song2', 'song7'].map(run))).filter(Boolean);
    check('next-stop: Stop as a song ends, before the next is asked for, then an album that begins with that next song: it plays', !wrong.length, wrong.join(' | '));
});
test('next-stop', async check => {
    // Two books in another plugin's player: Stop once the second is asked for, before the players are. That player's to
    // handle: its book handed to it, nothing counted or judged.
    const t = await firstStop('f=next-stop', BESIDE_BOOKS);
    t.pm.hold('user');
    await playFirst(t, ['book1', 'book2'].map(songItem));
    t.pm.hold('precheck');
    t.media.finish(t.element()); await until(() => t.pm.held('user'), 30000); await followed();
    t.pm.release('user'); await until(() => t.pm.held('precheck'), 30000);
    t.pm.stop(); await followed();
    t.pm.release('precheck'); await followed(); await t.arriveAll();
    check('next-stop: two books in another plugin\'s player, Stop before the players are asked for the second: handed to that player, nothing counted or judged', t.played().join() === 'book1,book2' && !appliedCount(t.w, 'next-stop') && !checksOf(t) && quiet(t), t.played().join() + ' ' + t.detail());
});
test('next-stop', async check => {
    // A book in another plugin's player, then a song or a book: Stop once that one is asked for, before the players are,
    // and a song picked, which plays by the time they are. It plays on: the older one is refused there.
    const run = async next => {
        const t = await firstStop('f=next-stop', BESIDE_BOOKS);
        t.pm.hold('user');
        await playFirst(t, ['book1', next].map(songItem));
        t.pm.hold('precheck');
        t.media.finish(t.element()); await until(() => t.pm.held('user'), 30000); await followed();
        t.pm.release('user'); await until(() => t.pm.held('precheck'), 30000);
        t.pm.stop(); await followed();
        t.pm.unhold('precheck');
        t.pm.play({ items: [songItem('song9')] }).catch(() => {}); await until(() => t.startedItems() === 'book1,song9', 30000); await followed();
        t.pm.release('precheck'); await followed(); await t.arriveAll(); await wait(1000);
        return t.startedItems() === 'book1,song9' && t.plays() && quiet(t) ? '' : `${next}: ${t.detail()}`;
    };
    const wrong = (await Promise.all(['song2', 'book2'].map(run))).filter(Boolean);
    check('next-stop: a book in another plugin\'s player, Stop before the players are asked for the next item, then a pick: it plays on', !wrong.length, wrong.join(' | '));
});
test('next-stop', async check => {
    // Next's song still loading as a film is picked, and starting in the fade-out for it, after a Stop there and a pick:
    // the Stop is carried out all the same as the fade-out ends, so that pick plays, and one after it. (With skipped-load
    // on, that song never starts.)
    const run = async ([queue, fixes]) => {
        const t = await firstStop(fixes, { slow: true, registered: true }), { pm } = t;
        const pick = item => { pm.play({ items: [item] }).catch(() => {}); return followed(); };
        pm.unhold('playbackInfo');
        pm.play({ items: queue.map(songItem) }).catch(() => {});
        await until(() => t.loading().length, 30000); await t.arriveAll(); await until(() => t.startedItems() === 'song0', 30000); await followed();
        pm.nextTrack(); await until(() => t.loading().length, 30000); await followed();
        pm.hold('playbackInfo');
        await pick(filmItem('film2')); pm.stop(); await followed();
        pm.hold('precheck'); await pick(songItem('song3')); // asked about after the fade-out
        const asked = t.startedItems();
        t.media.metadata(t.loading()[0], 180); await followed(); // song1's file
        const upTo = /skipped/.test(fixes) ? 'song0' : 'song0,song1';
        const inFade = asked === 'song0' && t.startedItems() === upTo && pm.getCurrentPlayer() === t.audio && (upTo === asked || !!t.audio.streamInfo);
        await wait(1500);
        pm.unhold('precheck'); pm.release('precheck'); await followed();
        pm.unhold('playbackInfo'); while (pm.held('playbackInfo')) { await t.fetched(); }
        await t.arriveAll();
        const first = t.startedItems();
        await pick(songItem('song4')); await wait(1500); await t.arriveAll();
        return inFade && first === upTo + ',song3' && t.startedItems() === first + ',song4' && t.plays() && quiet(t) ? '' : `${fixes}, ${queue}: in the fade-out ${inFade}, ${first} then ${t.detail()}`;
    };
    const queues = [['song0', 'song1'], ['song0', 'song1', 'song2']];
    const wrong = (await Promise.all(queues.flatMap(queue => ['f=next-stop', 'f=next-stop,skipped-load'].map(fixes => run([queue, fixes]))))).filter(Boolean);
    check('next-stop: a song starting in its own fade-out, after a Stop there and a pick, last in the queue or not: that pick plays, and a later one', !wrong.length, wrong.join(' | '));
    // A film still loading in its own player, picked before the song that fades out: the Stop ends it too. The song
    // picked after plays, and stays.
    const t = await firstStop('f=next-stop', { slow: true, registered: true }), { pm } = t;
    const pick = items => { pm.play({ items }).catch(() => {}); return followed(); };
    pm.unhold('playbackInfo');
    await pick(['film0', 'film1'].map(filmItem)); await until(() => t.loading().length, 30000);
    const film0 = t.loading()[0];
    await pick([songItem('song0')]); await until(() => t.loading().length > 1, 30000);
    t.media.metadata(t.loading().find(el => el !== film0), 180); await until(() => t.startedItems() === 'song0', 30000); await followed();
    pm.hold('playbackInfo');
    await pick([filmItem('film2')]); pm.stop(); await followed();
    pm.hold('precheck'); await pick([songItem('song3')]);
    t.media.metadata(film0, 180); await followed();
    const started = t.startedItems();
    await wait(1500);
    const asked = pm.held('precheck'); // the song's play alone
    pm.unhold('precheck'); while (pm.held('precheck')) { pm.release('precheck'); await followed(); }
    pm.unhold('playbackInfo'); while (pm.held('playbackInfo')) { await t.fetched(); }
    await t.arriveAll(); await wait(1500); await t.arriveAll();
    check('next-stop: ...a film loading in its own player since before that song: ended too, the song picked plays, and nothing after it', started === 'song0' && asked === 1 && t.startedItems() === 'song0,song3' && t.audio.streamInfo && t.audio.streamInfo.item.Id === 'song3' && pm.getCurrentPlayer() === t.audio && quiet(t), `${started}, asked ${asked}, ${t.detail()}`);
});
test('next-stop', async check => {
    // One item picked twice over a song (Resume, then Play from the beginning), both presses asked about within one
    // turn, the first one's own stop naming that item in it: the second press is asked about, and plays.
    const t = await firstStop('f=next-stop,skipped-load', { registered: true }), { pm } = t, item = songItem('song3');
    await playFirst(t, [songItem('song1')]);
    pm.hold('playbackInfo'); pm.hold('precheck');
    pm.play({ items: [item], startPositionTicks: 600000000 }).catch(() => {}); await followed();
    pm.play({ items: [item] }).catch(() => {}); await followed();
    pm.release('precheck'); await null; pm.release('precheck'); await followed();
    await runSteps(t, 'done', { done: () => {} }, null, 6);
    check('next-stop: one item picked twice, both presses asked about within one turn: the second one plays, from the beginning', t.startedItems() === 'song1,song3' && t.plays() && !/StartTimeTicks=6/.test(t.element().getAttribute('src')) && t.element().currentTime < 5 && quiet(t), `${t.element() && t.element().currentTime} ${t.detail()}`);
});
test('next-stop', async check => {
    // The first item picked, gone back to and stopped at once, then added to the queue behind something else: as that
    // ends, Jellyfin asks the players about it for no play (3584) before it asks for the next one. Not refused there: it
    // plays. The same as a book's reader opened over the song closes: its player, which has no stream (playOther, 2289),
    // says 'stopped' within its own stop.
    const run = async ([closes, id = 'bookplayer']) => {
        let reader = null;
        const t = await firstStop('f=next-stop', { registered: true, players: p => { reader = Object.assign(p.another(id), { canPlayMediaType: type => type === 'Book' }); return [reader, p.audio, p.video]; } }), { pm } = t, song1 = songItem('song1');
        await playFirst(t, [song1, songItem('song2')]);
        pm.nextTrack(); await until(() => t.startedItems() === 'song1,song2', 30000); await followed();
        pm.previousTrack(); pm.stop(); await wait(1500);
        pm.play({ items: [songItem('song3')] }).catch(() => {}); await until(() => t.startedItems() === 'song1,song2,song3', 30000); await followed();
        pm.queue({ items: [song1] }); await followed();
        let threw = null;
        if (closes) { try { t.w.Events.trigger(reader, 'stopped', [{}]); } catch (e) { threw = e; } } else { t.media.finish(t.element()); }
        await wait(1500); await t.arriveAll();
        return !threw && t.startedItems() === 'song1,song2,song3,song1' && t.plays() && appliedCount(t.w, 'next-stop') === 1 && quiet(t) ? '' : `${closes ? `${id} closed` : 'song ended'}: ${threw} ${t.detail()}`;
    };
    const wrong = (await Promise.all([[false], [true], [true, 'dogearplayer']].map(run))).filter(Boolean); // Jellyfin's own reader, and another plugin's
    check('next-stop: a stopped Previous\'s item added to the queue later: it plays as the one before it ends, or as a reader opened over it closes', !wrong.length, wrong.join(' | '));
});
test('next-stop', async check => {
    // An item stopped as it is fetched with nothing playing, then a list picked, and Next: that item's play, coming once
    // the list's song has stopped for the next one, isn't what stopped that song. Refused, with the list's queue kept:
    // before the next one reaches its player, once a film has (it loads: no gap is open), or with the same item next.
    // loading: whether that item's play comes as the next one's file loads, else before the next one's stream has.
    const run = async (stopped, next, loading) => {
        const t = await firstStop('f=next-stop', { registered: true }), item = id => (/^film/.test(id) ? filmItem(id) : songItem(id));
        await t.pick(item(stopped));
        await t.pm.stop();
        t.pm.unhold('playbackInfo'); // the stopped item's answer stays held
        t.pm.play({ items: ['song1', next, 'song3'].map(item) }).catch(() => {});
        await until(() => t.startedItems() === 'song1', 30000);
        let refused = true;
        if (loading) {
            t.media.defaultDuration = undefined; // the next one's file waits
            t.pm.nextTrack();
            await until(() => t.played().includes(next), 30000);
            await t.fetched();
            await t.arriveAll();
        } else {
            t.pm.hold('playbackInfo'); t.pm.nextTrack();
            await until(() => t.pm.held('playbackInfo') > 1 && !t.element(), 30000);
            await t.fetched(); // the stopped item's, the oldest
            refused = !t.element();
            await t.fetched();
        }
        await until(() => t.startedItems() === 'song1,' + next, 30000);
        const queue = t.pm.playlist.map(i => i.Id).join();
        return refused && queue === `song1,${next},song3` && appliedCount(t.w, 'next-stop') === 1 && quiet(t) ? '' : `refused ${refused} queue ${queue} ${t.detail()}`;
    };
    const [album, mixed, same] = await Promise.all([run('film9', 'song2'), run('film9', 'film2', true), run('film2', 'film2')]);
    check('next-stop: an item stopped as it is fetched, its play coming as Next has stopped an album\'s song: the next song plays, the album\'s queue kept', !album, album);
    check('next-stop: ...as the film Next went on to loads: the same', !mixed, mixed);
    check('next-stop: ...the item stopped being the one Next goes on to: the same', !same, same);
});
test('next-stop', async check => {
    // Stop pressed twice while the song playing fades out for a film picked: the second one waits as the first does
    // (passed on, it cuts the fade-out short, and the song stays current with nothing playing).
    const twice = async (named, gap) => {
        const t = await nextStops('f=next-stop', 'audio', { precheck: true, registered: true });
        await t.pick(filmItem('film9')); await t.precheck();
        const answers = [];
        for (let i = 0; i < 2; i++) { t.pm.stop(named ? t.audio : undefined).then(() => answers.push(i)); await wait(gap); }
        await t.fade(); await t.fetch();
        return t.stopped() && t.video.plays === 0 && answers.length === 2 && appliedCount(t.w, 'next-stop') === 1 ? '' : `named ${named} ${gap}: answers ${answers} ${nextStopDetail(t)}`;
    };
    const wrong = (await Promise.all([twice(false, 0), twice(true, 0), twice(true, 300)])).filter(Boolean);
    check('next-stop: Stop pressed twice as a song fades out for a film: stopped as by one, both answered, counted once', !wrong.length, wrong.join(' | '));
});
test('next-stop', async check => {
    // Two items picked one after the other over a playing song, then Stop: neither plays, wherever the two picks are.
    // at: 'move', both before the players are asked about them; 'gap', the first past that, the song before stopped for
    // it; 'fetched', both past it, their streams asked for. named: the now-playing bar's Stop, naming the player.
    // after: another song picked after the Stop plays all the same.
    const two = async (fixes, at, second, named, after) => {
        const t = await firstStop(fixes, { registered: true });
        await afterSong(t);
        t.pm.hold('precheck');
        const asked = () => t.pm.held('precheck'), ask = async () => { t.pm.release('precheck'); await followed(); };
        t.pm.play({ items: [songItem('song1')] }).catch(() => {}); t.pm.play({ items: [second()] }).catch(() => {});
        await until(() => asked() === 2, 30000);
        for (let i = { move: 0, gap: 1, fetched: 2 }[at]; i > 0; i--) { await ask(); await until(() => t.pm.held('playbackInfo') > 0, 30000); }
        await t.pm.stop(named ? t.audio : undefined); await followed();
        if (after) { await heldBeforeAsked(t, [songItem('song4')]); }
        for (let i = 0; i < 4; i++) {
            while (asked()) { await ask(); }
            await wait(1000);
            while (t.pm.held('playbackInfo')) { await t.fetched(); }
        }
        return t;
    };
    const song = () => songItem('song2'), film = () => filmItem('film1'), both = 'f=next-stop,skipped-load';
    const cases = ['f=next-stop', both].flatMap(f => ['move', 'gap', 'fetched'].flatMap(at => [song, film].flatMap(second => [false, true].map(named => [f, at, second, named]))));
    const runs = await Promise.all(cases.map(c => two(...c)));
    const wrong = runs.map((t, i) => [t, cases[i]]).filter(([t]) => t.startedItems() !== 'song0' || !nothingOn(t) || appliedCount(t.w, 'next-stop') !== 1)
        .map(([t, c]) => `${c[0]} ${c[1]} ${c[2]().Id} ${c[3]}: ${t.detail()}`);
    check('next-stop: two items picked over a playing song, then Stop: neither plays, counted once, with skipped-load and without', !wrong.length, wrong.join(' | '));
    const later = await Promise.all(['move', 'gap', 'fetched'].map(at => two(both, at, song, false, true)));
    check('next-stop: ...a song picked after that Stop plays, alone', later.every(t => t.startedItems() === 'song0,song4' && t.plays()), later.map(t => t.detail()).join(' | '));
});
test('next-stop', async check => {
    // A held item's late play (a Stop in a gap, its next song's play already under way), coming after something
    // else was picked, is refused without ending that pick's first move: a Stop while the pick loads still holds it.
    const t = await firstStop('f=next-stop');
    t.pm.unhold('playbackInfo');
    t.pm.play({ items: [songItem('song1'), songItem('song2')] }).catch(() => {});
    await until(() => t.startedItems() === 'song1', 30000);
    t.pm.hold('playbackInfo');
    t.media.finish(t.element()); await until(() => t.pm.held('playbackInfo') > 0, 30000); // song2's play under way
    await t.pm.stop(); await followed();
    const stopped = !t.pm.getCurrentPlayer();
    await t.pick(songItem('song3')); // two wait now: song2's, then song3's
    await t.fetched(); // song2's play: held, refused
    await t.pm.stop(); await t.fetched(); // song3's, after a Stop of its own
    check('next-stop: a held item\'s late play doesn\'t end the first move of a pick since: a Stop while that pick loads holds it',
        stopped && t.startedItems() === 'song1' && !t.plays() && appliedCount(t.w, 'next-stop') === 2, 'stopped ' + stopped + ' ' + t.detail());
});
