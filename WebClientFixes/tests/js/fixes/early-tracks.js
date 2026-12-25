// ================================================================ early-tracks (not reported)
'use strict';
const {
    appliedCount, appliedDetails, checks, checksOf, EITHER, jellyfinPlayback, modeOf, test, turns, twoTracks, until
} = require('../shared');

// jellyfin-web 12.4's playbackManager and video player (jellyfinPlayback), the player registered once the fixes are
// there: Alpha plays with its second audio track and its burned-in subtitles (audio 2, subtitles 4: the tracks that
// play asked for, which onPlaybackStarted makes the player's), then Delta opens with its own (audio 1, no
// subtitles) and loads, and a change of quality is made on the player meanwhile: changeStream calls the player's
// getDeviceProfile and, as it answers, asks the server for the player's audio and subtitle tracks. asked: what
// that request asked for; atOpen: the player's tracks as Delta's first stream was handed to it.
// opts.first: Delta is the player's first item (no tracks before), opened with audio 2 and subtitles 4, as chosen
// on the item page; opts.same: Delta opens with Alpha's tracks; opts.picked: the change is an audio track picked
// (2); opts.set: a Jellyfin that gives the player Delta's tracks before the change (a stand-in: the test does);
// opts.late: the change made once Delta has started; opts.other: another plugin's player.
async function earlyTrackChanges(fixes, opts = {}) {
    const handed = [];
    let atOpen = null;
    const choices = player => [player.audioStreamIndex, player.subtitleStreamIndex, player.secondarySubtitleStreamIndex].join(' ');
    const t = await jellyfinPlayback(fixes, {
        profile: EITHER, registered: true, pm: { hold: ['changeInfo', 'stopEncoding'] },
        players: p => {
            const used = opts.other ? p.another('otherplayer', 'video') : p.video, play = used.play;
            used.play = function (streamInfo) {
                handed.push(streamInfo);
                atOpen = choices(used);
                return play.apply(this, arguments);
            };
            return opts.other ? [used] : [p.audio, used];
        }
    });
    const pm = t.pm, player = pm.getPlayers().find(p => p.canPlayMediaType('Video'));
    // the tracks the server plays an item with: those remembered or chosen for it
    const film = (id, audio, subtitles) => Object.assign(twoTracks(id), { DefaultAudioStreamIndex: audio, DefaultSubtitleStreamIndex: subtitles });
    if (!opts.first) {
        t.media.defaultDuration = 600;
        pm.play({ items: [film('alpha', 2, 4)] });
        await t.started(0);
    }
    t.media.defaultDuration = undefined;
    pm.play({ items: [opts.first || opts.same ? film('delta', 2, 4) : film('delta', 1, -1)] });
    await until(() => handed.some(streamInfo => streamInfo.item.Id === 'delta'), 30000);
    await turns();
    const first = handed[handed.length - 1], opened = atOpen, starts = t.starts();
    const plays = async () => {
        t.media.metadata(t.lastElement(), 600);
        await until(() => t.starts() > starts, 30000);
        await turns();
    };
    if (opts.set) { Object.assign(player, { audioStreamIndex: first.mediaSource.DefaultAudioStreamIndex, subtitleStreamIndex: first.mediaSource.DefaultSubtitleStreamIndex, secondarySubtitleStreamIndex: first.mediaSource.DefaultSecondarySubtitleStreamIndex }); }
    if (opts.late) { await plays(); }
    const requests = pm.playbackInfos.length;
    if (opts.picked) { pm.setAudioStreamIndex(2, player); } else { pm.setMaxStreamingBitrate({ maxBitrate: 3e6 }, player); }
    await turns();
    await t.answerChange();
    const asked = pm.playbackInfos.slice(requests).map(q => q.audioStreamIndex + ' ' + q.subtitleStreamIndex).join();
    if (!opts.late) { await plays(); }
    return Object.assign(t, { player, first, atOpen: opened, asked });
}
test('early-tracks', async check => {
    // A change as Delta opens after Alpha: fixed, it asks for Delta's tracks (Delta given them as its play began);
    // checking and watching, Jellyfin's tracks are the bug, put right before the change reads them; off, the change
    // asks for Alpha's (the bug the fix is for). The player's first item, its tracks chosen on the item page: the
    // change asks for them, not the server's defaults (none asked).
    const runs = await Promise.all([['f=early-tracks'], ['f=&c=early-tracks'], ['f=&w=early-tracks'], ['f='], ['f=early-tracks', { first: true }], ['f=', { first: true }], ['f=&c=early-tracks', { first: true }]].map(([f, o]) => earlyTrackChanges(f, o)));
    const [fixed, asked, watched, off, first, firstOff, firstAsked] = runs;
    check('early-tracks: a change as an item opens asks for its tracks, not the previous item\'s, counted once', fixed.asked === '1 -1' && appliedCount(fixed.w, 'early-tracks') === 1 &&
        /previous item's audio and subtitle tracks/.test(appliedDetails(fixed.w, 'early-tracks')[0]), `${fixed.asked} ${appliedCount(fixed.w, 'early-tracks')}`);
    check('early-tracks: ...given them as its play began (before onPlaybackStarted, which sets the same); checking and off, the player keeps the previous item\'s until then', fixed.atOpen === '1 -1 -1' && asked.atOpen === '2 4 -1' && off.atOpen === '2 4 -1',
        `${fixed.atOpen} | ${asked.atOpen} | ${off.atOpen}`);
    check('early-tracks check: the bug, once, and the change asks for the item\'s tracks', checksOf(asked) === 'early-tracks:bug' && asked.asked === '1 -1' && appliedCount(asked.w, 'early-tracks') === 1, `${checks(asked.posts)} ${asked.asked}`);
    check('early-tracks watch: the bug reported, the fix back on, and that change put right', checksOf(watched) === 'early-tracks:bug' && watched.asked === '1 -1' && modeOf(watched.w, 'early-tracks') === 'fix', `${checks(watched.posts)} ${watched.asked}`);
    check('early-tracks: off: the change asks for the previous item\'s tracks (the bug the fix is for)', off.asked === '2 4' && !checks(off.posts).length, off.asked);
    check('early-tracks: the player\'s first item: the change asks for the tracks chosen for it, not none', first.asked === '2 4' && firstOff.asked === 'undefined undefined', `${first.asked} | ${firstOff.asked}`);
    // no item has started on the player yet: its play and getDeviceProfile were wrapped as it was registered
    check('early-tracks check: the player\'s first item: the bug, and the change asks for its tracks', checksOf(firstAsked) === 'early-tracks:bug' && firstAsked.asked === '2 4', `${checksOf(firstAsked)} ${firstAsked.asked}`);
});
test('early-tracks', async check => {
    // Left alone: the same tracks on both items; a track picked as it loads (the change given it, the subtitles the
    // item's); a change once it has started; another plugin's player. Checking, Jellyfin setting the item's tracks
    // before the change: a clean pass.
    const runs = await Promise.all([['f=&c=early-tracks', { same: true }], ['f=early-tracks', { picked: true }], ['f=&c=early-tracks', { late: true }], ['f=early-tracks', { other: true }],
        ['f=&c=early-tracks', { set: true }]].map(([f, o]) => earlyTrackChanges(f, o)));
    const [same, picked, late, other, set] = runs;
    check('early-tracks: the same tracks on both items, or a change once the item has started: nothing counted or judged', [same, late].every(t => !appliedCount(t.w, 'early-tracks') && !checks(t.posts).length) && same.asked === '2 4' && late.asked === '1 -1',
        [same, late].map(t => `${t.asked} ${checks(t.posts)}`).join(' | '));
    check('early-tracks: a track picked as the item loads: the change asks for it, with the item\'s subtitles', picked.asked === '2 -1', picked.asked);
    check('early-tracks: another plugin\'s player: its play and getDeviceProfile left as they are', !Object.prototype.hasOwnProperty.call(other.player, '__wcfTracksPlay') && other.asked === '2 4' && !appliedCount(other.w, 'early-tracks'), other.asked);
    check('early-tracks check: Jellyfin giving the item its tracks before the change: a clean pass, nothing counted', checksOf(set) === 'early-tracks:clean' && set.asked === '1 -1' && !appliedCount(set.w, 'early-tracks'), checksOf(set));
});
