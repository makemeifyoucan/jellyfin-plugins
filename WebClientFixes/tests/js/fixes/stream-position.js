// ================================================================ stream-position (#8725)
'use strict';
const {
    appliedCount, AT_826, audioTrack, bitrate, checks, checksOf, logDetail, settle, streamChanges, test, transcoded,
    until, wait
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
        await t.change(() => t.Hls.instances[t.Hls.instances.length - 1].fail({ type: 'networkError', fatal: true, response: { code: 500 } }));
        await t.change(() => t.elem.dispatchEvent(new t.w.Event('timeupdate'))); // the emptied element's, back at 0
        await bitrate(t);
        return t;
    }));
    check('stream-position: a converted film\'s pieces failing, then its quality changed: at 8:26; off, at 0:00', on.reads().slice(-1)[0] === AT_826 && off.reads().slice(-1)[0] === 0, `${on.reads()} | ${off.reads()}`);
});
// A kept position applies only to its own change's reload (bug review). Each case: the later change during a reload
// reads what Jellyfin reads, as there is nothing right to keep.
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
    check('0.15 stream-position: another video\'s reload doesn\'t take the kept position', t.pm.streamInfos[before].item.Id === 'film2' && t.reads().join() === '0' && !appliedCount(t.w, 'stream-position'), t.reads().join());
});
test('stream-position', async check => {
    // A change, then a seek elsewhere before it settles: the seek's position wins over the kept one. A transcode
    // that isn't HLS: the seek reloads it, from 5:00, which Jellyfin reads itself during that reload.
    const t = await streamChanges(['stream-position'], { http: true });
    await subtitles(t, 3);
    await t.change(() => t.pm.seek(3000000000));
    await t.reload();
    await bitrate(t);
    check('0.15 stream-position: a seek drops the kept position', t.reads().join() === '3000000000,3000000000' && !appliedCount(t.w, 'stream-position'), t.reads().join());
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
    check('0.15 stream-position: a change that reloaded nothing leaves no kept position behind', t.reads()[1] === AT_826 + 200000000 && t.player.currentTime() === t.ownTime(), t.reads().join());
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
