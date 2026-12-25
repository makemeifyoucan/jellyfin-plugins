// ================================================================ repeat-mode (#6908, #8595)
'use strict';
const {
    appliedCount, checks, filmItem, jellyfinPlayback, logDetail, modeOf, songItem, test, until, wait
} = require('../shared');

// jellyfin-web 12.4's playbackManager and its queue (jellyfinPlayback): a play starts its item in its player (its
// stream set on the player, then the player's play), then hands its items to the queue's setPlaylist, which gives
// new items their PlaylistItemIds and sets RepeatNone (opts.keeps: a Jellyfin that keeps the mode); then that player
// is made current and the start announced (playbackstart: startedWith, the mode then), its stream marked started.
// The players: Jellyfin's audio and video players, and another plugin's (other: the audio player's body under
// another id), which takes the songs while other.takes is set.
const tracks = (...ids) => ids.map(songItem);
// A page with an album of four queued and playing in Jellyfin's audio player (opts.queue: other items; opts.other:
// in the other plugin's player; opts.idle: nothing played, the queue set and no player current), Repeat as given.
const repeatPage = async (fixes, mode, opts = {}) => {
    let other = null;
    const t = await jellyfinPlayback(fixes, {
        pm: { intros: opts.intros },
        players: p => {
            other = Object.assign(p.another('otherplayer'), { takes: !!opts.other });
            other.canPlayItem = () => other.takes;
            return [other, p.audio, p.video];
        },
        made: pm => {
            if (opts.keeps) {
                const queue = pm._playQueueManager, setPlaylist = queue.setPlaylist;
                queue.setPlaylist = function () { const kept = this.getRepeatMode(); setPlaylist.apply(this, arguments); this._repeatMode = kept; };
            }
        }
    });
    t.other = other;
    t.w.Events.on(t.pm, 'playbackstart', () => { t.startedWith = t.pm.getRepeatMode(); });
    if (opts.idle) {
        t.pm._playQueueManager.setPlaylist(tracks('a', 'b', 'c', 'd'));
        t.pm._playQueueManager.setRepeatMode(mode);
    } else {
        t.pm.play({ items: opts.queue || tracks('a', 'b', 'c', 'd') });
        await t.started(0);
        t.pm.setRepeatMode(mode);
    }
    return t;
};
// A play of items (from the server: new objects), from the third: during(pm) while it loads (its stream on its
// player), then its start; o.fail: the server refusing its PlaybackInfo, so that it fails before the queue is
// replaced (and Jellyfin lets the current player go); o.other: it goes to the other plugin's player; o.version: of
// another version of the item (its stream holds a copy).
const replay = async (t, items, during, o = {}) => {
    const before = t.starts();
    t.other.takes = !!o.other;
    t.atPlay = during ? () => during(t.pm) : null;
    if (o.fail) { t.pm.hold('playbackInfo'); }
    t.pm.play(Object.assign({ items, startIndex: Math.min(2, items.length - 1) }, o.version ? { mediaSourceId: 'version2' } : {})).catch(() => {});
    if (o.fail) {
        await until(() => t.pm.held('playbackInfo'));
        t.pm.unhold('playbackInfo');
        t.pm.release('playbackInfo', new Error('stopped'));
        await wait(20);
    } else {
        await t.started(before);
    }
};
const firstEntry = t => t.pm._playQueueManager.getPlaylist()[0].PlaylistItemId;
test('repeat-mode', async check => {
    const t = await repeatPage(['repeat-mode'], 'RepeatAll'), { w, pm } = t;
    check('repeat-mode: the queue\'s setPlaylist stepped into', pm._playQueueManager.setPlaylist.__wcfRepeat === true);
    let loading = null;
    const entry = firstEntry(t);
    await replay(t, tracks('a', 'b', 'c', 'd'), p => { loading = p.getRepeatMode(); });
    check('repeat-mode: while the play loads, the mode is as it was', loading === 'RepeatAll');
    check('repeat-mode: the queued album played again from track 3 keeps Repeat all', pm.getRepeatMode() === 'RepeatAll' && firstEntry(t) !== entry, pm.getRepeatMode());
    check('repeat-mode: the start is reported with Repeat all already back', t.startedWith === 'RepeatAll', t.startedWith);
    check('repeat-mode: counted', appliedCount(w, 'repeat-mode') === 1 && logDetail(w, 0) === 'put back RepeatAll', logDetail(w, 0));
    pm.setRepeatMode('RepeatOne');
    await replay(t, tracks('a', 'b', 'c', 'd'));
    check('repeat-mode: Repeat one too', pm.getRepeatMode() === 'RepeatOne' && appliedCount(w, 'repeat-mode') === 2);
    await replay(t, tracks('d', 'b'));
    check('repeat-mode: a play of other items starts with Repeat off, as Jellyfin has it', pm.getRepeatMode() === 'RepeatNone' && appliedCount(w, 'repeat-mode') === 2);
    await replay(t, tracks('a', 'b', 'c', 'd'));
    pm.setRepeatMode('RepeatAll');
    await replay(t, tracks('b', 'a', 'c', 'd'));
    check('repeat-mode: the same items in another order are other items', pm.getRepeatMode() === 'RepeatNone' && appliedCount(w, 'repeat-mode') === 2);
});
test('repeat-mode', async check => {
    const t = await repeatPage(['repeat-mode'], 'RepeatAll'), { w, pm } = t;
    await replay(t, tracks('a', 'b', 'c', 'd'), p => p.setRepeatMode('RepeatOne'));
    check('repeat-mode: Repeat changed while the play loads: the change is kept', pm.getRepeatMode() === 'RepeatOne', pm.getRepeatMode());
    await replay(t, tracks('a', 'b', 'c', 'd'), p => p.setRepeatMode('RepeatNone'));
    check('repeat-mode: ...Repeat turned off while it loads stays off', pm.getRepeatMode() === 'RepeatNone' && appliedCount(w, 'repeat-mode') === 1);
    pm.setRepeatMode('RepeatAll');
    await replay(t, tracks('a', 'b', 'c', 'd'), null, { fail: true });
    check('repeat-mode: a play that failed before replacing the queue: left alone', pm.getRepeatMode() === 'RepeatAll' && appliedCount(w, 'repeat-mode') === 1 && !w.__webClientFixes.failed.length, w.__webClientFixes.failed.join());
});
test('repeat-mode', async check => {
    // Another device's player isn't one the fake's list takes: here Jellyfin's audio player plays, and
    // playbackManager names a remote player as its current one while the queue is replaced.
    const remote = { name: 'Chromecast', id: 'chromecast', isLocalPlayer: false };
    for (const [label, opts] of [['another plugin\'s player', { other: true }], ['a remote player', { remote }], ['no player', { idle: true }]]) {
        const t = await repeatPage(['repeat-mode'], 'RepeatAll', opts), { w, pm } = t;
        const current = pm.getCurrentPlayer;
        await replay(t, tracks('a', 'b', 'c', 'd'), opts.remote && (() => { pm.getCurrentPlayer = () => remote; }), { other: opts.other });
        pm.getCurrentPlayer = current;
        check('repeat-mode: ' + label + ' current: left alone', pm.getRepeatMode() === 'RepeatNone' && appliedCount(w, 'repeat-mode') === 0 && !w.__webClientFixes.failed.length, w.__webClientFixes.failed.join());
    }
});
test('repeat-mode', async check => {
    const t = await repeatPage('f=&c=repeat-mode', 'RepeatAll'), { pm, posts } = t;
    await replay(t, tracks('a', 'b', 'c', 'd'));
    await wait(20);
    check('repeat-mode check: the mode turned off is the bug, and put back', checks(posts).join() === 'repeat-mode:bug' && pm.getRepeatMode() === 'RepeatAll', checks(posts).join());
    // A play that fails before the queue is replaced leaves no player current (Jellyfin cancels what played), so
    // the items are played once more before the play that tells.
    const kept = await repeatPage('f=&c=repeat-mode', 'RepeatAll', { keeps: true });
    await replay(kept, tracks('d', 'b'));
    await replay(kept, tracks('d', 'b'), null, { fail: true });
    await replay(kept, tracks('d', 'b'));
    await wait(20);
    check('repeat-mode check: no clean pass for other items, nor a play that didn\'t replace the queue', !checks(kept.posts).length, checks(kept.posts).join());
    await replay(kept, tracks('d', 'b'));
    await wait(20);
    check('repeat-mode check: the queue replaced with the same items, the mode kept: a clean pass', checks(kept.posts).join() === 'repeat-mode:clean' && kept.pm.getRepeatMode() === 'RepeatAll', checks(kept.posts).join());
});
test('repeat-mode', async check => {
    const t = await repeatPage('f=&w=repeat-mode', 'RepeatAll'), { w, pm, posts } = t;
    await replay(t, tracks('a', 'b', 'c', 'd'));
    await wait(20);
    check('repeat-mode watch: the bug reported, and the fix back on: the mode put back', checks(posts).join() === 'repeat-mode:bug' && pm.getRepeatMode() === 'RepeatAll' && modeOf(w, 'repeat-mode') === 'fix' && appliedCount(w, 'repeat-mode') === 1, checks(posts).join());
    const quiet = await repeatPage('f=&w=repeat-mode', 'RepeatAll');
    await replay(quiet, tracks('d', 'b'));
    await wait(20);
    check('repeat-mode watch: a play of other items: nothing reported, still watching', !checks(quiet.posts).length && modeOf(quiet.w, 'repeat-mode') === 'watch');
});
test('repeat-mode', async check => {
    // Review round 1: the queue's player is Jellyfin's, the play's another plugin's (DogEar's, for an audiobook's
    // file in a playlist): the player current at setPlaylist is still the old one (onPlaybackStarted makes the new
    // one current after it, playbackmanager.js 3366).
    const t = await repeatPage(['repeat-mode'], 'RepeatAll'), { w, pm } = t;
    await replay(t, tracks('a', 'b', 'c', 'd'), null, { other: true });
    check('repeat-mode: the queued items played again in another plugin\'s player: left alone', pm.getRepeatMode() === 'RepeatNone' && pm.getCurrentPlayer().id === 'otherplayer' && appliedCount(w, 'repeat-mode') === 0, pm.getRepeatMode());
    await replay(t, tracks('a', 'b', 'c', 'd'));
    pm.setRepeatMode('RepeatAll');
    await replay(t, tracks('a', 'b', 'c', 'd'));
    check('repeat-mode: ...then in Jellyfin\'s player again: kept', pm.getRepeatMode() === 'RepeatAll' && pm.getCurrentPlayer() === t.audio && appliedCount(w, 'repeat-mode') === 1, pm.getRepeatMode());
});
test('repeat-mode', async check => {
    // Fix round 1: a stream another plugin's player never started (a start that hung) is for other items: it says
    // nothing of this play. And a reload made while the item opens (a seek, an audio change: setSrcIntoPlayer puts
    // it on the player, playbackmanager.js 1806) is this play's stream in Jellyfin's player.
    const t = await repeatPage(['repeat-mode'], 'RepeatAll'), { w, pm, audio, other } = t;
    other.streamInfo = { item: { Id: 'book1' }, resetSubtitleOffset: true };
    await replay(t, tracks('a', 'b', 'c', 'd'));
    check('repeat-mode: another plugin\'s player holding a stream of other items that never started: kept', pm.getRepeatMode() === 'RepeatAll' && appliedCount(w, 'repeat-mode') === 1, pm.getRepeatMode());
    // changeStream's reload holds the item the player plays (currentItem: its stream's item, playbackmanager.js
    // 742-743, 1763)
    await replay(t, tracks('a', 'b', 'c', 'd'), () => { audio.streamInfo = Object.assign({}, audio.streamInfo, { resetSubtitleOffset: false }); });
    check('repeat-mode: a reload made while the item opens: kept', pm.getRepeatMode() === 'RepeatAll' && appliedCount(w, 'repeat-mode') === 2, pm.getRepeatMode());
    // Final round: such a stream of one of the items again (an audiobook's file in the playlist, its start hung
    // earlier) is still not this play's, whose stream holds the play's own item object (getItemOfMediaSource,
    // playbackmanager.js 2988-2991).
    other.streamInfo = { item: songItem('b'), resetSubtitleOffset: true };
    await replay(t, tracks('a', 'b', 'c', 'd'));
    check('repeat-mode: another plugin\'s player holding a hung stream of one of the items: kept', pm.getRepeatMode() === 'RepeatAll' && appliedCount(w, 'repeat-mode') === 3, pm.getRepeatMode());
    // Round 5: a play of another version of its item (mediaSourceId), into another plugin's player: left alone.
    // What the check needs built, each part asserted below:
    // - the stream that play makes holds a copy of the item, not the item (the other player asks the server about
    //   a song, as DogEar's does: without that a song gets no copy);
    // - Jellyfin's video player holds a stream that never started, of the very item the play starts with (the
    //   video player because it isn't current: a stop empties the current one).
    // So the fix has to know the copy for this play's stream, and must not take the hung one for it.
    const played = tracks('a', 'b', 'c', 'd');
    t.video.streamInfo = { item: played[2], resetSubtitleOffset: true }; // the very item the play starts with
    other.useServerPlaybackInfoForAudio = true;
    let hung = false;
    await replay(t, played, () => { hung = !!t.video.streamInfo && !t.video.streamInfo.started; }, { other: true, version: true });
    check('repeat-mode: a play of an item with versions into another plugin\'s player: left alone', pm.getRepeatMode() === 'RepeatNone' && appliedCount(w, 'repeat-mode') === 3 &&
        hung && other.streamInfo.item !== played[2] && other.streamInfo.item.Id === 'c', `${pm.getRepeatMode()} ${hung} ${other.streamInfo.item === played[2]}`);
    // The same in Jellyfin's own player (a film's other version: its stream holds a copy too): kept.
    const films = await repeatPage(['repeat-mode'], 'RepeatAll', { queue: [filmItem('movie')] }), film = filmItem('movie');
    await replay(films, [film], null, { version: true });
    check('repeat-mode: a play of an item with versions in Jellyfin\'s own player: kept', films.pm.getRepeatMode() === 'RepeatAll' && appliedCount(films.w, 'repeat-mode') === 1 && films.video.streamInfo.item !== film,
        `${films.pm.getRepeatMode()} ${films.video.streamInfo.item === film}`);
});
test('repeat-mode', async check => {
    // Round 6: a movie queued after its pre-roll (cinema mode), played again: the stream starts with the intro, which
    // has no playOptions (playbackmanager.js 2353, 2362, 1743).
    const intros = () => [filmItem('preroll')];
    const t = await repeatPage(['repeat-mode'], 'RepeatAll', { queue: [filmItem('movie')], intros }), { w, pm } = t;
    const queued = pm._playQueueManager.getPlaylist().map(i => i.Id).join();
    const before = t.starts();
    pm.play({ items: [filmItem('movie')] });
    await t.started(before);
    check('repeat-mode: the movie played again after its intro: Repeat kept', queued === 'preroll,movie' && pm.getRepeatMode() === 'RepeatAll' && appliedCount(w, 'repeat-mode') === 1, queued + ' ' + pm.getRepeatMode());
});
test('repeat-mode', async check => {
    // Review round 1: items with no Id (playTrailers' remote trailers: Name and Url) are not the same items. The
    // fake plays no item without an Id, so the queue is handed them as a play would: a film playing in Jellyfin's
    // video player, the queue holding trailers, the player given a trailer's stream, not started yet.
    const urls = (...names) => names.map(n => ({ Name: n, Url: 'https://example.org/' + n, MediaType: 'Video', Type: 'Trailer' }));
    const t = await repeatPage(['repeat-mode'], 'RepeatAll', { queue: [filmItem('film1')] }), { w, pm } = t;
    const queue = pm._playQueueManager, again = urls('y1', 'y2');
    queue._playlist = urls('x1', 'x2');
    t.video.streamInfo = { item: again[0], resetSubtitleOffset: true };
    queue.setPlaylist(again);
    check('repeat-mode: items with no Id: another list, Repeat off as Jellyfin has it', pm.getRepeatMode() === 'RepeatNone' && appliedCount(w, 'repeat-mode') === 0, pm.getRepeatMode());
});
test('repeat-mode', async check => {
    const t = await repeatPage([], 'RepeatAll'), { pm } = t;
    await replay(t, tracks('a', 'b', 'c', 'd'));
    check('repeat-mode: off: the queued album played again turns Repeat off (the bug the fix is for)', pm.getRepeatMode() === 'RepeatNone' && !pm._playQueueManager.setPlaylist.__wcfRepeat);
});
