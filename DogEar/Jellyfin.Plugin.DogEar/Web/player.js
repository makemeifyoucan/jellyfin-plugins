/*
 * DogEar's audio player, inside jellyfin-web. Injected by the server ahead of jellyfin-web's own scripts, with
 * audiobooks.js after it (see WebClientInjection).
 *
 * jellyfin-web loads every name in config.json's plugin list from window (the server adds "DogEarPlayer"), constructs it
 * with its parts (playbackManager, appHost, appSettings, toast...) and registers it. A plugin of type 'mediaplayer'
 * becomes one of playbackManager's players, the way the Android app adds its own. Players are tried by priority, lowest
 * first: Jellyfin's own audio player is 1, the desktop app's mpv player 0, so this one (-0.5) plays what it says it can
 * (canPlayItem): audiobook files.
 *
 * jellyfin-web still keeps the queue (one item per file), asks the server how to stream each file, reports progress,
 * draws the now-playing bar, runs the lock screen and the Android notification, and handles remote control. What this
 * player owns: the audio element, the position it reports (right for every kind of stream, so nothing has to guess it
 * afterwards), when a file ends, its speed (kept from file to file), the volume, smart rewind after a pause, and the voice
 * boost's sound path.
 *
 * window.__dogearPlayer is how audiobooks.js reaches it (see "for DogEar" at the end); audiobooks.js sets the hooks
 * marked there.
 */
(function () {
    'use strict';
    if (window.DogEarPlayer) {
        return;
    }

    var TICKS = 10000000;
    // The speeds offered: DogEar's speed menu and Jellyfin's own (its menu and the keyboard's speed keys).
    var SPEEDS = [0.75, 0.9, 1, 1.1, 1.2, 1.25, 1.3, 1.5, 1.75, 2, 2.5, 3];
    // A natural end this far short of the file's length is a stream cut short (a transcode stopped, the server
    // restarting), not the end of the file: as on the server (PlaybackMonitor.LastFileEndTicks).
    var FILE_END_SLACK_MS = 2 * 60 * 1000;
    var IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
    // Safari ignores an element's volume once it is routed into Web Audio: the volume goes on the sound path too.
    var SAFARI = /^((?!chrome|chromium|android|crios|fxios|edg).)*safari/i.test(navigator.userAgent);

    var hub = window.__dogearPlayer = window.__dogearPlayer || {};
    hub.speeds = SPEEDS;

    window.DogEarPlayer = function () {
        return Promise.resolve(DogEarPlayer);
    };

    function audioContextClass() {
        return window.AudioContext || window.webkitAudioContext || null;
    }

    function DogEarPlayer(deps) {
        var self = this;
        var events = deps.events;
        var appHost = deps.appHost;
        var appSettings = deps.appSettings;

        self.name = 'DogEar Player';
        self.type = 'mediaplayer';
        self.id = 'dogearplayer';
        self.priority = -0.5;
        self.isLocalPlayer = true;
        // Ask the server how to stream each file (PlaybackInfo) rather than use Audio/{id}/universal, which either
        // redirects to the file (from 0: needs a seek) or transcodes from the start position (needs an offset), and
        // jellyfin-web can't tell which: it labels both a transcode with no offset. With PlaybackInfo it knows.
        self.useServerPlaybackInfoForAudio = true;

        var el = null;
        var opts = null;          // the stream playing (jellyfin-web's streamInfo); null when nothing plays
        var startMs = 0;          // where in the file a transcode starts (0 for direct play: the file itself)
        var offsetMs = 0;         // the stream's transcodingOffsetTicks, in ms (see addedMs)
        var absolute = null;      // whether a transcode's clock starts at the file's (true) or at 0; null: not known yet
        var pendingStartS = null; // direct play: the start position, until the element has gone there
        var finalAt = null;       // stopped: where in the file it stopped (ms), until the next file plays
        var stopping = false;
        var pausedAt = 0;         // when the listener paused (smart rewind)
        var errorsLive = false;   // the element's errors are reported once it has started (before, play() rejects)
        var failStart = null;     // until then: rejects the play() of the stream starting (see onError)
        var cutShort = null;      // {id, ms}: where the last stream cut short ended (see ended)
        var rate = 1;
        var userVolume = 1;       // the listener's volume (0-1, on the element's scale)
        var gain = 1;             // DogEar's fade (the sleep timer), on top of it; never saved, never reported
        var graph = null;         // the voice boost's sound path, once built (the element can be routed only once)

        function log(what, data) {
            if (typeof hub.log === 'function') {
                hub.log('player ' + what, data);
            }
        }

        function fire(name, args) {
            events.trigger(self, name, args || []);
        }

        function runtimeMs() {
            var s = opts && opts.mediaSource, i = opts && opts.item;
            var t = (s && s.RunTimeTicks) || (i && i.RunTimeTicks) || 0;
            return t / 10000;
        }

        function direct() {
            return !!opts && opts.playMethod !== 'Transcode';
        }

        // Where it is in the file, in ms (null when nothing plays). A transcode started at S plays from 0 (a relative
        // clock) or from S (absolute), depending on the server and the container: decided once per stream, from its first
        // reading; until then, and until direct play has gone to its start, it is where the stream starts.
        function fileMs() {
            if (!opts) {
                return null;
            }
            if (stopping) {
                return finalAt; // the element is emptied while jellyfin-web hears of the stop
            }
            if (pendingStartS != null) {
                return pendingStartS * 1000;
            }
            var t = (el.currentTime || 0) * 1000;
            if (startMs > 0 && absolute == null) {
                if (t < 300) {
                    return startMs;
                }
                absolute = Math.abs(t - startMs) < t;
                log('stream clock', { absolute: absolute, t: Math.round(t), start: Math.round(startMs) });
            }
            return absolute ? t : t + startMs;
        }

        // The element's time (in s) for a place in the file (in ms).
        function streamSeconds(ms) {
            return (absolute || startMs === 0 ? ms : ms - startMs) / 1000;
        }

        function element() {
            if (el) {
                return el;
            }
            el = document.createElement('audio');
            el.className = 'dogearPlayerAudio hide';
            el.preload = 'auto';
            // Jellyfin's own players restore the listener's volume, except in apps whose volume is the device's.
            if (!(appHost && typeof appHost.supports === 'function' && appHost.supports('physicalvolumecontrol'))) {
                userVolume = Math.min(1, Math.max(0, parseFloat(appSettings && appSettings.get('volume')) || 1));
            }
            applyVolume();
            document.body.appendChild(el);
            el.addEventListener('loadedmetadata', goToStart);
            el.addEventListener('durationchange', goToStart);
            el.addEventListener('playing', function () {
                goToStart();
                fire('playing');
            });
            el.addEventListener('timeupdate', function () {
                if (opts && !stopping) {
                    fire('timeupdate');
                }
            });
            el.addEventListener('pause', function () {
                if (opts && !stopping && !el.ended) {
                    pausedAt = Date.now();
                }
                fire('pause');
            });
            el.addEventListener('play', function () {
                rewindAfterPause();
                fire('unpause');
            });
            el.addEventListener('seeking', function () {
                if (pendingStartS == null) {
                    pausedAt = 0; // moved while paused: the listener picked the place
                }
            });
            el.addEventListener('waiting', function () { fire('waiting'); });
            el.addEventListener('ended', ended);
            el.addEventListener('error', onError);
            return el;
        }

        // Direct play starts at the position asked for (the URL's #t= is a hint browsers don't all take).
        function goToStart() {
            if (pendingStartS == null || !(el.duration > 0)) {
                return;
            }
            var s = Math.min(pendingStartS, el.duration);
            pendingStartS = null;
            if (Math.abs((el.currentTime || 0) - s) >= 0.5) {
                el.currentTime = s;
            }
        }

        // Smart rewind: on resuming after a pause, back a little, more the longer the break (DogEar's settings). Here, at
        // the element's play, every way of resuming gets it (the player, the now-playing bar, the lock screen, a headset).
        function rewindAfterPause() {
            var away = pausedAt ? Date.now() - pausedAt : 0;
            pausedAt = 0;
            var secs = away && opts && typeof hub.rewindSeconds === 'function' ? hub.rewindSeconds(away) : 0;
            if (secs > 0) {
                log('rewind', { s: secs, awayS: Math.round(away / 1000) });
                seekFile(Math.max(0, fileMs() - secs * 1000) * 10000);
            }
        }

        function ended() {
            if (!opts || stopping) {
                return;
            }
            var at = fileMs(), rt = runtimeMs(), item = opts.item || {};
            // Direct play knows the file's real length: a VBR file's can fall short of the one Jellyfin measured.
            var full = direct() && el.duration > 0 && isFinite(el.duration)
                ? el.currentTime >= el.duration - 1
                : !(rt > 0) || at >= rt - FILE_END_SLACK_MS;
            if (!full && !(cutShort && cutShort.id === item.Id && Math.abs(cutShort.ms - at) < 10000)) {
                // Cut short: an error, which jellyfin-web answers with a new stream from here (or stops, reporting here).
                cutShort = { id: item.Id, ms: at };
                log('stream cut short', { at: Math.round(at), runtime: Math.round(rt) });
                fire('error', [{ type: 'NETWORK_ERROR' }]);
                return;
            }
            cutShort = null;
            // Played to its end: reported as the whole file, wherever the stream's last reading was.
            var endMs = full && rt > 0 ? rt : at;
            if (typeof hub.ended === 'function') {
                try {
                    hub.ended({ itemId: item.Id, full: full, ticks: endMs * 10000 });
                } catch (e) {
                    setTimeout(function () { throw e; }, 0);
                }
            }
            stopped(endMs);
        }

        // jellyfin-web reads currentTime() for the stop report in its 'stopped' handler, and again when it starts the
        // next file (onPlaybackChanging reports the stop a second time): both get where it stopped (finalAt).
        function stopped(atMs) {
            var src = opts.url;
            finalAt = atMs != null ? atMs : fileMs();
            stopping = true;
            pausedAt = 0;
            el.pause();
            clearElement();
            fire('stopped', [{ src: src }]);
            opts = null;
            stopping = false;
        }

        function clearElement() {
            errorsLive = false;
            failStart = null;
            pendingStartS = null;
            el.removeAttribute('src');
            el.load();
        }

        function onError() {
            var code = el.error ? el.error.code : 0;
            if (!opts || code === 1 || !code) {
                return; // nothing plays, aborted for a new source, or no code
            }
            if (!errorsLive) {
                // Not started: the element's play() can stay pending for good (a decode or network error once the
                // metadata is in), so the stream's play() rejects, and jellyfin-web tries a transcode or gives up.
                if (failStart) {
                    log('error before playing', { code: code, msg: el.error && el.error.message });
                    failStart(code);
                }
                return;
            }
            log('error', { code: code, msg: el.error && el.error.message });
            fire('error', [{ type: code === 2 ? 'NETWORK_ERROR' : code === 3 ? 'MEDIA_DECODE_ERROR' : 'MEDIA_NOT_SUPPORTED' }]);
        }

        function applyRate() {
            if (!el) {
                return;
            }
            try {
                el.defaultPlaybackRate = rate; // a new source starts at it (the load algorithm resets playbackRate)
                el.playbackRate = rate;
                el.preservesPitch = el.webkitPreservesPitch = el.mozPreservesPitch = true;
            } catch (e) { /* older engines */ }
        }

        function applyVolume() {
            if (!el) {
                return;
            }
            var v = Math.min(1, Math.max(0, userVolume * gain));
            if (Math.abs(el.volume - v) > 0.0001) {
                el.volume = v;
            }
            if (graph && SAFARI) {
                graph.volume.gain.value = el.muted ? 0 : v;
            }
        }

        // A place in the file, in ticks: the element's time in direct play, otherwise a new stream from there.
        function seekFile(ticks) {
            if (!opts) {
                return;
            }
            var ms = Math.max(0, ticks / 10000);
            if (self.seekable()) {
                pendingStartS = null;
                el.currentTime = streamSeconds(ms);
            } else {
                deps.playbackManager.seek(Math.floor(ms * 10000), self);
            }
        }

        // ---- what jellyfin-web asks of a player

        self.canPlayMediaType = function (mediaType) {
            return (mediaType || '').toLowerCase() === 'audio';
        };

        self.canPlayItem = function (item) {
            return !!item && item.Type === 'AudioBook';
        };

        self.getDeviceProfile = function (item, options) {
            var base = appHost && typeof appHost.getDeviceProfile === 'function' ? appHost.getDeviceProfile(item, options) : null;
            return Promise.resolve(base).then(deviceProfile);
        };

        self.play = function (streamInfo) {
            var a = element();
            opts = streamInfo;
            var transcode = streamInfo.playMethod === 'Transcode';
            var startTicks = streamInfo.playerStartPositionTicks || 0;
            startMs = transcode ? startTicks / 10000 : 0;
            offsetMs = (streamInfo.transcodingOffsetTicks || 0) / 10000;
            absolute = null;
            pendingStartS = !transcode && startTicks > 0 ? startTicks / TICKS : null;
            finalAt = null;
            pausedAt = 0;
            errorsLive = false;
            if (cutShort && (!streamInfo.item || cutShort.id !== streamInfo.item.Id)) {
                cutShort = null;
            }
            log('play', { item: streamInfo.item && streamInfo.item.Id, method: streamInfo.playMethod, startS: Math.round(startTicks / TICKS) });
            var remote = streamInfo.mediaSource && streamInfo.mediaSource.IsRemote;
            if (remote) {
                a.removeAttribute('crossorigin');
            } else {
                a.crossOrigin = 'anonymous'; // as Jellyfin's own player: Web Audio can read it (the voice boost)
            }
            if ('audioSession' in navigator) {
                try {
                    navigator.audioSession.type = 'playback'; // Safari: the sound goes on in the background
                } catch (e) { /* read-only */ }
            }
            a.src = streamInfo.url + (pendingStartS ? '#t=' + pendingStartS : '');
            applyRate();
            applyVolume();
            var p = a.play();
            var failed = new Promise(function (resolve, reject) {
                failStart = function (code) {
                    var e = new Error('media error ' + code);
                    e.name = code === 4 ? 'NotSupportedError' : code === 3 ? 'MediaDecodeError' : 'NetworkError';
                    reject(e);
                };
            });
            var started = function () {
                if (opts === streamInfo) {
                    errorsLive = true;
                    failStart = null;
                }
            };
            return Promise.race([p && p.then ? p : Promise.resolve(), failed]).then(started, function (e) {
                var name = ((e && e.name) || '').toLowerCase();
                if (name === 'notallowederror' || name === 'aborterror') {
                    started();
                    return undefined; // blocked until a tap (the listener can press play), or replaced by a newer source
                }
                if (opts === streamInfo) {
                    failStart = null;
                }
                throw e;
            });
        };

        self.stop = function (destroyPlayer) {
            if (el && opts) {
                stopped();
            }
            if (destroyPlayer) {
                self.destroy();
            }
            return Promise.resolve();
        };

        // The element stays (it is reused: an app's WebView lets an element play without a tap once it has played).
        self.destroy = function () {
            if (el) {
                opts = null;
                pausedAt = 0;
                // Once only: jellyfin-web's Stop is stop(true, true), and stop() has just emptied the element. A second
                // load() in the same task would drop the 'pause' and 'emptied' that the first one queued, and fire none
                // of its own, so a Stop would show no element events at all.
                if (el.getAttribute('src') !== null) {
                    clearElement();
                }
            }
        };

        // The stream's time in ms: jellyfin-web adds transcodingOffsetTicks to it (its getCurrentTicks). Set: a place in
        // the file (its changeStream, only when seekable()).
        self.currentTime = function (ms) {
            if (ms != null) {
                if (opts && el) {
                    pendingStartS = null;
                    el.currentTime = streamSeconds(Math.max(0, ms));
                }
                return undefined;
            }
            var at = opts ? fileMs() : finalAt;
            return at != null ? at - addedMs() : 0;
        };

        // What jellyfin-web adds to currentTime() (its getCurrentTicks): the transcodingOffsetTicks of the stream it
        // holds, kept on the player (its getPlayerData), and nothing once it has let go of it. Usually that is the
        // stream playing; but after a seek before the first stream plays, jellyfin-web goes back to the first one (its
        // start handler runs when that play() settles, replaced), and its offset would put every report off.
        function addedMs() {
            if (!('streamInfo' in self)) {
                return offsetMs;
            }
            var held = self.streamInfo;
            return held ? (held.transcodingOffsetTicks || 0) / 10000 : 0;
        }

        self.duration = function () {
            var rt = runtimeMs();
            if (rt > 0) {
                return rt;
            }
            return el && el.duration > 0 && isFinite(el.duration) ? el.duration * 1000 : null;
        };

        // Direct play seeks in the file; a transcode can't (jellyfin-web asks the server for a new stream from there).
        self.seekable = function () {
            if (!direct() || !el || !el.seekable || !el.seekable.length) {
                return false;
            }
            return el.seekable.end(0) - el.seekable.start(0) > 0;
        };

        self.getBufferedRanges = function () {
            var out = [], b = el && opts ? el.buffered : null;
            for (var i = 0; b && i < b.length; i++) {
                var s = b.start(i), e = b.end(i);
                if (isFinite(s) && isFinite(e)) {
                    var shift = absolute || startMs === 0 ? 0 : startMs / 1000;
                    out.push({ start: Math.floor((s + shift) * TICKS), end: Math.floor((e + shift) * TICKS) });
                }
            }
            return out;
        };

        self.currentSrc = function () {
            return opts ? opts.url : null;
        };

        self.pause = function () {
            if (el) {
                el.pause();
            }
        };

        self.unpause = function () {
            if (el && opts) {
                var p = el.play();
                if (p && p.catch) {
                    p.catch(function (e) { log('unpause refused', String(e && e.name)); });
                }
            }
        };

        // A retry after an error.
        self.resume = function () {
            self.unpause();
        };

        self.paused = function () {
            return el && opts ? el.paused : false;
        };

        // Jellyfin's own speed controls (its menu, the speed keys, a remote's command): kept for the book by DogEar.
        self.setPlaybackRate = function (value) {
            var r = parseFloat(value);
            if (!(r > 0)) {
                return;
            }
            rate = r;
            applyRate();
            if (typeof hub.rateChosen === 'function') {
                hub.rateChosen(r);
            }
        };

        self.getPlaybackRate = function () {
            return rate;
        };

        self.getSupportedPlaybackRates = function () {
            return SPEEDS.map(function (r) { return { name: r + 'x', id: r }; });
        };

        // The volume on Jellyfin's scale (0-100), with the curve its own players use. Changes come only through these
        // (the element is hidden): each is saved as the listener's, as Jellyfin's own players do, and reported.
        self.setVolume = function (val) {
            var v = Math.min(100, Math.max(0, parseFloat(val) || 0));
            userVolume = Math.pow(v / 100, 3);
            if (userVolume && appSettings && typeof appSettings.set === 'function') {
                appSettings.set('volume', userVolume);
            }
            applyVolume();
            fire('volumechange');
        };

        self.getVolume = function () {
            return Math.min(Math.round(Math.pow(userVolume, 1 / 3) * 100), 100);
        };

        self.volumeUp = function () {
            self.setVolume(Math.min(self.getVolume() + 2, 100));
        };

        self.volumeDown = function () {
            self.setVolume(Math.max(self.getVolume() - 2, 0));
        };

        self.setMute = function (mute) {
            element().muted = !!mute;
            applyVolume();
            fire('volumechange');
        };

        self.isMuted = function () {
            return el ? el.muted : false;
        };

        // One audio track, no subtitles.
        self.canSetAudioStreamIndex = function () {
            return false;
        };

        self.setSubtitleStreamIndex = function () {};

        self.isAirPlayEnabled = function () {
            return false;
        };

        self.supports = function (feature) {
            return feature === 'PlaybackRate';
        };

        // ---- the voice boost's sound path

        // A compressor plus make-up gain that lifts quiet narration and tames loud passages. An element can be routed
        // into Web Audio only once and stays routed, so the path is built once, from a tap (a context created without
        // one would start silent), and the boost is switched in and out of it. Never on iOS: Web Audio breaks speed
        // and pitch there. Built through AudioContext's own createMediaElementSource, so the Web Client Fixes plugin
        // (which keeps Android's audio output awake) sees the context.
        function buildGraph() {
            var AC = audioContextClass();
            var ctx = new AC();
            var source = ctx.createMediaElementSource(el);
            var input = ctx.createGain(), output = ctx.createGain(), volume = ctx.createGain();
            var comp = ctx.createDynamicsCompressor(), makeup = ctx.createGain();
            comp.threshold.value = -32;
            comp.knee.value = 12;
            comp.ratio.value = 4;
            comp.attack.value = 0.005;
            comp.release.value = 0.3;
            makeup.gain.value = 2; // about +6 dB
            source.connect(input);
            output.connect(volume);
            volume.connect(ctx.destination);
            graph = { ctx: ctx, input: input, output: output, volume: volume, comp: comp, makeup: makeup, on: false };
            route(false);
            applyVolume();
            log('sound path built', { state: ctx.state });
        }

        function route(on) {
            graph.input.disconnect();
            graph.comp.disconnect();
            graph.makeup.disconnect();
            if (on) {
                graph.input.connect(graph.comp);
                graph.comp.connect(graph.makeup);
                graph.makeup.connect(graph.output);
            } else {
                graph.input.connect(graph.output);
            }
            graph.on = on;
        }

        // ---- for DogEar (audiobooks.js)

        hub.player = self;
        hub.deps = deps;

        // The item playing (jellyfin-web's), or null.
        hub.item = function () {
            return opts ? opts.item || null : null;
        };

        // The element, whatever it holds (null until the first file).
        hub.element = function () {
            return el;
        };

        // Where it is in the file playing, in ticks (null when nothing plays).
        hub.position = function () {
            var ms = fileMs();
            return ms == null ? null : Math.floor(ms * 10000);
        };

        // The file's real length in ticks, where the element knows it (direct play), else 0.
        hub.fileLength = function () {
            return direct() && el.duration > 0 && isFinite(el.duration) ? Math.floor(el.duration * TICKS) : 0;
        };

        hub.seek = seekFile;

        hub.rate = function () {
            return rate;
        };

        // DogEar's own speed control (it keeps the book's speed itself).
        hub.setRate = function (r) {
            if (r > 0) {
                rate = r;
                applyRate();
            }
        };

        // The sleep timer's fade: a share of the listener's volume (1: all of it).
        hub.setGain = function (g) {
            gain = Math.min(1, Math.max(0, g));
            applyVolume();
        };

        hub.boostAvailable = function () {
            return !!audioContextClass() && !IOS;
        };

        // Voice boost on or off; false when it can't be (no Web Audio, iOS, or no sound path yet and not from a tap).
        hub.boost = function (on, fromTap) {
            if (!el || !hub.boostAvailable()) {
                return false;
            }
            if (!graph) {
                if (!on) {
                    return true; // off already
                }
                if (!fromTap) {
                    return false;
                }
                try {
                    buildGraph();
                } catch (e) {
                    log('sound path failed', String(e));
                    return false;
                }
            }
            if (graph.ctx.state === 'suspended' && graph.ctx.resume) {
                graph.ctx.resume();
            }
            route(!!on);
            return true;
        };

        hub.boostOn = function () {
            return !!(graph && graph.on);
        };

        // The sound path's context state, for diagnostics ('none' without one).
        hub.contextState = function () {
            return graph ? graph.ctx.state : 'none';
        };

        if (typeof hub.ready === 'function') {
            hub.ready(self);
        }
    }

    // ---- the device profile

    // The device's profile (appHost's) for the files this player plays, with three changes:
    // - Without HLS for audio: a progressive stream plays in a plain element, and a seek in a transcode asks for a new
    //   stream from there (seekable() is false for them).
    // - MP4 audio (m4b, m4a) in every codec the element plays there: jellyfin-web's own profile plays them only in AAC,
    //   so an Opus m4b (what Combine or convert makes) or an MP3 or FLAC one would go to the server, which remuxes a
    //   codec the profile names elsewhere into MPEG-TS, a stream an audio element can't play.
    // - Where the profile lets every audio file play as it is (the desktop app's, made for its mpv player, which plays
    //   anything), what this element can play instead: Qt's official Windows and macOS builds have no AAC, for one.
    function deviceProfile(base) {
        var p = base ? JSON.parse(JSON.stringify(base)) : { MaxStreamingBitrate: 120000000, MaxStaticBitrate: 100000000, MusicStreamingTranscodingBitrate: 384000, DirectPlayProfiles: [], TranscodingProfiles: [], ContainerProfiles: [], CodecProfiles: [], SubtitleProfiles: [] };
        p.DirectPlayProfiles = p.DirectPlayProfiles || [];
        p.TranscodingProfiles = p.TranscodingProfiles || [];
        var anything = !base || p.DirectPlayProfiles.some(function (d) { return d.Type === 'Audio' && !d.Container; });
        if (anything) {
            var own = elementProfiles();
            p.DirectPlayProfiles = p.DirectPlayProfiles.filter(function (d) { return d.Type !== 'Audio'; }).concat(own.direct);
            p.TranscodingProfiles = p.TranscodingProfiles.filter(function (t) { return t.Type !== 'Audio'; }).concat(own.transcode);
            return p;
        }
        p.DirectPlayProfiles = p.DirectPlayProfiles.concat(elementProfiles().direct.filter(function (d) { return d.Container === MP4; }));
        p.TranscodingProfiles = p.TranscodingProfiles.filter(function (t) {
            return !(t.Type === 'Audio' && t.Protocol === 'hls');
        });
        if (!p.TranscodingProfiles.some(function (t) { return t.Type === 'Audio'; })) {
            p.TranscodingProfiles = p.TranscodingProfiles.concat(elementProfiles().transcode);
        }
        return p;
    }

    var MP4 = 'mp4,m4a,m4b,mov';

    // What an audio element here can play, asked of the element itself.
    function elementProfiles() {
        var a = document.createElement('audio');
        var can = function (type) {
            try {
                return !!(a.canPlayType && a.canPlayType(type).replace(/no/, ''));
            } catch (e) {
                return false;
            }
        };
        var mp4 = [['aac', 'mp4a.40.2'], ['mp3', 'mp4a.6B'], ['flac', 'flac'], ['opus', 'opus'], ['alac', 'alac']]
            .filter(function (c) { return can('audio/mp4; codecs="' + c[1] + '"'); })
            .map(function (c) { return c[0]; });
        var direct = [];
        if (mp4.length) {
            direct.push({ Container: MP4, AudioCodec: mp4.join(','), Type: 'Audio' });
        }
        if (can('audio/mpeg')) {
            direct.push({ Container: 'mp3', AudioCodec: 'mp3', Type: 'Audio' });
        }
        if (can('audio/aac')) {
            direct.push({ Container: 'aac', AudioCodec: 'aac', Type: 'Audio' });
        }
        if (can('audio/flac')) {
            direct.push({ Container: 'flac', Type: 'Audio' });
        }
        var ogg = [['opus', 'opus'], ['vorbis', 'vorbis']].filter(function (c) { return can('audio/ogg; codecs="' + c[1] + '"'); })
            .map(function (c) { return c[0]; });
        if (ogg.length) {
            direct.push({ Container: 'ogg,oga', AudioCodec: ogg.join(','), Type: 'Audio' });
        }
        if (can('audio/webm; codecs="opus"')) {
            direct.push({ Container: 'webm', AudioCodec: 'opus', Type: 'Audio' });
        }
        if (can('audio/wav')) {
            direct.push({ Container: 'wav', Type: 'Audio' });
        }
        var format = can('audio/aac') ? 'aac' : 'mp3';
        var transcode = ['Streaming', 'Static'].map(function (context) {
            return { Container: format, Type: 'Audio', AudioCodec: format, Context: context, Protocol: 'http', MaxAudioChannels: '2' };
        });
        return { direct: direct, transcode: transcode };
    }
})();
