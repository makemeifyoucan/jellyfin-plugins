// ================================================================ stream-early (not reported)
'use strict';
const {
    appliedCount, appliedDetails, checks, checksOf, EITHER, elementTurns, jellyfinEvents, jellyfinPlayback, modeOf,
    setup, sleep, test, throws, turns, twoTracks, until
} = require('../shared');

// jellyfin-web 12.4's playbackManager and video player (jellyfinPlayback) with a film whose first stream plays
// directly and loads until firstPlays(), and a change of audio track (opts.bitrate: of quality, asking for no
// track) made before then, which the server answers with a transcode: setSrcIntoPlayer makes the change's stream
// the player's and hands it to the player, whose new source ends the first play; that play's answer then has
// onPlaybackStarted put the first stream back, with its media source's default tracks. changePlays(): the change's
// stream plays. seen: the player's stream at each playbackstart, as a listener of Jellyfin's sees it; asked: the
// tracks and bitrate on the player as the change was handed to it; tracks(): those it has now.
// opts.registered: the player registered once the fixes are there, so that its play is wrapped from the first item
// on (else it has been playbackManager's from the start). opts.hlsLate: a browser playing HLS through hls.js, which
// the video player loads before the change has its source, the first stream playing meanwhile. opts.firstLast: the
// first stream's source set after the change's (its play held back). opts.kept: a Jellyfin that keeps the change
// (a stand-in: the player refuses the first stream over a reload of the same item). opts.other: another plugin's
// player. opts.noChange: no change made. opts.before: the film before still has a change on its way as this one
// starts, which then reaches the player.
async function earlyChange(fixes, opts = {}) {
    const handed = [], seen = [];
    let heldBack = null, asked = null;
    const choices = player => `${player.audioStreamIndex} ${player.subtitleStreamIndex} ${player.maxStreamingBitrate}`;
    const t = await jellyfinPlayback(fixes, {
        profile: EITHER, hls: opts.hlsLate, registered: opts.registered, pm: { hold: ['changeInfo', 'stopEncoding'] },
        players: p => {
            const used = opts.other ? p.another('otherplayer', 'video') : p.video, play = used.play;
            used.play = function (streamInfo) {
                handed.push(streamInfo);
                if (streamInfo.resetSubtitleOffset === false) { asked = choices(used); }
                if (opts.firstLast && handed.length === 1) {
                    return new Promise(resolve => { heldBack = () => resolve(play.call(used, streamInfo)); });
                }
                return play.apply(this, arguments);
            };
            if (opts.kept) {
                let stream = null;
                Object.defineProperty(used, 'streamInfo', { configurable: true, get: () => stream, set: v => {
                    if (!(stream && v && stream.resetSubtitleOffset === false && v.resetSubtitleOffset !== false && v.item.Id === stream.item.Id)) { stream = v; }
                } });
            }
            return opts.other ? [used] : [p.audio, used];
        }
    });
    const pm = t.pm, player = pm.getPlayers().find(p => p.canPlayMediaType('Video'));
    t.media.defaultDuration = undefined;
    t.w.Events.on(player, 'playbackstart', () => seen.push(player.streamInfo));
    const answered = t.answerChange, element = t.lastElement;
    // the change: the film's other audio track; opts.subtitles: its subtitles to burn in; opts.bitrate: a lower quality
    const ask = () => {
        if (opts.bitrate) { pm.setMaxStreamingBitrate({ maxBitrate: 3e6 }, player); } else if (opts.subtitles) { pm.setSubtitleStreamIndex(4, player); } else { pm.setAudioStreamIndex(2, player); }
    };
    if (opts.before) {
        t.media.defaultDuration = 600;
        pm.play({ items: [twoTracks('film0')] });
        await t.started(0);
        t.media.defaultDuration = undefined;
        pm.setAudioStreamIndex(2, player);
        await turns();
    }
    pm.play({ items: [twoTracks('film1')] });
    await until(() => handed.some(streamInfo => streamInfo.item.Id === 'film1'), 30000);
    await turns();
    const first = handed[handed.length - 1];
    if (opts.hlsLate) {
        // the first stream's 'playing' is the fake element's third timer from here: the change is handed to the player
        // a timer before it, so hls.js (a timer's turn to load) has the change's source after the first stream started
        t.media.metadata(element(), 600);
        ask();
        for (let i = 0; i < 2; i++) { await sleep(0); }
        await answered();
    } else if (!opts.noChange) {
        if (!opts.before) { ask(); }
        await turns();
        await answered();
    }
    if (heldBack) { heldBack(); await turns(); }
    if (opts.noChange || opts.firstLast) { t.media.metadata(element(), 600); }
    await until(() => seen.length, 30000);
    await turns();
    const change = handed.find(streamInfo => streamInfo.resetSubtitleOffset === false) || null;
    const changePlays = async () => {
        t.manifests();
        t.media.metadata(element(), 600);
        await elementTurns();
    };
    return Object.assign(t, { player, first, change, seen, changePlays, asked: () => asked, tracks: () => choices(player) });
}
test('stream-early', async check => {
    // A fix failing on a player as pluginManager registers it (here a player whose id can't be read): the player as
    // Jellyfin has it, nothing thrown, the failure listed.
    const s = await setup(['stream-early'], { events: jellyfinEvents() });
    const ev = s.w.Events, pluginManager = {};
    ev.on(pluginManager, 'registered', (e, plugin) => { plugin.isLocalPlayer = true; });
    const player = { get id() { throw new Error('no id'); } };
    const threw = throws(() => ev.trigger(pluginManager, 'registered', [player]));
    const failed = s.w.__webClientFixes.failed;
    check('stream-early: a fix failing on a player as it is registered: Jellyfin\'s listener had it, nothing thrown, the failure listed', !threw && player.isLocalPlayer === true && failed.includes('could not hook the event registered: no id'), threw + ' ' + failed.join(' | '));
});
test('stream-early', async check => {
    // Two fixes stepping into a player as it is registered, the later one's step (stream-early's) failing after it
    // handed on (a player refusing its mark): the other (early-tracks) still steps in, nothing thrown, it's listed.
    const s = await setup(['stream-early', 'early-tracks'], { events: jellyfinEvents() });
    const ev = s.w.Events, pluginManager = {};
    ev.on(pluginManager, 'registered', (e, plugin) => { plugin.isLocalPlayer = true; });
    const player = { id: 'htmlaudioplayer', play() { return Promise.resolve(); }, getDeviceProfile() {} };
    Object.defineProperty(player, '__wcfEarlyPlay', { get: () => undefined, set() { throw new Error('refused'); } });
    const threw = throws(() => ev.trigger(pluginManager, 'registered', [player]));
    const failed = s.w.__webClientFixes.failed;
    check('stream-early: one fix failing on a player as it is registered: the other still steps in, Jellyfin\'s listener had it, nothing thrown, the failure listed', !threw && player.isLocalPlayer === true && player.__wcfTracksPlay === true && failed.includes('could not hook the event registered: refused'), threw + ' ' + player.__wcfTracksPlay + ' ' + failed.join(' | '));
});
test('stream-early', async check => {
    const runs = await Promise.all(['f=stream-early', 'f=&c=stream-early', 'f=&w=stream-early', 'f='].map(f => earlyChange(f)));
    const [fixed, asked, watched, off] = runs;
    check('stream-early: the first stream put back over a change that plays: the change made the player\'s stream again, before Jellyfin\'s listeners', [fixed, asked].every(t => t.change && t.player.streamInfo === t.change && t.seen[0] === t.change),
        [fixed, asked].map(t => `${t.player.streamInfo.playMethod} ${t.seen[0] && t.seen[0].playMethod}`).join(' | '));
    check('stream-early: ...with the start stamped on the first stream, counted once', fixed.first.playbackStartTimeTicks > 0 && fixed.change.playbackStartTimeTicks === fixed.first.playbackStartTimeTicks && appliedCount(fixed.w, 'stream-early') === 1 &&
        /Transcode, not the first stream's DirectPlay/.test(appliedDetails(fixed.w, 'stream-early')[0]), appliedDetails(fixed.w, 'stream-early').join());
    check('stream-early check: ...the bug', checksOf(asked) === 'stream-early:bug', checksOf(asked));
    check('stream-early watch: the bug reported, and the fix back on (repaired)', checksOf(watched) === 'stream-early:bug' && watched.player.streamInfo === watched.change && modeOf(watched.w, 'stream-early') === 'fix',
        checksOf(watched));
    check('stream-early: off: Jellyfin goes back to the first stream (the bug the fix is for)', off.change && off.player.streamInfo === off.first && off.seen[0] === off.first);
});
test('stream-early', async check => {
    // A Jellyfin that keeps the change: a clean pass. The first stream's source set last (its player waited longer for
    // it): the first stream plays, and Jellyfin's books are right. A reload of another item; another plugin's player;
    // an item's first play with no change: all left as Jellyfin has them, nothing counted or judged.
    const runs = await Promise.all([{ kept: true }, { firstLast: true }, { before: true }, { other: true }, { noChange: true }].map(o => earlyChange('f=&c=stream-early', o)));
    const [kept, firstLast, otherItem, other, noChange] = runs;
    check('stream-early check: Jellyfin keeping the change: a clean pass', kept.change && kept.player.streamInfo === kept.change && checksOf(kept) === 'stream-early:clean' && !appliedCount(kept.w, 'stream-early'), checksOf(kept));
    check('stream-early: the first stream\'s source set last: the first stream left as the player\'s, nothing judged', firstLast.change && firstLast.player.currentSrc().indexOf(firstLast.first.url) === 0 && firstLast.player.streamInfo === firstLast.first && !checks(firstLast.posts).length && !appliedCount(firstLast.w, 'stream-early'), checksOf(firstLast));
    check('stream-early: a reload of another item, another plugin\'s player, or an item\'s first play with no change: left alone', otherItem.change.item.Id === 'film0' && other.change && !noChange.change && [otherItem, other, noChange].every(t => t.player.streamInfo === t.first && !checks(t.posts).length && !appliedCount(t.w, 'stream-early')),
        [otherItem, other, noChange].map(t => `${t.player.streamInfo === t.first} ${t.change && t.change.item.Id} ${checksOf(t)}`).join(' | '));
});
test('stream-early', async check => {
    // The player registered once the fixes are there (its play wrapped from the first item on): the change's tracks
    // and bitrate kept with its stream. Its source set after the first stream started (hls.js loading): left at
    // playbackstart, the change made the player's stream as it plays, before Jellyfin's progress report. Another
    // plugin's player registered: its play left alone.
    const runs = await Promise.all([['f=stream-early', {}], ['f=&c=stream-early', { hlsLate: true, subtitles: true }], ['f=', { hlsLate: true }],
        ['f=stream-early', { other: true }], ['f=stream-early', { bitrate: true }], ['f=stream-early', { subtitles: true }]].map(([f, o]) => earlyChange(f, Object.assign({ registered: true }, o))));
    const [fixed, late, off, other, unasked, subs] = runs;
    // a change of subtitles (burned in) reached the player as asked: its audio track unset then, Jellyfin's default after
    const burnedIn = t => /^undefined 4 /.test(t.asked()) && t.player.subtitleStreamIndex === 4;
    const atStart = runs.map(t => t.player.streamInfo);
    for (const t of runs) { await t.changePlays(); }
    // what Jellyfin reported as the change played: the play method of the player's stream then
    const reported = t => t.pm.reports.filter(r => r.kind === 'progress').map(r => r.PlayMethod).pop();
    check('stream-early: registered: the change made the player\'s stream with the tracks and bitrate it asked for', atStart[0] === fixed.change && fixed.player.streamInfo === fixed.change && fixed.tracks() === fixed.asked() && fixed.player.audioStreamIndex === 2 && appliedCount(fixed.w, 'stream-early') === 1 &&
        subs.player.streamInfo === subs.change && burnedIn(subs),
        `${fixed.player.streamInfo.playMethod} ${fixed.asked()} > ${fixed.tracks()} | ${subs.asked()} > ${subs.tracks()}`);
    check('stream-early: the change\'s source set after the first stream started: left at playbackstart, then the change made the player\'s stream as it played, before the progress report', late.seen[0] === late.first && atStart[1] === late.first && late.player.streamInfo === late.change && burnedIn(late) && reported(late) === 'Transcode',
        `${atStart[1].playMethod} ${late.player.streamInfo.playMethod} ${late.asked()} > ${late.tracks()} ${reported(late)}`);
    check('stream-early check: ...the bug, once', checksOf(late) === 'stream-early:bug', checksOf(late));
    check('stream-early: off: the first stream and its default tracks kept over the change that plays (the bug the fix is for)', off.player.streamInfo === off.first && off.player.audioStreamIndex === 1 && reported(off) === 'DirectPlay', `${off.asked()} > ${off.tracks()} ${reported(off)}`);
    check('stream-early: a change that asked for no tracks: the defaults Jellyfin set kept, its bitrate put back', unasked.player.streamInfo === unasked.change && unasked.player.audioStreamIndex === 1 && unasked.player.maxStreamingBitrate === 3e6, `${unasked.asked()} > ${unasked.tracks()}`);
    check('stream-early: another plugin\'s player: its play left as it is', !Object.prototype.hasOwnProperty.call(other.player, '__wcfEarlyPlay') && other.player.streamInfo === other.first && !appliedCount(other.w, 'stream-early'));
});
