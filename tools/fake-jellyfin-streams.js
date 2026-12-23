'use strict';
/*
 * The tracks and the quality of the stream that plays, for the fake playbackManager with a list of players
 * (tools/fake-jellyfin.js, options.players): the methods of jellyfin-web 12.4's playbackManager that read them and
 * change them. Written from src/components/playback/playbackmanager.js at v12.4, whose lines the comments cite.
 *
 *   addStreamMethods(pm, manager, options): on pm, audioTracks, subtitleTracks, getSubtitleStream,
 *     getAudioStreamIndex, setAudioStreamIndex, getSubtitleStreamIndex, setSubtitleStreamIndex,
 *     getSecondarySubtitleStreamIndex, setSecondarySubtitleStreamIndex, playerHasSecondarySubtitleSupport,
 *     trackHasSecondarySubtitleSupport, getMaxStreamingBitrate, setMaxStreamingBitrate,
 *     enableAutomaticBitrateDetection, playSessionId and playbackStartTime. It returns detectBitrate, which
 *     playInternal asks before a play. manager gives what they share with the rest of the manager: cur (the current
 *     player), getCurrentTicks, changeStream, later (a server round trip), playerData, held and ofPlayer (a player's
 *     data), failedChange, settings and Promise.
 *
 * A player's tracks and quality are its data, which getPlayerData (2163-2179) keeps on the player itself:
 * audioStreamIndex, subtitleStreamIndex, secondarySubtitleStreamIndex, maxStreamingBitrate.
 *
 * The device's settings (appSettings.js 56-89) are options.appSettings (makeDeps' appSettings: get and set; by
 * default this manager's own): 'enableautobitratebitrate-<type>-<in network>' and 'maxbitrate-<type>-<in network>'. The page is on
 * the server's network unless options.inNetwork is false, and a test of the connection answers options.bandwidth, or
 * 140 Mbps, which it is at least on the server's network (utils/bitrateTest.ts 188-189). The endpoint's answer is one
 * jellyfin-web has already (a promise resolved at once).
 *
 * Left out, and absent so that a test that calls one fails at once: changeAudioStream and changeSubtitleStream (the
 * next track, from a key or a remote control), secondarySubtitleTracks, isSubtitleStreamExternal and the subtitle
 * offset. Also left out: autoSetNextTracks (2508-2604), by which 12.4 gives a next item the tracks closest to those of
 * the one before, subtitles off included, unless the user's settings say not to; here a next item starts with its own.
 */

const LAN_BITRATE = 140000000;

// The names in a device profile's list, and whether such a list takes a value, itself a list where a container has several
// names (12.4's includesAny, utils/container.ts, without its negated lists, '-...'; ContainerHelper.cs on the server).
const names = s => String(s || '').toLowerCase().split(',').filter(Boolean);
const takesAny = (wanted, value) => !wanted || names(value).some(v => names(wanted).includes(v));
// Whether a profile's DirectPlayProfiles take a video's container with an audio codec (isAudioStreamSupported, 1330-1338,
// and the video player's).
const takesVideoAudio = (profile, container, codec) => (profile.DirectPlayProfiles || [])
    .some(d => d.Type === 'Video' && takesAny(d.Container, container) && takesAny(d.AudioCodec, codec));

// itemHelper.sortTracks (itemHelper.js 344-353). The first flag that differs decides, and an absent flag gives NaN,
// so where two streams lack a flag they keep the order they came in.
const sortTracks = (a, b) => [a.IsExternal - b.IsExternal, b.IsForced - a.IsForced, b.IsDefault - a.IsDefault].find(cmp => cmp !== 0) ?? (a.Index - b.Index);

// getDeliveryMethod (1517-1524)
const deliveryMethod = stream => stream.DeliveryMethod || (stream.IsExternal ? 'External' : 'Embed');

function addStreamMethods(pm, manager, options) {
    const { cur, manages, getCurrentTicks, changeStream, later, playerData, held, ofPlayer, failedChange, settings, Promise } = manager;
    const inNetwork = options.inNetwork !== false;

    // ---- the tracks (4166-4196, 877-922)
    const tracks = (name, type) => function (p = cur()) {
        const given = p[name] && p[name]();
        if (given) {
            return given.sort(sortTracks);
        }
        const source = pm.currentMediaSource(p);
        return ((source && source.MediaStreams) || []).filter(s => s.Type === type).sort(sortTracks);
    };
    pm.audioTracks = tracks('audioTracks', 'Audio');
    pm.subtitleTracks = tracks('subtitleTracks', 'Subtitle');
    pm.getSubtitleStream = (p, index) => pm.subtitleTracks(p).filter(s => s.Type === 'Subtitle' && s.Index === index)[0]; // 918-922
    pm.playerHasSecondarySubtitleSupport = (p = cur()) => (p ? Boolean(p.supports('SecondarySubtitles')) : false); // 875-878
    pm.trackHasSecondarySubtitleSupport = function (track, p = cur()) { // 885-897
        return !!p && !!track && !['ssa', 'ass', 'pgssub', 'dvdsub', 'vobsub'].includes((track.Codec || '').toLowerCase())
            && deliveryMethod(track) === 'External';
    };
    function currentSubtitle(p, secondary) { // getCurrentSubtitleStream, 904-916
        const index = secondary ? playerData(p).secondarySubtitleStreamIndex : playerData(p).subtitleStreamIndex;
        return index == null || index === -1 ? null : pm.getSubtitleStream(p, index);
    }

    // ---- the audio track (1301-1370)
    pm.getAudioStreamIndex = p => playerData(p || cur()).audioStreamIndex;
    // isAudioStreamSupported (1310-1339): by the profile's DirectPlayProfiles for a video.
    function audioSupported(source, index, profile) {
        const stream = source.MediaStreams.find(s => s.Type === 'Audio' && s.Index === index);
        return !!(stream && stream.Codec) && takesVideoAudio(profile, source.Container, stream.Codec);
    }
    pm.setAudioStreamIndex = function (index, p) { // 1341-1364
        p = p || cur();
        const reload = () => changeStream(p, getCurrentTicks(p), { AudioStreamIndex: index });
        if (pm.playMethod(p) === 'Transcode' || !p.canSetAudioStreamIndex()) {
            reload();
            p.audioStreamIndex = index;
            return;
        }
        p.getDeviceProfile(pm.currentItem(p)).then(profile => { // the player switches the track itself where it can
            if (audioSupported(pm.currentMediaSource(p), index, profile)) {
                p.setAudioStreamIndex(index);
            } else {
                reload();
            }
            p.audioStreamIndex = index;
        }).catch(failedChange); // a stop on the way: a rejection nobody hears in 12.4
    };

    // ---- the subtitles (1485-1623)
    pm.getSubtitleStreamIndex = p => playerData(p || cur()).subtitleStreamIndex;
    pm.getSecondarySubtitleStreamIndex = function (p) { // 1499-1515
        p = p || cur();
        try {
            if (p && !manages(p)) {
                return p.getSecondarySubtitleStreamIndex();
            }
        } catch (e) {
            // 12.4 logs it and goes on: the player has none
        }
        return playerData(p).secondarySubtitleStreamIndex;
    };
    pm.setSubtitleStreamIndex = function (index, p) { // 1526-1583
        p = p || cur();
        const old = currentSubtitle(p), next = pm.getSubtitleStream(p, index);
        if (!old && !next) {
            return;
        }
        const transcodes = pm.playMethod(p) === 'Transcode', oldMethod = old && deliveryMethod(old);
        const reload = i => changeStream(p, getCurrentTicks(p), { SubtitleStreamIndex: i });
        let shown = -1; // the track the player shows itself
        if (!next) {
            if (oldMethod === 'Encode' || (oldMethod === 'Embed' && transcodes)) {
                reload(-1); // out of the stream
            }
        } else if (deliveryMethod(next) === 'External' || (deliveryMethod(next) === 'Embed' && !transcodes)) {
            shown = index;
            if (old && oldMethod !== 'External' && oldMethod !== 'Embed') {
                reload(-1); // the one before, out of the stream
            }
        } else {
            reload(index); // into the stream
        }
        p.setSubtitleStreamIndex(shown);
        if (shown === -1 || !pm.trackHasSecondarySubtitleSupport(next)) {
            pm.setSecondarySubtitleStreamIndex(-1);
        }
        p.subtitleStreamIndex = index;
    };
    pm.setSecondarySubtitleStreamIndex = function (index, p) { // 1585-1618
        p = p || cur();
        if (!pm.playerHasSecondarySubtitleSupport(p)) {
            return undefined;
        }
        try {
            if (!manages(p)) {
                return p.setSecondarySubtitleStreamIndex(index);
            }
        } catch (e) {
            // 12.4 logs it and goes on
        }
        const next = pm.getSubtitleStream(p, index);
        if ((!currentSubtitle(p, true) && !next) || (next && !pm.trackHasSecondarySubtitleSupport(next, p))) {
            return undefined;
        }
        try {
            p.setSecondarySubtitleStreamIndex(index);
            p.secondarySubtitleStreamIndex = index;
        } catch (e) {
            // 12.4 logs it and goes on
        }
        return undefined;
    };

    // ---- the quality (1366-1454)
    // appSettings.enableAutomaticBitrateDetection and maxStreamingBitrate (appSettings.js 56-89): music on the server's
    // network is always automatic, with no limit
    const music = type => inNetwork && type === 'Audio';
    const autoKey = type => 'enableautobitratebitrate-' + type + '-' + inNetwork, maxKey = type => 'maxbitrate-' + type + '-' + inNetwork;
    const isAuto = type => music(type) || settings.get(autoKey(type)) !== 'false';
    const saveAuto = (type, on) => settings.set(autoKey(type), String(on || music(type)));
    const savedMax = type => (music(type) ? 150000000 : parseInt(settings.get(maxKey(type)) || '0', 10) || 1500000);
    const saveMax = (type, bitrate) => {
        if (bitrate !== undefined && !music(type)) {
            settings.set(maxKey(type), bitrate);
        }
    };
    const measured = () => { // bitrateTest.ts 188-189
        const speed = options.bandwidth || LAN_BITRATE;
        return inNetwork ? Math.max(speed, LAN_BITRATE) : speed;
    };
    const typeOf = p => held(playerData(p), 'mediaType');
    pm.getMaxStreamingBitrate = function (p) { // 1375-1392
        p = p || cur();
        if (p && p.getMaxStreamingBitrate) {
            return p.getMaxStreamingBitrate();
        }
        return playerData(p).maxStreamingBitrate || savedMax(typeOf(p));
    };
    pm.enableAutomaticBitrateDetection = function (p) { // 1394-1408
        p = p || cur();
        return p && p.enableAutomaticBitrateDetection ? p.enableAutomaticBitrateDetection() : isAuto(typeOf(p));
    };
    // The quality menu's change (1410-1444). The position is read once the endpoint has answered (and the connection
    // was tested, for Auto), not at the call.
    pm.setMaxStreamingBitrate = function (o, p) {
        p = p || cur();
        if (p && p.setMaxStreamingBitrate) {
            return p.setMaxStreamingBitrate(o);
        }
        void pm.currentItem(p).ServerId;
        Promise.resolve().then(() => {
            const type = typeOf(p);
            saveAuto(type, !!o.enableAutomaticBitrateDetection);
            return (o.enableAutomaticBitrateDetection ? later(measured(), 'bitrate') : Promise.resolve(o.maxBitrate)).then(bitrate => {
                saveMax(type, bitrate);
                changeStream(p, getCurrentTicks(p), { MaxStreamingBitrate: bitrate });
            });
        }).catch(failedChange);
        return undefined;
    };

    // ---- the rest of a player's data that its state reports
    pm.playSessionId = ofPlayer('playSessionId', 'playSessionId'); // 773-784
    pm.playbackStartTime = (p = cur()) => (p && !p.isLocalPlayer ? p.playbackStartTime() : held(playerData(p), 'playbackStartTimeTicks')); // 3819-3826

    // detectBitrate (2606-2633), for playInternal: the connection's, saved, for a video or an audio item where the
    // quality is automatic; else the quality saved.
    return function (type) {
        if ((type === 'Video' || type === 'Audio') && isAuto(type)) {
            saveMax(type, measured());
            return measured();
        }
        return savedMax(type);
    };
}

module.exports = { addStreamMethods, names, takesAny, takesVideoAudio };
