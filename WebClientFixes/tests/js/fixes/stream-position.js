// ================================================================ stream-position (#8725)
'use strict';
const {
    appliedCount, AT_826, audioTrack, bitrate, checks, checksOf, logDetail, settle, streamChanges, test, transcoded,
    turns, until, wait
} = require('../shared');

const PLAYED_ON = AT_826 / 10000 + 20000; // the player's time, in ms, 20 s on from the kept position
const subtitles = (t, index) => t.change(() => t.pm.setSubtitleStreamIndex(index));
test('stream-position', async check => {
    const t = await streamChanges(['stream-position']);
    await bitrate(t);
    await t.reload();
    await audioTrack(t);
    check('0.15 stream-position: a second change while the new stream loads reloads at 8:26, not 0:00', t.reads().length === 2 && t.reads()[0] === AT_826 && t.reads()[1] === AT_826, t.reads().join());
    await t.reload(); // counted once the change's stream is there
    check('0.15 stream-position: counted, with what Jellyfin read', appliedCount(t.w, 'stream-position') === 1 && /kept 8:26 \(Jellyfin read 0:00\)/.test(logDetail(t.w, 0)), t.w.__webClientFixes.log.map(l => l.detail).join());
    await subtitles(t, 4);
    check('0.15 stream-position: and a third', t.reads()[2] === AT_826, t.reads().join());
    await t.reload(); // the third change's reload
    await t.plays(); // the new stream, from the kept position
    const position = t.position();
    t.media.advance(t.elem, 20); // on from the kept position, which the player's own time now tells apart
    check('0.15 stream-position: once the last reload plays, the player\'s own time again', t.player.currentTime() === PLAYED_ON && t.ownTime() === PLAYED_ON && position === AT_826, `${t.player.currentTime()} ${position}`);
});
test('stream-position', async check => {
    // Another script wrapping the player's currentTime while a reload runs (after this fix's wrapper went on).
    const t = await streamChanges(['stream-position']);
    await bitrate(t);
    await t.reload();
    await audioTrack(t);
    const under = t.player.currentTime;
    let heard = 0;
    const theirs = function () { heard++; return under.apply(this, arguments); };
    t.player.currentTime = theirs;
    await t.reload();
    await t.plays();
    t.media.advance(t.elem, 20); // on from the kept position, which the player's own time now tells apart
    heard = 0;
    const time = t.player.currentTime();
    check('stream-position: a wrapper put over the player\'s currentTime during a reload stays once it plays, reading the player\'s own time', t.reads()[1] === AT_826 && t.player.currentTime === theirs && time === PLAYED_ON && t.ownTime() === PLAYED_ON && heard > 0, `${t.reads()} ${time} ${heard}`);
});
test('stream-position', async check => {
    // A transcode that isn't HLS, begun at 5:00: its offset is where it starts, and the new stream's is where the
    // change was made, so with the element back at 0 Jellyfin's own reading is right.
    const t = await streamChanges(['stream-position'], { http: true, start: 3000000000 });
    await bitrate(t);
    await t.reload();
    await bitrate(t);
    check('0.15 stream-position: a stream that isn\'t HLS, begun at 5:00: Jellyfin reads 8:26 itself during the reload, untouched', t.reads()[1] === AT_826 && !appliedCount(t.w, 'stream-position'), t.reads().join());
});
test('stream-position', async check => {
    const t = await streamChanges(['stream-position']);
    await bitrate(t);
    await audioTrack(t); // before the reload began: Jellyfin's position is still right
    check('0.15 stream-position: two changes before the reload starts: Jellyfin\'s own position, untouched', t.reads()[1] === AT_826 && !appliedCount(t.w, 'stream-position'));
});
test('stream-position', async check => {
    const t = await streamChanges([]);
    await bitrate(t);
    await t.reload();
    await audioTrack(t);
    check('0.15 stream-position: off: the second change reloads at 0:00 (the bug the fix is for)', t.reads()[1] === 0, t.reads().join());
});
test('stream-position', async check => {
    // Another plugin's player, with a video element of its own, changing its stream again while that reloads: left to
    // Jellyfin (0:00, as the bug has it), nothing kept, answered, counted or judged.
    const runs = await Promise.all(['f=stream-position', 'f=&c=stream-position'].map(f => streamChanges(f, { other: true })));
    for (const t of runs) {
        await bitrate(t);
        await t.reload();
        await audioTrack(t);
    }
    await wait(30);
    check('stream-position: another plugin\'s player: its second change during the reload read as Jellyfin reads it, nothing done or told', runs.every(t => t.reads().join() === AT_826 + ',0' && !Object.prototype.hasOwnProperty.call(t.player, 'currentTime') && !appliedCount(t.w, 'stream-position') && !checks(t.posts).length), runs.map(t => t.reads().join() + ' ' + checksOf(t)).join(' | '));
});
test('stream-position', async check => {
    // Another plugin's video element starting to load while a change of Jellyfin's video player waits for its reload:
    // not that reload (Jellyfin's element plays on), so a second change is Jellyfin's as it is, and says nothing.
    const t = await streamChanges('f=&c=stream-position');
    await bitrate(t);
    const theirs = t.doc.body.appendChild(t.doc.createElement('video'));
    theirs.className = 'otherPlayerVideo';
    theirs.dispatchEvent(new t.w.Event('loadstart'));
    await audioTrack(t);
    await wait(30);
    check('stream-position check: another plugin\'s video loading isn\'t Jellyfin\'s reload: nothing judged', t.reads().join() === AT_826 + ',' + AT_826 && !checks(t.posts).length && !appliedCount(t.w, 'stream-position'), checksOf(t));
});
test('stream-position', async check => {
    // A film of 10:00 at 9:20: Forward (30 s) three times while the first press's part is awaited, then Rewind (10 s).
    const t = await streamChanges('f=stream-position');
    t.media.advance(t.elem, 54);
    hangs(t, () => { for (let i = 0; i < 3; i++) { t.pm.seekRelative(300000000, t.player); } t.pm.seekRelative(-100000000, t.player); });
    check('stream-position: Forward pressed past the end while a seek is awaited, then Rewind: 10 s before the end', t.pm.nativeSeeks.slice(-1)[0] === 5900000000, t.pm.nativeSeeks.join());
});
test('stream-position', async check => {
    // The first change made while the film's first stream loads, opened at 5:00: Jellyfin reads 0:00.
    const opened = async (f, start = 3000000000) => { const t = await streamChanges(f, { loading: true, start }); await t.change(() => t.pm.setMaxStreamingBitrate({ maxBitrate: 3e6 }, t.player)); return t; };
    const [on, off, checked, beginning] = await Promise.all([opened('f=stream-position'), opened('f='), opened('f=&c=stream-position'), opened('f=&c=stream-position', 0)]);
    for (const t of [on, off, checked, beginning]) { await t.reload(); }
    await on.plays();
    on.media.advance(on.elem, 20);
    check('stream-position: a change while a film opened at 5:00 first loads: the new stream starts at 5:00, counted', on.reads().join() === '3000000000' && appliedCount(on.w, 'stream-position') === 1, on.reads().join());
    check('stream-position: ...once it plays, the player\'s own time again', on.player.currentTime() === on.ownTime() && on.ownTime() === 320000, `${on.player.currentTime()} ${on.ownTime()}`);
    check('stream-position: ...off: at 0:00 (the bug)', off.reads().join() === '0', off.reads().join());
    check('stream-position: ...checking: the bug, and at 5:00', checked.reads().join() === '3000000000' && checksOf(checked) === 'stream-position:bug', `${checked.reads()} ${checksOf(checked)}`);
    check('stream-position: ...a film opened at its beginning: at 0:00, nothing counted or judged', beginning.reads().join() === '0' && !appliedCount(beginning.w, 'stream-position') && !checksOf(beginning), `${beginning.reads()} ${checksOf(beginning)}`);
});
test('stream-position', async check => {
    // 0:00 sought as the film first loads (opened at 5:00), or as a change's stream loads (at 8:26), and then its quality
    // changed: from 0:00, as the user asked. And a text subtitle picked as it first loads: nothing is reloaded.
    const [first, again, text] = await Promise.all([{ loading: true, start: 3000000000 }, {}, { loading: true, start: 3000000000 }].map(o => streamChanges('f=&c=stream-position', o)));
    await bitrate(again); await again.reload();
    for (const t of [first, again]) {
        t.pm.seek(0, t.player);
        await t.change(() => t.pm.setMaxStreamingBitrate({ maxBitrate: 3e6 }, t.player));
        await t.reload();
    }
    await text.change(() => text.pm.setSubtitleStreamIndex(3, text.player));
    await wait(30);
    check('stream-position: 0:00 sought while a film opened at 5:00 loads, then a change: at 0:00, nothing counted or judged', first.reads().join() === '0' && !appliedCount(first.w, 'stream-position') && !checksOf(first), `${first.reads()} ${checksOf(first)}`);
    check('stream-position: ...while a change\'s stream loads, then another change: the same', again.reads().join() === `${AT_826},0` && !appliedCount(again.w, 'stream-position') && !checksOf(again), `${again.reads()} ${checksOf(again)}`);
    check('stream-position: a text subtitle picked while a film first loads: nothing reloaded, counted or judged', !text.reads().length && !appliedCount(text.w, 'stream-position') && !checksOf(text), `${text.reads()} ${checksOf(text)}`);
});
test('stream-position', async check => {
    // A converted film whose pieces fail: hls.js gives up, which leaves the element empty at 0:00, and the quality is
    // changed: from 8:26 too.
    const [on, off] = await Promise.all(['f=stream-position', 'f='].map(async f => {
        const t = await streamChanges(f, { hls: true });
        await t.position();
        await t.givesUp();
        await bitrate(t);
        return t;
    }));
    check('stream-position: a converted film\'s pieces failing, then its quality changed: at 8:26; off, at 0:00', on.reads().slice(-1)[0] === AT_826 && off.reads().slice(-1)[0] === 0, `${on.reads()} | ${off.reads()}`);
});
// A seek whose part of the film is still awaited: the element is at the place sought to, and says no more.
const hangs = (t, seek) => {
    let time = t.elem.currentTime;
    Object.defineProperty(t.elem, 'seeking', { get: () => true });
    Object.defineProperty(t.elem, 'currentTime', { get: () => time, set(v) { time = v; } });
    seek();
};
test('stream-position', async check => {
    // The player gives the time before the seek until its part is there (htmlVideoPlayer/plugin.js 1987): the quality
    // lowered because it hangs, or hls.js giving up on it, the film goes on where it was sought to.
    const [sought, off, failed] = await Promise.all(['f=stream-position', 'f=', 'f=stream-position'].map(f => streamChanges(f, { hls: true })));
    for (const t of [sought, off, failed]) { hangs(t, () => t.pm.seek(5400000000, t.player)); }
    await bitrate(sought); await sought.reload();
    await bitrate(off);
    await failed.change(() => failed.w.Events.trigger(failed.player, 'error', [{ type: 'SERVER_ERROR' }]));
    check('stream-position: a film sought to 9:00, its quality changed while that hangs: from 9:00, counted; off, from 8:26', sought.reads().join() === '5400000000' && appliedCount(sought.w, 'stream-position') === 1 && off.reads().join() === String(AT_826), `${sought.reads()} ${appliedCount(sought.w, 'stream-position')} | ${off.reads()}`);
    check('stream-position: ...its stream failing meanwhile: Jellyfin\'s retry from 9:00', failed.reads().join() === '5400000000', failed.reads().join());
});
test('stream-position', async check => {
    // Skips of 30 s while a change's stream loads (HLS: the element is asked), and while a film opened at 5:00 first loads.
    const skips = async (f, o) => { const t = await streamChanges(f, o); if (!o.loading) { await bitrate(t); await t.reload(); } t.pm.seekRelative(300000000, t.player); t.pm.seekRelative(300000000, t.player); await settle(); return t.pm.nativeSeeks.join(); };
    const [change, first, off] = await Promise.all([skips('f=stream-position', {}), skips('f=stream-position', { loading: true, start: 3000000000 }), skips('f=', {})]);
    check('stream-position: two skips of 30 s while a change\'s stream loads: to 9:26; off, to 1:00', change === '5360000000,5660000000' && off === '300000000,600000000', `${change} | ${off}`);
    check('stream-position: ...while a film opened at 5:00 first loads: to 6:00', first === '3300000000,3600000000', first);
});
test('stream-position', async check => {
    // Rewind (10 s, Jellyfin's default) pressed three times while the first press's part is awaited; and in a film
    // converted anew by each seek (not HLS), before the server answers the first, begun 5 s before.
    const press = t => { for (let i = 0; i < 3; i++) { t.pm.seekRelative(-100000000, t.player); } };
    const [hls, http, off] = await Promise.all([['f=stream-position'], ['f=stream-position', { http: true, start: AT_826 - 50000000 }], ['f=']].map(a => streamChanges(...a)));
    hangs(hls, () => press(hls)); press(http); await settle(); hangs(off, () => press(off));
    check('stream-position: Rewind pressed three times while the first press\'s part is awaited: 30 s back; off, 10 s', hls.pm.nativeSeeks.join() === '4960000000,4860000000,4760000000' && off.pm.nativeSeeks.join() === '4960000000,4960000000,4960000000', `${hls.pm.nativeSeeks} | ${off.pm.nativeSeeks}`);
    check('stream-position: ...each press having the film converted anew, from before its stream\'s start: the same', http.reads().join() === '4960000000,4860000000,4760000000', http.reads().join());
    // The server never answers: 30 s later the film's own time counts again.
    await wait(31000); http.media.advance(http.elem, 20); await http.position();
    check('stream-position: ...the server never answering: after 30 s the player\'s own time again', http.player.currentTime() === http.ownTime(), `${http.player.currentTime()} ${http.ownTime()}`);
});
// The quality changed at 8:26, before() then and during() as the new stream loads, which starts at 8:26 whatever was sought
// since (hls.js's start). Answers where it was told to start, and the seeks made once it plays.
async function restarted(f, { before, during, live }) {
    const t = await streamChanges(f, { hls: true });
    if (live) { t.pm.currentItem(t.player).Type = 'TvChannel'; }
    await bitrate(t);
    if (before) { before(t); await settle(); t.position(); }
    await t.reload();
    if (during) { during(t); await settle(); }
    const seeks = t.pm.nativeSeeks.length, el = t.doc.querySelector('video'), start = t.player.streamInfo.playerStartPositionTicks;
    const read = t.pm.getPlayerState; // read twice each time: on a busy page a second read comes before any timer
    t.pm.getPlayerState = function () { read.apply(this, arguments); return read.apply(this, arguments); };
    t.manifests(); await t.plays(); el.currentTime = AT_826 / 10000000; await turns();
    t.media.advance(el, 1); await settle(); await wait(10);
    return { start, again: t.pm.nativeSeeks.slice(seeks).join(), counted: appliedCount(t.w, 'stream-position') };
}
const NINE = 5400000000, toNine = t => { t.pm.seek(NINE, t.player); };
test('stream-position', async check => {
    const runs = [['f=stream-position', { during: toNine }], ['f=', { during: toNine }], ['f=stream-position', { during: toNine, live: true }], ['f=stream-position', { during: t => { t.pm.seekRelative(100000000, t.player); } }]];
    const [on, off, live, skip] = await Promise.all(runs.map(a => restarted(...a)));
    check('stream-position: a seek to 9:00 while a stream loads that starts at 8:26 all the same: made again once it plays, counted', on.again === String(NINE) && on.counted === 1, `${on.again} ${on.counted}`);
    check('stream-position: ...off: lost (Jellyfin\'s bug); a Live TV channel: left to Jellyfin', off.again === '' && live.again === '', `${off.again} | ${live.again}`);
    check('stream-position: ...a skip of 10 s: the same', skip.again === '5160000000', skip.again);
});
test('stream-position', async check => {
    // 9:00 sought at once after the change was asked for, the film playing there before the server has answered it. And
    // the film 5 s on by then: as Jellyfin has it.
    const runs = [['f=stream-position', { before: toNine }], ['f=', { before: toNine }], ['f=stream-position', { before: t => { t.media.advance(t.elem, 5); } }]];
    runs.push(['f=stream-position', { before: t => { t.pm.pause(t.player); t.pm.seekRelative(-100000000, t.player); } }]);
    const [on, off, played, rewound] = await Promise.all(runs.map(a => restarted(...a)));
    check('stream-position: ...paused, Rewind (10 s) pressed then: it starts at 8:16', rewound.start === AT_826 - 100000000, String(rewound.start));
    check('stream-position: 9:00 sought after a change was asked for: the new stream starts there, counted; off, at 8:26', on.start === NINE && on.counted === 1 && off.start === AT_826, `${on.start} ${on.counted} | ${off.start}`);
    check('stream-position: ...a film 5 s on by then: as Jellyfin has it', played.start === AT_826 && played.again === '' && !played.counted, `${played.start} ${played.again}`);
});
const back5 = t => { t.pm.seekRelative(-50000000, t.player); };
test('stream-position', async check => {
    // Short skips, each made after Jellyfin read where a change's stream is to start: Rewind (5 s) as that stream loads,
    // the quality then changed again; and as a film opened at 5:00 loads, its sound just changed.
    const twice = await restarted('f=stream-position', { during: t => { back5(t); t.pm.setMaxStreamingBitrate({ maxBitrate: 2e6 }); } });
    const first = await streamChanges('f=stream-position', { hls: true, loading: true, start: 3000000000 }), el = first.elem;
    await first.change(() => first.pm.setAudioStreamIndex(2, first.player)); back5(first); await settle();
    first.manifests(); await first.plays(); await turns(); await settle(); await wait(10);
    await first.reload();
    const start = first.player.streamInfo.playerStartPositionTicks;
    check('stream-position: Rewind (5 s) as a change\'s stream loads, then another change: at 8:21', twice.again === String(AT_826 - 50000000), twice.again);
    check('stream-position: ...as a film opened at 5:00 loads, its sound just changed: the new stream starts at 4:55', start === 2950000000, String(start));
});
test('stream-position', async check => {
    // 9:00 sought before Jellyfin reads the time for a change, the film 3 s on as the server answers: as Jellyfin has it.
    const t = await streamChanges('f=stream-position', { hls: true });
    await t.change(() => { t.pm.setMaxStreamingBitrate({ maxBitrate: 3e6 }); toNine(t); });
    await settle(); t.media.advance(t.elem, 3); t.position(); await t.reload();
    check('stream-position: a seek Jellyfin knew of as it asked for a change, the film 3 s on by then: its start left as it is', t.player.streamInfo.playerStartPositionTicks === NINE && !/went on from/.test(JSON.stringify(t.w.__webClientFixes.log)), `${t.reads()} ${t.player.streamInfo.playerStartPositionTicks}`);
});
test('stream-position', async check => {
    // The longer version of a film of 9:00 plays: 9:20 sought, its quality lowered while that hangs.
    const t = await streamChanges('f=stream-position', { hls: true });
    t.player.streamInfo.item.RunTimeTicks = NINE;
    hangs(t, () => t.pm.seek(5600000000, t.player)); await bitrate(t);
    check('stream-position: a place past the end of the film\'s main version, a longer one playing: kept', t.reads().join() === '5600000000', t.reads().join());
});
test('stream-position', async check => {
    // The change's stream, first seen away from 9:00, is taken off the player before it is sent there, and put back.
    const t = await streamChanges('f=stream-position', { hls: true }), el = t.elem;
    await bitrate(t); await t.reload(); toNine(t); await settle();
    const stream = t.player.streamInfo, before = t.pm.nativeSeeks.length;
    t.manifests(); await t.plays(); el.currentTime = AT_826 / 10000000; t.position();
    t.player.streamInfo = Object.assign({}, stream, { item: transcoded('film2'), __wcfNotes: null }); await wait(10);
    t.player.streamInfo = stream; await turns(); t.media.advance(el, 1); await settle(); await wait(10);
    const again = t.pm.nativeSeeks.slice(before).join(); t.media.advance(el, 20); t.position();
    check('stream-position: a stream put back on the player after the time to send it to its place: sent then, and the player\'s own time after', again === String(NINE) && t.player.currentTime() === t.ownTime(), `${again} ${t.player.currentTime()} ${t.ownTime()}`);
});
test('stream-position', async check => {
    // Another script's own plays, with no item.
    const t = await streamChanges('f=stream-position');
    for (let i = 0; i < 2; i++) { t.player.streamInfo = { url: 'https://example.org/a.mp4' }; Promise.resolve(t.player.play(t.player.streamInfo)).catch(() => {}); await settle(); }
    check('stream-position: a player given a stream with no item twice: nothing of the plugin\'s fails', !t.w.__webClientFixes.failed.length, t.w.__webClientFixes.failed.join());
});
test('stream-position', async check => {
    // Seeks that each have the film converted anew (not HLS), their streams told by their start: one that comes after
    // 31 s isn't undone, and one behind a change's stream, or behind another seek's, isn't made again.
    const [slow, behind, two] = await Promise.all([1, 2, 3].map(() => streamChanges('f=stream-position', { http: true })));
    await slow.change(() => slow.pm.seek(1200000000, slow.player));
    await wait(31000); slow.media.advance(slow.elem, 31); await slow.reload(); await slow.plays();
    await bitrate(behind); await behind.change(() => toNine(behind));
    await two.change(() => two.pm.seek(1200000000, two.player)); await two.change(() => two.pm.seek(3000000000, two.player));
    for (const t of [behind, two]) { await t.reload(); await t.plays(); t.media.advance(t.elem, 1); await wait(10); await t.reload(); await t.plays(); }
    for (const t of [slow, behind, two]) { t.media.advance(t.elem, 1); await wait(10); }
    check('stream-position: a seek\'s own stream after 31 s: not sent back', slow.reads().join() === '1200000000', slow.reads().join());
    check('stream-position: ...behind the stream of a change made before it, or of another seek: not asked for again', behind.reads().join() === `${AT_826},${NINE}` && two.reads().join() === '1200000000,3000000000', `${behind.reads()} | ${two.reads()}`);
});
test('stream-position', async check => {
    // A Live TV channel, 8:26 in, its quality changed twice: the second new stream isn't asked to start 8:26 in.
    const t = await streamChanges('f=&c=stream-position');
    t.pm.currentItem(t.player).Type = 'TvChannel';
    await bitrate(t); await t.reload(); await audioTrack(t);
    check('stream-position: a Live TV channel changed again while its new stream loads: left to Jellyfin, nothing counted or judged', t.reads()[1] === 0 && !appliedCount(t.w, 'stream-position') && !checksOf(t), `${t.reads()} ${checksOf(t)}`);
});
test('stream-position', async check => {
    // A film converted over plain HTTP, its quality changed on a slow server, 15 s played on as it answers: from where
    // the change was asked for, as Jellyfin has it, and not converted once more.
    const t = await streamChanges('f=stream-position', { http: true });
    await bitrate(t); t.media.advance(t.elem, 15); t.position(); // no read between: a page held up meanwhile
    await t.reload(); await t.plays(); t.media.advance(t.elem, 1); await settle(); await wait(10);
    check('stream-position: a film 15 s on as a slow server answers its change: not sent for again, nothing counted', t.reads().join() === String(AT_826) && !appliedCount(t.w, 'stream-position'), `${t.reads()} ${appliedCount(t.w, 'stream-position')}`);
});
test('stream-position', async check => {
    // Watching, in a browser that changes sound tracks itself (Safari), a file played directly, one track it can't play:
    // Jellyfin reads the time only once it has the browser's profile.
    const t = await streamChanges('f=&c=&w=stream-position');
    t.elem.audioTracks = [];
    await bitrate(t); await t.reload(); t.player.streamInfo.playMethod = 'DirectPlay';
    await audioTrack(t); await settle(); await t.reload();
    check('stream-position: watching: a sound track\'s change that reads the time later: the bug told, sent to 8:26', t.reads()[1] === 0 && t.player.streamInfo.playerStartPositionTicks === AT_826 && checksOf(t) === 'stream-position:bug' && /a reload after setAudioStreamIndex/.test(JSON.stringify(t.posts)), `${t.reads()} ${t.player.streamInfo.playerStartPositionTicks} ${checksOf(t)}`);
});
test('stream-position', async check => {
    // The browser's own controls (an iPhone's full screen, picture in picture) used after a change was asked for, which
    // set the element's time with no word to Jellyfin.
    const drag = to => restarted('f=stream-position', { before: t => { t.elem.currentTime = to; t.position(); } });
    const [on, back] = await Promise.all([drag(540), drag(500)]);
    const steps = await streamChanges('f=stream-position', { hls: true });
    steps.pm.pause(steps.player); await bitrate(steps);
    for (let i = 0; i < 3; i++) { steps.elem.currentTime += 10; await settle(); steps.position(); }
    await steps.reload();
    check('stream-position: ...in three steps of 10 s, the film paused: at 8:56', steps.player.streamInfo.playerStartPositionTicks === AT_826 + 300000000, String(steps.player.streamInfo.playerStartPositionTicks));
    check('stream-position: a place taken by the browser\'s own controls after a change was asked for: the new stream starts there', on.start === NINE && back.start === 5000000000, `${on.start} ${back.start}`);
});
test('stream-position', async check => {
    // Watching, the fix coming on as the bug is told: a place sought to since the wrong read is the one kept, and a film
    // opened at 5:00, changed as it first loads, goes to 5:00.
    const [since, first] = await Promise.all([{ hls: true }, { hls: true, loading: true, start: 3000000000 }].map(o => streamChanges('f=&w=stream-position', o)));
    await bitrate(since); await since.reload(); await audioTrack(since); toNine(since); await settle(); await since.reload();
    await first.change(() => first.pm.setAudioStreamIndex(2, first.player)); await first.reload();
    const starts = [since, first].map(t => t.pm.streamInfos.slice(-1)[0].playerStartPositionTicks).join();
    check('stream-position: watching: the bug told, its stream sent to the place sought to since, or to where the film was opened', starts === `${NINE},3000000000` && since.reads()[1] === 0 && first.reads()[0] === 0 && [since, first].every(t => checksOf(t) === 'stream-position:bug'), `${starts} ${since.reads()} ${first.reads()} ${checksOf(since)} ${checksOf(first)}`);
});
test('stream-position', async check => {
    // Watching, where the browser changes sound tracks itself. A converted film, whose time Jellyfin reads at once and
    // right, then 9:00 sought: no bug. The same behind a track of a direct file that the browser changed, nothing reloaded.
    // And after that one, the file failing: Jellyfin's retry isn't named after the track alone.
    const [t, own, retry] = await Promise.all([1, 2, 3].map(() => streamChanges('f=&w=stream-position', { hls: true })));
    for (const x of [own, retry]) {
        x.elem.audioTracks = []; x.player.streamInfo.playMethod = 'DirectPlay';
        x.pm.changes.length = 0; x.player.getDeviceProfile = () => Promise.resolve({ DirectPlayProfiles: [{ Type: 'Video', Container: 'mkv', AudioCodec: 'aac,ac3,dts' }] });
        await audioTrack(x); await settle();
    }
    t.elem.audioTracks = [];
    const none = own.reads().length + retry.reads().length;
    await audioTrack(t); await subtitles(own, 4);
    for (const x of [t, own]) { hangs(x, () => toNine(x)); x.position(); await x.reload(); }
    check('stream-position: watching: a sound track\'s change read right, 9:00 sought since: no bug told', !checksOf(t) && t.reads().join() === String(AT_826), `${t.reads()} ${checksOf(t)}`);
    check('stream-position: ...a change read right after a track the browser changed itself: the same', !none && !checksOf(own) && own.reads().join() === String(AT_826), `${none} ${own.reads()} ${checksOf(own)}`);
    await retry.givesUp(); await retry.change(() => retry.w.Events.trigger(retry.player, 'error', [{ type: 'SERVER_ERROR' }])); await retry.reload();
    check('stream-position: ...Jellyfin\'s retry after that, read at 0:00: the bug, named a reload after it', retry.reads().join() === '0' && /a reload after setAudioStreamIndex/.test(JSON.stringify(retry.posts)), `${retry.reads()} ${checksOf(retry)}`);
});
test('stream-position', async check => {
    // Watching: the bug told, and the fix on from then on: the stream Jellyfin asked for at 0:00 starts at 8:26 too.
    const t = await streamChanges('f=&c=&w=stream-position');
    await bitrate(t); await t.reload(); await audioTrack(t); await t.reload();
    check('stream-position: watching: a second change read at 0:00, the bug told, its stream sent to 8:26, counted once', t.reads()[1] === 0 && t.player.streamInfo.playerStartPositionTicks === AT_826 && appliedCount(t.w, 'stream-position') === 1 && checksOf(t) === 'stream-position:bug', `${t.reads()} ${t.player.streamInfo.playerStartPositionTicks} ${appliedCount(t.w, 'stream-position')} ${checksOf(t)}`);
});
test('stream-position', async check => {
    // On its own: a film played to 8:26, picked again from its beginning, its quality changed as it loads: from there.
    const t = await streamChanges('f=stream-position'), before = t.pm.streamInfos.length;
    t.pm.play({ items: [t.pm.currentItem(t.player)], startPositionTicks: 0 });
    await until(() => t.pm.streamInfos.length > before, 30000); await settle();
    await t.change(() => t.pm.setMaxStreamingBitrate({ maxBitrate: 3e6 }, t.player));
    check('stream-position: a film picked again from its beginning, its quality changed as it loads: from 0:00', t.reads().join() === '0' && !appliedCount(t.w, 'stream-position'), t.reads().join());
});
// The place is the item's as it is by then (bug review): not an earlier change's, nor another video's.
test('stream-position', async check => {
    // A change that reloads nothing (a text subtitle), then 20 s later a reload of the same video for another reason
    // (the element failing: playbackManager's retry), which starts where the film was by then: a change while that one
    // loads is answered with its start, not with the first change's 8:26.
    const t = await streamChanges(['stream-position']);
    await subtitles(t, 3);
    await wait(20000);
    t.media.advance(t.elem, 20);
    t.media.fail(t.elem, 3);
    await wait(10);
    const retry = t.reads().join() === String(AT_826 + 200000000);
    await t.reload();
    await audioTrack(t);
    await t.reload();
    check('0.15 stream-position: a change that reloaded nothing doesn\'t hand its position to a later reload: a change as Jellyfin\'s retry loads starts where that one does', retry && t.reads()[1] === AT_826 + 200000000 && appliedCount(t.w, 'stream-position') === 1, t.reads().join());
});
test('stream-position', async check => {
    // A change at 8:26 in one video, then the next video starting within seconds.
    const t = await streamChanges(['stream-position']);
    await subtitles(t, 3);
    await wait(3000);
    const before = t.pm.streamInfos.length;
    t.pm.play({ items: [transcoded('film2')], startPositionTicks: 1 }); // (a start position: no intros asked for)
    await until(() => t.pm.streamInfos.length > before);
    await settle();
    await bitrate(t);
    check('0.15 stream-position: another video\'s reload doesn\'t take the first one\'s place', t.pm.streamInfos[before].item.Id === 'film2' && t.reads().join() === '1' && !appliedCount(t.w, 'stream-position'), t.reads().join());
});
test('stream-position', async check => {
    // A change, then a seek elsewhere before it settles: the seek's position wins over the kept one. A transcode
    // that isn't HLS: the seek reloads it, from 5:00, which Jellyfin reads itself during that reload.
    const t = await streamChanges(['stream-position'], { http: true });
    await subtitles(t, 3);
    await t.change(() => t.pm.seek(3000000000));
    await t.reload();
    await bitrate(t);
    check('0.15 stream-position: a change after a seek starts where the seek went', t.reads().join() === '3000000000,3000000000' && !appliedCount(t.w, 'stream-position'), t.reads().join());
});
test('stream-position', async check => {
    // A change on a stream that isn't HLS and started at 5:00: playbackManager hands the player the new stream (its
    // offset 8:26) before the element lets go of the old one, still at 3:26.
    const t = await streamChanges(['stream-position'], { http: true, start: 3000000000 });
    await bitrate(t);
    t.atPlay = () => t.pm.setAudioStreamIndex(2);
    await t.reload(); await t.reload();
    check('stream-position: a change as the reload is handed its stream, the element not yet reset, reloads at 8:26, not 11:52', t.reads()[1] === AT_826 && appliedCount(t.w, 'stream-position') === 1 && /Jellyfin read 11:52/.test(logDetail(t.w, 0)), t.reads().join() + ' ' + logDetail(t.w, 0));
    // The same after the film played 20 s on during the first change (to 8:46), the stream handed over being that
    // first change's, which starts at 8:26: the answer for the kept 8:46 is the player's own part of it, 20 s, not 0.
    const on = await streamChanges(['stream-position'], { http: true });
    await bitrate(on);
    on.media.advance(on.elem, 20);
    await audioTrack(on);
    on.atPlay = () => on.pm.setSubtitleStreamIndex(4);
    await on.reload(); await on.reload();
    check('stream-position: ...and of a film 20 s on by then: reloads at 8:46', on.reads().join() === [AT_826, AT_826 + 200000000, AT_826 + 200000000].join() && appliedCount(on.w, 'stream-position') === 1, on.reads().join() + ' ' + logDetail(on.w, 0));
});
test('stream-position', async check => {
    // A slow server: the reload starts 10 s after the change, still the change's own.
    const t = await streamChanges(['stream-position']);
    await bitrate(t);
    await wait(10000);
    await t.reload();
    await wait(20000); // the new stream takes its time
    await audioTrack(t);
    check('0.15 stream-position: a reload that starts 10 s after its change still keeps the position', t.reads()[1] === AT_826, t.reads().join());
});
test('stream-position', async check => {
    // The first reload starts playing before the second change's reload has started loading (playbackManager asks
    // the server first); a third change during that second reload (bug review).
    const t = await streamChanges(['stream-position']);
    await bitrate(t);
    await t.reload();
    await audioTrack(t); // during the first reload: answered from 8:26
    await t.plays(); // the first reload plays, at 8:26
    check('0.15 stream-position: a reload playing while a later change\'s is still to come: the player\'s own time meanwhile', t.player.currentTime() === t.ownTime() && t.position() === AT_826, String(t.player.currentTime()));
    await t.reload(); // the second change's reload: the element back at 0
    await subtitles(t, 4);
    check('0.15 stream-position: a third change during the second reload still reloads at 8:26, not 0:00', t.reads().length === 3 && t.reads()[2] === AT_826, t.reads().join());
    await t.reload();
    await t.plays();
    t.media.advance(t.elem, 20);
    check('0.15 stream-position: ...and once the last one plays, the player\'s own time again', t.position() === AT_826 + 200000000 && t.player.currentTime() === t.ownTime());
});
test('stream-position', async check => {
    // A change during a reload that reloads nothing (a text subtitle): no reload of its own comes, and 20 s on, a
    // change reads Jellyfin's own position again.
    const t = await streamChanges(['stream-position']);
    await bitrate(t);
    await t.reload();
    await subtitles(t, 3);
    await t.plays();
    await wait(20000);
    t.media.advance(t.elem, 20); // played on for 20 s
    await audioTrack(t);
    check('0.15 stream-position: after a change that reloaded nothing, a later one starts where the video is by then', t.reads()[1] === AT_826 + 200000000 && t.player.currentTime() === t.ownTime(), t.reads().join());
});
test('stream-position', async check => {
    const t = await streamChanges('f=&c=stream-position');
    await bitrate(t);
    await t.reload();
    await audioTrack(t);
    await t.reload();
    check('0.15 stream-position check: Jellyfin reading 0:00 during the reload is the bug (and repaired)', checks(t.posts).includes('stream-position:bug') && t.reads()[1] === AT_826, checksOf(t));
});
test('stream-position', async check => {
    // A stream that isn't HLS: Jellyfin's own reading during the reload is right (its offset where the change was).
    const t = await streamChanges('f=&c=stream-position', { http: true });
    await bitrate(t);
    await t.reload();
    await audioTrack(t);
    await t.reload();
    check('0.15 stream-position check: Jellyfin keeping the position itself is a clean pass', checks(t.posts).includes('stream-position:clean') && !checks(t.posts).includes('stream-position:bug') && t.reads()[1] === AT_826, checksOf(t));
});
