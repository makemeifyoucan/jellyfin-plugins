// ================================================================ mkv-sound (#8823)
'use strict';
const { appliedCount, checksOf, jellyfinPlayback, modeOf, test, UA } = require('../shared');

// jellyfin-web 12.4's playbackManager and video player (jellyfinPlayback), the player registered once the fixes are
// there, and the profile jellyfin-web gives in Chrome (browserDeviceProfile.js 782 to 798): MP2 for MP4 and MKV files.
// opts.ua: another browser; opts.mkv: the MKV entry's codecs (null: no such entry); opts.film: the film played;
// opts.other: another plugin's player. method: how the server had the film played; mkvCodecs, mp4Codecs: what the
// profile it was asked with lists.
const MKV = { Container: 'mkv', AudioCodec: 'mp2', MediaStreams: [{ Type: 'Video', Codec: 'h264', Index: 0 }, { Type: 'Audio', Codec: 'mp2', Index: 1 }], DefaultAudioStreamIndex: 1 };
async function film(fixes, opts = {}) {
    const entry = (Container, AudioCodec) => ({ Type: 'Video', Container, VideoCodec: 'h264', AudioCodec });
    const mkv = opts.mkv === undefined ? 'aac,mp3,mp2,flac' : opts.mkv;
    const t = await jellyfinPlayback(fixes, {
        registered: true,
        before: win => Object.defineProperty(win.navigator, 'userAgent', { get: () => opts.ua || UA.chrome, configurable: true }),
        profile: () => ({ DirectPlayProfiles: [entry('mp4,m4v', opts.mp4 || 'aac,mp3,mp2')].concat(mkv === null ? [] : [entry('mkv', mkv)]),
            TranscodingProfiles: [{ Type: 'Video', Container: 'ts', Protocol: 'hls', VideoCodec: 'h264', AudioCodec: 'aac', Context: 'Streaming' }] }),
        players: p => [p.audio, opts.other ? p.another('otherplayer', 'video') : p.video]
    });
    const play = async (id, fields) => {
        const starts = t.starts();
        t.pm.play({ items: [Object.assign({ Id: id, Name: id, Type: 'Movie', MediaType: 'Video', ServerId: 'srv1', RunTimeTicks: 6000000000 }, MKV, fields)] });
        await t.started(starts);
        const profile = t.pm.profiles[t.pm.profiles.length - 1], codecs = c => (profile.DirectPlayProfiles.find(d => d.Container === c) || {}).AudioCodec;
        return Object.assign(t, { method: t.pm.streamInfos[t.pm.streamInfos.length - 1].playMethod, mkvCodecs: codecs('mkv'), mp4Codecs: codecs('mp4,m4v') });
    };
    t.play = play;
    return play('film', opts.film);
}
test('mkv-sound', async check => {
    const old = await film([]);
    check('mkv-sound: without the fix the server sends an MKV with MP2 as it is (the bug)', old.method === 'DirectPlay', old.method);
    const t = await film(['mkv-sound']);
    check('mkv-sound: the server is told this browser plays no MP2 in an MKV, and converts the sound', t.method === 'Transcode' && t.mkvCodecs === 'aac,mp3,flac', t.method + ' ' + t.mkvCodecs);
    check('mkv-sound: MP2 in an MP4 is left as it is', t.mp4Codecs === 'aac,mp3,mp2', t.mp4Codecs);
    check('mkv-sound: counted once', appliedCount(t.w, 'mkv-sound') === 1, String(appliedCount(t.w, 'mkv-sound')));
    await t.play('second');
    check('mkv-sound: a second film is counted too, the player wrapped once', t.method === 'Transcode' && appliedCount(t.w, 'mkv-sound') === 2 && t.w.__webClientFixes.failed.length === 0, String(appliedCount(t.w, 'mkv-sound')));
    const aac = [{ Type: 'Video', Codec: 'h264', Index: 0 }, { Type: 'Audio', Codec: 'aac', Index: 1 }];
    await t.play('third', { AudioCodec: 'aac', MediaStreams: aac });
    check('mkv-sound: an MKV with other sound is sent as it is, not counted', t.method === 'DirectPlay' && appliedCount(t.w, 'mkv-sound') === 2, t.method);
    await t.play('fourth', { Container: 'mp4' });
    check('mkv-sound: an MP4 with MP2 is sent as it is, not counted', t.method === 'DirectPlay' && appliedCount(t.w, 'mkv-sound') === 2, t.method);
});
test('mkv-sound', async check => {
    for (const [name, ua] of [['LG\'s webOS', UA.webos], ['Firefox', UA.firefox], ['Android', UA.android]]) {
        const t = await film(['mkv-sound'], { ua });
        check('mkv-sound: ' + name + ': the profile left as Jellyfin has it', t.method === 'DirectPlay' && t.mkvCodecs === 'aac,mp3,mp2,flac' && !appliedCount(t.w, 'mkv-sound'), t.mkvCodecs);
    }
    const other = await film(['mkv-sound'], { other: true });
    check('mkv-sound: another plugin\'s player: its profile left as it is', other.mkvCodecs === 'aac,mp3,mp2,flac', other.mkvCodecs);
});
test('mkv-sound', async check => {
    const bug = await film('f=&c=mkv-sound');
    check('mkv-sound check: MP2 listed for MKV: told "bug", and repaired', checksOf(bug) === 'mkv-sound:bug' && bug.method === 'Transcode', checksOf(bug) + ' ' + bug.method);
    const fixed = await film('f=&c=mkv-sound', { mkv: 'aac,mp3,flac' });
    check('mkv-sound check: MP2 listed for MP4 alone: told "fixed", the fix stands down', checksOf(fixed) === 'mkv-sound:fixed' && modeOf(fixed.w, 'mkv-sound') === 'off' && !appliedCount(fixed.w, 'mkv-sound'), checksOf(fixed));
    const none = await film('f=&c=mkv-sound', { mkv: null });
    check('mkv-sound check: no MKV entry: nothing told', checksOf(none) === '', checksOf(none));
    const noMp2 = await film('f=&c=mkv-sound', { mkv: 'aac,mp3', mp4: 'aac,mp3' });
    check('mkv-sound check: no MP2 anywhere: nothing told', checksOf(noMp2) === '', checksOf(noMp2));
});
