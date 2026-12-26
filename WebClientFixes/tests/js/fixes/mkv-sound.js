// ================================================================ mkv-sound (#8823)
'use strict';
const { appliedCount, checksOf, filmItem, jellyfinPlayback, modeOf, test, UA } = require('../shared');

// jellyfin-web 12.4's playbackManager and video player (jellyfinPlayback), the player registered once the fixes are
// there, and the profile jellyfin-web gives in Chrome (browserDeviceProfile.js 782 to 798): MP2 for MP4 and MKV files.
// ua: another browser; mkv, mp4: the codecs of those entries (mkv null: no such entry); other: another plugin's
// player. method: how the server had the film played; mkvCodecs, mp4Codecs: what the profile it was asked with lists.
async function film(fixes, { ua = UA.chrome, mkv = 'aac,mp3,mp2,flac', mp4 = 'aac,mp3,mp2', other } = {}) {
    const entry = (Container, AudioCodec) => ({ Type: 'Video', Container, VideoCodec: 'h264', AudioCodec });
    const t = await jellyfinPlayback(fixes, {
        registered: true, ua,
        profile: () => ({ DirectPlayProfiles: [entry('mp4,m4v', mp4)].concat(mkv === null ? [] : [entry('mkv', mkv)]), TranscodingProfiles: [] }),
        players: p => {
            const used = other ? p.another('otherplayer', 'video') : p.video, play = used.play;
            used.play = function ({ mediaSource }) { // the server's reasons, which the fake server doesn't work out
                mediaSource.TranscodingUrl = mediaSource.TranscodingUrl && mediaSource.TranscodingUrl.replace(/TranscodeReasons=\w+/, 'TranscodeReasons=' + t.reasons);
                return play.apply(this, arguments);
            };
            return [p.audio, used];
        }
    });
    t.reasons = 'AudioCodecNotSupported';
    t.play = async (id, fields) => {
        const starts = t.starts();
        t.pm.play({ items: [Object.assign(filmItem(id), { Container: 'mkv', AudioCodec: 'mp2' }, fields)] });
        await t.started(starts);
        const profile = t.pm.profiles[t.pm.profiles.length - 1], codecs = c => (profile.DirectPlayProfiles.find(d => d.Container === c) || {}).AudioCodec;
        return Object.assign(t, { method: t.pm.streamInfos[t.pm.streamInfos.length - 1].playMethod, mkvCodecs: codecs('mkv'), mp4Codecs: codecs('mp4,m4v') });
    };
    return t.play('film');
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
    await t.play('third', { AudioCodec: 'aac' });
    check('mkv-sound: an MKV with other sound is sent as it is, not counted', t.method === 'DirectPlay' && appliedCount(t.w, 'mkv-sound') === 2, t.method);
    await t.play('fourth', { Container: 'mp4' });
    check('mkv-sound: an MP4 with MP2 is sent as it is, not counted', t.method === 'DirectPlay' && appliedCount(t.w, 'mkv-sound') === 2, t.method);
    // Films whose sound the server converted without the fix too.
    t.reasons = 'VideoCodecNotSupported,%20AudioCodecNotSupported';
    await t.play('fifth', { VideoCodec: 'mpeg2video' });
    check('mkv-sound: a film converted for its picture too isn\'t counted', t.method === 'Transcode' && appliedCount(t.w, 'mkv-sound') === 2, String(appliedCount(t.w, 'mkv-sound')));
    t.reasons = 'AudioCodecNotSupported';
    await t.play('sixth', { MediaStreams: [{ Type: 'Video', Codec: 'h264', Index: 0 }, { Type: 'Audio', Codec: 'aac', Index: 1 }, { Type: 'Audio', Codec: 'mp2', Index: 2 }], DefaultAudioStreamIndex: 2 });
    check('mkv-sound: a second audio track, which no browser direct-plays, isn\'t counted', t.method === 'Transcode' && appliedCount(t.w, 'mkv-sound') === 2, String(appliedCount(t.w, 'mkv-sound')));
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
test('mkv-sound', async check => {
    // Another script's wrapper over the player's getDeviceProfile, which carries none of its marks: the profile trimmed here
    // isn't taken for one Jellyfin fixed.
    const t = await film('f=&c=mkv-sound'), under = t.video.getDeviceProfile;
    t.video.getDeviceProfile = function () { return under.apply(this, arguments); };
    await t.play('second');
    await t.play('third');
    check('mkv-sound check: another script\'s wrapper over the player\'s: never told "fixed", the film still converted', checksOf(t) === 'mkv-sound:bug' && t.method === 'Transcode' && modeOf(t.w, 'mkv-sound') !== 'off', checksOf(t) + ' ' + modeOf(t.w, 'mkv-sound'));
});
