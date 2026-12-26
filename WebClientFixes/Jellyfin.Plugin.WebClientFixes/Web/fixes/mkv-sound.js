// ================================================================== fix: mkv-sound: jellyfin-web #8823
//
// Chrome, Edge, Brave and other Chromium browsers on a computer: an MKV video whose sound is MP2 (recordings of TV,
// mostly) plays without any sound. browserDeviceProfile.js takes a browser that plays MP3 to play MP2 too (12.4,
// 541 to 544), and says so to the server for MKV files as well (614 to 616 and 791 to 797), so the server sends the
// file as it is. In an MP4 file these browsers do play MP2, but not in an MKV: the picture plays, the sound is left
// out, and nothing tells Jellyfin. Seen live on 12.4 with no plugin: an MKV with MP2 had no sound decoded, the same
// film with MP3 in the MKV, or with MP2 in an MP4, had. Fixed on Jellyfin's release-12.z (#8823), not in 12.4. On
// Android jellyfin-web claims no MP2 (545 to 547), nor MKV in Firefox (216 to 221).
// Here MP2 is taken off the MKV entry of the profile jellyfin-web's video player gives, as Jellyfin's own fix does,
// so the server converts the sound and sends the picture as it is. Only where the silence was seen: TVs and consoles
// are left as they are, untested (Jellyfin's own fix takes it off all of them but Samsung's).
// Checking: one profile settles it. MP2 listed for MKV is the bug; an MKV entry without it, where a video entry has
// it, is Jellyfin's own fix.
var mp2Taken = false; // MP2 was taken off a profile on this page

function audioCodecs(entry) {
    return String(entry.AudioCodec || '').split(',');
}

function mkvWithoutMp2(profile) {
    var videos = (profile && profile.DirectPlayProfiles || []).filter(function (entry) { return entry.Type === 'Video'; });
    var mkv = videos.filter(function (entry) { return entry.Container === 'mkv'; });
    var claims = function (entry) { return audioCodecs(entry).indexOf('mp2') >= 0; };
    if (mkv.some(claims)) {
        if (bug('mkv-sound', 'Jellyfin says this browser plays MP2 sound in MKV files')) {
            mkv.forEach(function (entry) {
                entry.AudioCodec = audioCodecs(entry).filter(function (codec) { return codec !== 'mp2'; }).join(',');
            });
            mp2Taken = true;
        }
    } else if (mkv.length && videos.some(claims)) {
        fixed('mkv-sound', 'Jellyfin says this browser plays MP2 sound, but not in MKV files');
    }
}

// An MKV video with MP2 sound starting, which the server converts: counted.
function countMkvSound(player) {
    var stream = mp2Taken && player.id === 'htmlvideoplayer' && player.streamInfo, source = stream && stream.mediaSource;
    if (source && source.Container === 'mkv' && stream.playMethod !== 'DirectPlay'
        && (source.MediaStreams || []).some(function (s) { return s.Index === source.DefaultAudioStreamIndex && s.Codec === 'mp2'; })) {
        applied('mkv-sound', 'had the server convert the MP2 sound of an MKV video');
    }
}

FIXES['mkv-sound'] = function () {
    if (!desktopChromium()) {
        return;
    }
    onEachPlayer(function (player) {
        if (player && player.id === 'htmlvideoplayer' && !player.getDeviceProfile.__wcfMkvSound) {
            afterMethod(player, 'getDeviceProfile', '__wcfMkvSound', function (self, args, result) {
                // Heard before the caller hears it, and changed in place: the player keeps the same object.
                result.then(function (profile) { attempt('mkv-sound', mkvWithoutMp2, [profile]); }, noop);
            });
        }
    });
    onPlayerStart(countMkvSound);
};
