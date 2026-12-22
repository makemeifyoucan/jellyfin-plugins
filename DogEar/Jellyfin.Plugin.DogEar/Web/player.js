/*
 * DogEar's audio player, inside jellyfin-web. Injected by the server ahead of jellyfin-web's own scripts, with
 * audiobooks.js after it (see WebClientInjection).
 *
 * jellyfin-web loads every name in config.json's plugin list from window (the server adds "DogEarPlayer"; when it's
 * left out, the player adds itself), constructs it with its parts (playbackManager, appHost, appSettings, toast...) and
 * registers it. A plugin of type 'mediaplayer' becomes one of playbackManager's players, the way the Android app adds
 * its own. Players are tried by priority, lowest first: Jellyfin's own audio player is 1, the desktop app's mpv player
 * 0, so this one (-0.5) plays what it says it can (canPlayItem): audiobook files.
 *
 * jellyfin-web still keeps the queue (one item per file), asks the server how to stream each file, reports progress,
 * draws the now-playing bar, runs the lock screen and the Android notification, and handles remote control. What this
 * player owns: the audio element, the position it reports (right for every kind of stream, and where a seek goes from
 * the moment it is asked, so nothing has to guess it afterwards), when a file ends, its speed (kept from file to file),
 * the volume, smart rewind after a pause, and the voice boost's sound path.
 *
 * It also works around the bugs of Jellyfin's (jellyfin-web's, the apps') that reach books in it (see "Jellyfin's
 * bugs"), for this player and its element only (letGoOther gets Jellyfin's audio player out of the way, without acting
 * on it, when a book's start after a song never comes): Jellyfin's own players are the Web Client Fixes plugin's to
 * repair, and the two never look for each other. Where both hook the same shared object (playbackManager's play,
 * nextTrack, previousTrack, setCurrentPlaylistItem, stop, seek, pause, unpause and playPause, Events.trigger), each
 * hook goes on to the one it found, and acts only for its own player.
 *
 * window.__dogearPlayer is how audiobooks.js reaches it (see "for DogEar", at the end of the player), and how the
 * player reaches DogEar: through the hooks audiobooks.js sets on it (hub.log, hub.rewindSeconds, hub.ended,
 * hub.started, hub.seeked, hub.rateChosen and hub.ready).
 *
 * One script, one closure: constants, what the device has, the page's clock (hub.clock), DogEar's answers until the
 * player is made and the one wrapper of Events.trigger (onTrigger), then five parts (marked "// ===="), some in sections
 * (marked "// ----"). The first three are the player's constructor (DogEarPlayer) and share its state; the other two are
 * outside it.
 *   the player          (its state first) where it is in the file · the element · smart rewind ·
 *                       a file's end, a stop, an error · how a start went · speed and volume · where a seek lands ·
 *                       what jellyfin-web asks of a player, and its controls · the voice boost's sound path
 *   Jellyfin's bugs     the sound path's sleep (Android) · the Android app's audio output ·
 *                       a book started without a tap · a leftover player after a video · changes of item ·
 *                       a start elsewhere as a file loads · a stop between two items ·
 *                       a stop during a stream change · a pause between two files · a pause as a file comes ·
 *                       a failing 'playbackstop' listener · the TV remote's Pause key · KDE Plasma's media controls ·
 *                       set up as the player is made
 *   for DogEar          what audiobooks.js asks of the player, then hub.ready
 *   registration        (the name jellyfin-web asks for, on window) when jellyfin-web leaves it out
 *   the device profile  appHost's, for the files this player plays (getDeviceProfile)
 */
(function () {
    'use strict';
    if (window.DogEarPlayer) {
        return;
    }

    // Jellyfin's positions and lengths are in ticks: TICKS to the second, TICKS_PER_MS to the millisecond.
    var TICKS = 10000000;
    var TICKS_PER_MS = TICKS / 1000;
    // The speeds offered: DogEar's speed menu and Jellyfin's own (its menu and the keyboard's speed keys).
    var SPEEDS = [0.75, 0.9, 1, 1.1, 1.2, 1.25, 1.3, 1.5, 1.75, 2, 2.5, 3];
    // A natural end further than this from the file's length, or than a fifth of a short file, is a stream cut short (a
    // transcode stopped, the server restarting), not the end of the file: as on the server (PlaybackMonitor's
    // LastFileEndTicks, and its fifth at a Stop). See ended for its retry.
    var FILE_END_SLACK_MS = 2 * 60 * 1000;
    var IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);
    // Safari ignores an element's volume once it is routed into Web Audio: the volume goes on the sound path too.
    var SAFARI = /^((?!chrome|chromium|android|crios|fxios|edg).)*safari/i.test(navigator.userAgent);

    function audioContextClass() {
        return window.AudioContext || window.webkitAudioContext || null;
    }

    // Voice boost needs Web Audio, and is never offered on iOS (Web Audio breaks speed and pitch there).
    function boostAvailable() {
        return !!audioContextClass() && !IOS;
    }

    // The Android app: its NativeInterface bridge is in place before the page loads (LG's webOS app, which has a
    // NativeShell too, has none).
    function androidApp() {
        return !!window.NativeInterface;
    }

    function noop() {}

    var hub = window.__dogearPlayer = window.__dogearPlayer || {};
    hub.speeds = SPEEDS;

    // The page's clock for the times both scripts compare (dogear-clock-deadlines): Date.now() plus how far the device's
    // clock went back so far, so a set back stretches no wait. Never back (the time from the last reading to a set back
    // is lost); a jump forward passes. Not performance.now(), which stops while a phone suspends the page.
    var clockBack = 0, clockLast = 0;
    hub.clock = function () {
        var now = Date.now() + clockBack;
        if (now < clockLast) {
            clockBack += clockLast - now;
            now = clockLast;
        }
        return (clockLast = now);
    };
    // What DogEar (audiobooks.js) asks of the player, answered as for a player with nothing loaded until jellyfin-web
    // has made it: no item, no element, plain speed, no sound path. The player puts its own in when it is made (and
    // sets hub.player).
    hub.item = hub.element = hub.position = function () {
        return null;
    };
    hub.fileLength = function () {
        return 0;
    };
    hub.rate = function () {
        return 1;
    };
    hub.seek = hub.setRate = hub.setGain = hub.watch = noop;
    hub.boost = hub.boostOn = hub.wake = hub.changing = hub.seeking = hub.moving = function () {
        return false;
    };
    hub.contextState = function () {
        return 'none';
    };
    hub.lastStop = hub.picks = hub.starts = function () {
        return 0;
    };
    hub.picksSince = function () {
        return [];
    };
    hub.picked = noop;
    hub.stoppedFor = function () {
        return '';
    };
    hub.boostAvailable = boostAvailable;

    // jellyfin-web's Events.trigger runs for every event on the page. player.js wraps it once, for good, with one
    // wrapper that holds a job per event type, each switched on and off as its part needs it: the watch on plugin
    // registrations (see "when jellyfin-web leaves it out") and the guard on this player's 'playbackstop' events (see
    // "a failing 'playbackstop' listener"). A job's handler(obj, args) returns true when it has called the event's
    // listeners itself; otherwise, and for every other event, the call goes on at once to the trigger the wrapper
    // found. The wrapper is never taken off: something may have wrapped it since (Web Client Fixes does), and then
    // putting back the trigger found does nothing, leaving the wrapper in the chain for a second one to go on top. So
    // an Events object gets one wrapper: one this script has wrapped is known here, whatever wraps it since, and one
    // whose trigger already carries the mark (__dogearStop, which Web Client Fixes' wrappers keep from the function
    // they wrap) has this script's wrapper in its chain, reached through another object (a second copy of the script
    // stops at its start). The jobs are this script's, whichever of its wrappers a call goes through.
    var triggerJobs = Object.create(null); // event type → handler
    var triggersWrapped = []; // the Events objects whose trigger this script has wrapped

    function onTrigger(ev, type, handler) {
        triggerJobs[type] = handler;
        if (!ev || triggersWrapped.indexOf(ev) >= 0 || typeof ev.trigger !== 'function' || ev.trigger.__dogearStop) {
            return;
        }
        var trigger = ev.trigger;
        var wrapper = function (obj, eventType, args) {
            var job = triggerJobs[eventType];
            if (job && job(obj, args)) {
                return undefined;
            }
            return trigger.apply(this, arguments);
        };
        wrapper.__dogearStop = true;
        triggersWrapped.push(ev);
        ev.trigger = wrapper;
    }

    function offTrigger(type) {
        delete triggerJobs[type];
    }

    // ================================================================ the player

    function DogEarPlayer(deps) {
        if (hub.player) {
            // Made once a page: asked for again, the one there is the answer (pluginManager then skips it: same id).
            return hub.player;
        }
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
        var absolute = null;      // whether a transcode's clock starts at the file's (true) or at 0; null: not known yet
        var pendingStartS = null; // direct play: the start position, until the element has gone there
        var startSeek = false;    // the element is seeking to that start (its 'seeking' is queued): no seek of the listener's
        var seekTo = null;        // {ms, from, at, element, n, late, held}: a seek on its way (see "where a seek lands")
        var finalAt = null;       // stopped: where in the file it stopped (ms), until the next file plays
        var stopping = false;
        var pausedAt = 0;         // when the listener paused (smart rewind)
        var heard = false;        // the file has played (kept from one of its streams to the next)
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

        // DogEar's hook hub[name], where audiobooks.js has set it, and its answer: a failure in it is thrown on its own
        // (for the console), so the player goes on with what it was doing.
        function tellDogEar(name, data) {
            if (typeof hub[name] === 'function') {
                try {
                    return hub[name](data);
                } catch (e) {
                    setTimeout(function () { throw e; }, 0);
                }
            }
            return undefined;
        }

        // ---- where it is in the file

        function runtimeMs() {
            var s = opts && opts.mediaSource, i = opts && opts.item;
            var t = (s && s.RunTimeTicks) || (i && i.RunTimeTicks) || 0;
            return t / TICKS_PER_MS;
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
            return t + shiftMs();
        }

        // How far the stream's clock is behind the file's, in ms: a transcode's relative clock starts at 0, not at startMs.
        function shiftMs() {
            return absolute || startMs === 0 ? 0 : startMs;
        }

        // The element's time (in s) for a place in the file (in ms).
        function streamSeconds(ms) {
            return (ms - shiftMs()) / 1000;
        }

        // The stream's length as the element knows it, in s (0 while it doesn't).
        function elementSeconds() {
            return el && el.duration > 0 && isFinite(el.duration) ? el.duration : 0;
        }

        // ---- the element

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
                heard = true;
                goToStart();
                routeForApp();
                fire('playing');
            });
            el.addEventListener('timeupdate', function () {
                if (opts && !stopping) {
                    fire('timeupdate');
                }
            });
            el.addEventListener('pause', function () {
                if (opts && !stopping && !el.ended) {
                    // the listener's Pause (not the stream's end): a change of this stream comes paused, as jellyfin-web
                    // asks for a new one at a seek, smart rewind's included, and a retry (changeStream), and its play()
                    // would undo the Pause (dogear-pause-lost-at-stream-change). No break for smart rewind before the
                    // start has played: nothing was heard, and the server has stepped its place back already
                    pausedAt = heard ? Date.now() : 0;
                    startPaused = true;
                }
                fire('pause');
            });
            el.addEventListener('play', function () {
                startPaused = false;
                elementPlayed();
                announceToPlasma();
                rewindAfterPause();
                fire('unpause');
            });
            el.addEventListener('seeking', function () {
                if (startSeek) {
                    startSeek = false;
                } else {
                    pausedAt = 0; // moved while paused: the listener picked the place
                }
            });
            el.addEventListener('seeked', function () {
                var s = seekTo;
                if (s && s.element && opts && !stopping) {
                    seekTo = null;
                    landed(s, fileMs());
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
                startSeek = true;
                el.currentTime = s;
            }
        }

        // ---- smart rewind

        // Smart rewind: on resuming after a pause, back a little, more the longer the break (DogEar's settings). Here, at
        // the element's play, every way of resuming gets it (the player, the now-playing bar, the lock screen, a headset).
        // Back from where the player is (placeMs); none after a seek asked while paused (seeking).
        function rewindAfterPause() {
            var away = pausedAt ? Date.now() - pausedAt : 0;
            pausedAt = 0;
            var secs = away && opts ? tellDogEar('rewindSeconds', away) : 0;
            if (secs > 0) {
                log('rewind', { s: secs, awayS: Math.round(away / 1000) });
                seekFile(Math.max(0, placeMs() - secs * 1000) * TICKS_PER_MS);
            }
        }

        // ---- a file's end, a stop, an error

        function ended() {
            if (!opts || stopping) {
                return;
            }
            if (self.isChangingStream) {
                log('end during a stream change'); // the new stream follows (see "a stop during a stream change")
                endAfterChange();
                return;
            }
            if (waitsForSeek('end', function () {
                if (el.ended) {
                    ended();
                }
            })) {
                return; // nor before that, while a seek's new stream is on its way (see "where a seek lands")
            }
            var at = fileMs(), rt = runtimeMs(), item = opts.item || {};
            // How much the retry of a stream cut short played before it ended too (Infinity: this one is no retry).
            var retryPlayed = cutShort && cutShort.id === item.Id ? Math.abs(cutShort.ms - at) : Infinity;
            // Direct play knows the file's real length: a VBR file's can fall short of the one Jellyfin measured. So can a
            // transcode's: a retry that finds nothing more to play, in the file's second half, is at its end.
            var full = direct() && elementSeconds()
                ? el.currentTime >= el.duration - 1
                : !(rt > 0) || at >= rt - Math.min(FILE_END_SLACK_MS, rt / (retryPlayed < 2000 ? 2 : 5));
            if (!full && retryPlayed >= 10000) {
                // Cut short: an error, which jellyfin-web answers with a new stream from here (or stops, reporting here).
                cutShort = { id: item.Id, ms: at };
                log('stream cut short', { at: Math.round(at), runtime: Math.round(rt) });
                fire('error', [{ type: 'NETWORK_ERROR' }]);
                return;
            }
            cutShort = null;
            // Played to its end: reported as the whole file, wherever the stream's last reading was.
            var endMs = full && rt > 0 ? rt : at;
            tellDogEar('ended', { itemId: item.Id, full: full, ticks: endMs * TICKS_PER_MS });
            stopped(endMs);
        }

        // An end skipped for a stream change is heard once a seek would be late, should no new stream have come: one
        // refused here as stale, or none (jellyfin-web's stopActiveEncodings failing leaves isChangingStream set:
        // playbackmanager.js 12.4 lines 1788-1791). A new stream replaces opts.
        function endAfterChange() {
            var held = opts;
            setTimeout(function () {
                if (opts === held && el.ended) {
                    self.isChangingStream = false;
                    ended();
                }
            }, SEEK_LANDS_MS);
        }

        // jellyfin-web reads currentTime() for the stop report in its 'stopped' handler, and again when it starts the
        // next file (onPlaybackChanging reports the stop a second time): both get where it stopped (finalAt), where a
        // seek on its way goes.
        function stopped(atMs) {
            var src = opts.url;
            finalAt = atMs != null ? atMs : placeMs();
            stopping = true;
            pausedAt = 0;
            heldOver = el.paused && !el.ended; // see "a pause between two files" (at its end a file pauses itself)
            el.pause();
            clearElement();
            try {
                fire('stopped', [{ src: src }]);
            } finally {
                // a listener failing in there (it goes on to the console) mustn't leave this player half stopped
                opts = null;
                stopping = false;
            }
        }

        function clearElement() {
            errorsLive = false;
            failStart = null;
            pendingStartS = null;
            startSeek = false;
            seekTo = null;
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
            if (waitsForSeek('error', function () {
                if (el.error) {
                    onError();
                }
            })) {
                return; // the old stream's, while a seek's new stream is on its way (see "where a seek lands")
            }
            log('error', { code: code, msg: el.error && el.error.message });
            fire('error', [{ type: code === 2 ? 'NETWORK_ERROR' : code === 3 ? 'MEDIA_DECODE_ERROR' : 'MEDIA_NOT_SUPPORTED' }]);
        }

        // ---- how a start went

        // How a stream's start went, for DogEar (hub.started), once its play() has settled: 'started' (it plays),
        // 'refused' (it waits for a tap, see "a book started without a tap"), 'interrupted' (paused, stopped or replaced
        // first) or 'failed' (jellyfin-web tries a transcode or gives up). And 'asleep', whether or not its play() has
        // settled, when it started into a sound path Android kept asleep through every wake (see "the sound path's
        // sleep"): silent, stuck. With the start its stream belongs to (its number), so DogEar can tell an older one's from its
        // own start's (jellyfin-web stops the old stream as it changes items, which interrupts a start still pending).
        var startAskedAt = 0; // the latest start's (its play(), not a stream change)
        var startsAsked = 0; // how many starts (hub.starts): the latest's number

        function tellStart(streamInfo, outcome, start) {
            tellDogEar('started', { itemId: streamInfo.item && streamInfo.item.Id, outcome: outcome, start: start });
        }

        // ---- speed and volume

        function setRate(r) {
            rate = r;
            applyRate();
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

        // ---- where a seek lands

        // A seek is known from the moment it is asked until it lands, and meanwhile the player is where it goes
        // (hub.position, and placeMs for currentTime): DogEar acts on the place picked, and jellyfin-web reports it and
        // skips on from it (seekRelative), not from where the old stream still plays. The element's own seek
        // (currentTime(ms), in direct play) lands at its 'seeked', and only that seek: not the element's way to a
        // start. Any other lands at the play() of jellyfin-web's new stream from there (changeStream: a transcode's
        // seek, or one asked before the element could seek), which it asks the server for while the old stream plays
        // on, and which fires no 'seeking'. Every seek is seen: DogEar's and the player's own (seekFile), and
        // jellyfin-web's (its slider, the lock screen, the notification, a remote's command), which go through
        // playbackManager.seek (watchSeeks) and, where the element can seek, on to currentTime(ms). DogEar hears of
        // each as it lands (hub.seeked: from where, to where, in ticks). One that hasn't landed in 15 s is late (the
        // server is slow, or jellyfin-web got no stream): the player is where its stream is meanwhile, and the seek
        // still lands should its stream come. While a new stream is on its way, the old one running out or failing is
        // no end of the file, nor an error (waitsForSeek). A seek's stream that comes once a newer seek has landed
        // isn't played (staleChange).
        var SEEK_LANDS_MS = 15000;
        var seeksWatched = null;
        var changesAsked = [], seeksMade = 0; // changes asked, all live and the last 20 old: {item, ms, n, retry, old}

        // A place in the file, in ticks: the element's time in direct play, otherwise a new stream from there.
        function seekFile(ticks) {
            if (!opts) {
                return;
            }
            var ms = Math.max(0, ticks / TICKS_PER_MS);
            if (self.seekable()) {
                self.currentTime(ms);
            } else {
                deps.playbackManager.seek(Math.floor(ms * TICKS_PER_MS), self);
            }
        }

        // A seek asked, to ms in the file (own: the element's own), from where the player is (where the seek before
        // it goes, if one is on its way). One asked while paused is the place the listener picked: no smart rewind from
        // it (the element's 'seeking' says so too, but a new stream fires none).
        function seeking(ms, own) {
            var s = seekOnItsWay();
            seekTo = { ms: Math.max(0, ms), from: s ? s.from : fileMs(), at: Date.now(), element: !!own, n: ++seeksMade };
            pausedAt = 0;
        }

        // Where the player is, in ms (null when nothing plays): where a seek on its way goes while jellyfin-web gets a
        // new stream from there, otherwise where the stream is (the element's own seek puts the element there at once).
        function placeMs() {
            var s = seekOnItsWay();
            return s && !s.element ? s.ms : fileMs();
        }

        // The seek on its way (not late), or null.
        function seekOnItsWay() {
            if (seekTo && !seekTo.late && Date.now() - seekTo.at >= SEEK_LANDS_MS) {
                log('seek late', { toS: Math.round(seekTo.ms / 1000) });
                seekTo.late = true;
            }
            return seekTo && !seekTo.late ? seekTo : null;
        }

        function landed(s, atMs) {
            supersede(s.n, !s.element);
            log('seeked', { fromS: Math.round(s.from / 100) / 10, toS: Math.round(atMs / 100) / 10 });
            tellDogEar('seeked', { from: Math.floor(s.from * TICKS_PER_MS), to: Math.floor(atMs * TICKS_PER_MS) });
        }

        // The changes asked up to n are superseded (old); a retry's only with a new stream (retries).
        function supersede(n, retries) {
            changesAsked.forEach(function (c) {
                c.old = c.old || (c.n <= n && (retries || !c.retry));
            });
        }

        // Whether the old stream's end or error (what) waits for a seek's new stream. jellyfin-web sets isChangingStream
        // only once the server has answered for the new stream, so the old one can run out or fail before that (a seek
        // back from near the end, a slow server, the old transcode stopped), at the file's end or cut short: none of
        // it is the file's end, nor an error to retry from the old place (jellyfin-web's retry would start where the old
        // stream is, and could replace the seek). The new stream follows, and its play() lands the seek. Should none
        // come before the seek is late (no answer, or one jellyfin-web only shows as an error), again() looks at the
        // element then, as the old stream left it; a stream coming after that finds the file stopped (staleChange). A
        // Stop meanwhile is heard as ever. The element's own seek brings no new stream: run past the end, it is the end.
        function waitsForSeek(what, again) {
            var s = seekOnItsWay(), held = opts;
            if (!s || s.element) {
                return false;
            }
            log(what + ' before a seek\'s stream', { toS: Math.round(s.ms / 1000) });
            s.held = held; // until the timer below: unpause plays nothing before it, late or not
            setTimeout(function () {
                s.held = null;
                if (opts === held) {
                    again();
                }
            }, s.at + SEEK_LANDS_MS - Date.now());
            return true;
        }

        // jellyfin-web's seeks for this player (playbackManager.seek: the one it names, else the current one), from its
        // first play on. They go on as they are, but for one meant for this player's file on its way: passed on naming
        // this player (see "a pause as a file comes").
        function watchSeeks() {
            var pm = deps.playbackManager;
            if (seeksWatched || !pm || typeof pm.seek !== 'function') {
                return;
            }
            seeksWatched = pm;
            var seek = pm.seek;
            pm.seek = function (ticks, player) {
                var t = Number(ticks), args = arguments;
                // Naming none, or the left-behind player (seekMs names the current one itself, 4019-4022) with a place
                // past 0: seekPercent works its place out from that empty player's length, 0 (4011-4017), and that seek
                // goes on as it came. fastForward and rewind come here named already.
                if ((!player || t > 0) && pauseIsMine(pm, player, true)) { // its file on its way (see "a pause as a file comes")
                    player = self;
                    args = [ticks, self];
                }
                if (opts && isFinite(t) && (player || pm._currentPlayer) === self) {
                    seeking(t / TICKS_PER_MS);
                }
                return seek.apply(this, args);
            };
        }

        // ---- what jellyfin-web asks of a player

        self.canPlayMediaType = function (mediaType) {
            return (mediaType || '').toLowerCase() === 'audio';
        };

        self.canPlayItem = function (item) {
            return !!item && item.Type === 'AudioBook';
        };

        self.getDeviceProfile = function (item, options) {
            var m = !options && !opts && self.canPlayItem(item) && moveUnderWay();
            if (m) {
                m.mine = true; // a start's profile: its file is on its way here (see "a pause as a file comes")
            }
            if (options && opts) {
                changesAsked.push({ item: item, ms: placeMs(), n: ++seeksMade, retry: !!options.isRetry });
                // a live note stays until superseded: its stream can come after 20 newer notes (a slow server)
                var olds = 0;
                changesAsked = changesAsked.reverse().filter(function (c) { return !c.old || ++olds <= 20; }).reverse();
            }
            var base = appHost && typeof appHost.getDeviceProfile === 'function' ? appHost.getDeviceProfile(item, options) : null;
            return Promise.resolve(base).then(deviceProfile);
        };

        // jellyfin-web's stream for this player (its getPlayerData is the player: `playbackmanager.js` 12.4 lines
        // 2163-2179), and the one it held before it last set it: a refused change of stream gives that back. Between
        // two files that is the ended file's stream, not the null this player holds: jellyfin-web keeps it when a next
        // file follows (lines 3585-3589), and that file's start reads its item (currentItem(activePlayer).ServerId, line
        // 3617), which would throw on none, and that file and every later play with it
        // (dogear-stale-change-between-files).
        // Every write counts, the player's own give-backs too: none may come between jellyfin-web's set and play().
        var heldNow = null, heldBefore = null;
        Object.defineProperty(self, 'streamInfo', {
            configurable: true,
            enumerable: true,
            get: function () { return heldNow; },
            set: function (v) { heldBefore = heldNow; heldNow = v; }
        });

        function fileAsked(streamInfo) {
            replaced(streamInfo);
            seekTo = null; // only jellyfin-web's change of the file's stream can be where a seek lands
            supersede(seeksMade, true);
            startAskedAt = Date.now();
            startsAsked++;
            heldOver = false;
            afterOther = !!leftBehind(watchedPm);
        }

        self.play = function (streamInfo) {
            if (streamChange(streamInfo) && staleChange(streamInfo)) {
                self.streamInfo = heldBefore; // jellyfin-web set it before play(): given back, so it reports nothing for it
                return Promise.resolve();
            }
            if (overtaken(streamInfo) || yields(streamInfo)) {
                return unanswered(streamInfo); // a Stop overtook it on its way, or another player plays by now
            }
            var a = element();
            watchPlaybackManager();
            watchSeeks();
            if (!streamChange(streamInfo)) {
                fileAsked(streamInfo);
            }
            opts = streamInfo;
            var transcode = streamInfo.playMethod === 'Transcode';
            var startTicks = streamInfo.playerStartPositionTicks || 0;
            startMs = transcode ? startTicks / TICKS_PER_MS : 0;
            absolute = null;
            pendingStartS = !transcode && startTicks > 0 ? startTicks / TICKS : null;
            startSeek = false;
            finalAt = null;
            pausedAt = streamChange(streamInfo) && startPaused ? pausedAt : 0; // kept paused: its break goes on
            errorsLive = false;
            streamStarting(streamInfo);
            var start = startsAsked;
            if (cutShort && (!streamInfo.item || cutShort.id !== streamInfo.item.Id)) {
                cutShort = null;
            }
            log('play', { item: streamInfo.item && streamInfo.item.Id, method: streamInfo.playMethod, startS: Math.round(startTicks / TICKS) });
            // As Jellyfin's own player: CORS for the server's files, so Web Audio can read them (the sound path), and none
            // for a remote site, which may not allow it. Once routed, though, the element stays routed, and media
            // fetched without CORS would reach the path as silence: a remote source then asks for CORS too, and where its
            // site refuses, it fails to load and jellyfin-web plays it through the server instead.
            var remote = streamInfo.mediaSource && streamInfo.mediaSource.IsRemote && otherOrigin(streamInfo.url);
            if (remote && !graph) {
                a.removeAttribute('crossorigin');
            } else {
                a.crossOrigin = 'anonymous';
            }
            if ('audioSession' in navigator) {
                try {
                    navigator.audioSession.type = 'playback'; // Safari: the sound goes on in the background
                } catch (e) { /* read-only */ }
            }
            a.src = streamInfo.url + (pendingStartS ? '#t=' + pendingStartS : '');
            applyRate();
            applyVolume();
            var p = startsPaused(streamChange(streamInfo)) ? null : a.play();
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
            // A seek on its way, or a late one, lands with jellyfin-web's new stream from there, once that is set up
            // (DogEar reads the place); another change of the file's stream (an older seek's, a retry) leaves it be.
            var seek = seekTo;
            if (seek && Math.abs(startTicks / TICKS_PER_MS - seek.ms) < 1000) {
                seekTo = null;
                landed(seek, startTicks / TICKS_PER_MS);
            }
            return Promise.race([p && p.then ? p : Promise.resolve(), failed]).then(function () {
                started();
                return emptied(streamInfo) ? (tellStart(streamInfo, 'interrupted', start), unanswered(streamInfo)) : tellStart(streamInfo, 'started', start);
            }, function (e) {
                var name = ((e && e.name) || '').toLowerCase();
                if (name === 'notallowederror' || name === 'aborterror') {
                    started();
                    if (name === 'notallowederror' && opts === streamInfo) {
                        startAtTap(streamInfo);
                    }
                    tellStart(streamInfo, name === 'notallowederror' ? 'refused' : 'interrupted', start);
                    if (name === 'aborterror' && emptied(streamInfo)) {
                        return unanswered(streamInfo); // a Stop overtook it as it loaded ("a stop between two items")
                    }
                    return undefined; // blocked until a tap (the listener can press play), or replaced by a newer source
                }
                if (opts === streamInfo) {
                    failStart = null;
                }
                tellStart(streamInfo, 'failed', start);
                throw e;
            });
        };

        function otherOrigin(url) {
            try {
                return new URL(url, location.href).origin !== location.origin;
            } catch (e) {
                return true;
            }
        }

        self.stop = function (destroyPlayer) {
            if (el && opts) {
                if (self.isChangingStream) {
                    // jellyfin-web would let this stop go unheard (see "a stop during a stream change")
                    log('stop during a stream change');
                    self.isChangingStream = false;
                }
                stopped();
            } else if (stopAsked) {
                stopBetween(); // jellyfin-web would let this stop go unheard (see "a stop between two items")
            }
            if (destroyPlayer) {
                self.destroy();
            }
            return Promise.resolve();
        };

        // The element stays (it is reused: an app's WebView lets an element play without a tap once it has played).
        self.destroy = function () {
            if (el) {
                if (opts) {
                    finalAt = placeMs(); // no stop() first (jellyfin-web's cancelPlayback): its progress timer reads on
                }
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

        // The stream's time in ms, where a seek on its way goes (placeMs): jellyfin-web adds transcodingOffsetTicks to
        // it (its getCurrentTicks). Set: a place in the file (its changeStream, only when seekable()).
        self.currentTime = function (ms) {
            if (ms != null) {
                if (opts && el) {
                    pendingStartS = null;
                    seeking(ms, true);
                    el.currentTime = streamSeconds(Math.max(0, ms));
                }
                return undefined;
            }
            var at = opts ? placeMs() : finalAt;
            return at != null ? at - addedMs() : 0;
        };

        // What jellyfin-web adds to currentTime() (its getCurrentTicks): the transcodingOffsetTicks of the stream it
        // holds, kept on the player (its getPlayerData), and nothing once it has let go of it. Usually that is the
        // stream playing; but after a seek before the first stream plays, jellyfin-web goes back to the first one (its
        // start handler runs when that play() settles, replaced), and its offset would put every report off.
        function addedMs() {
            var held = self.streamInfo;
            return held ? (held.transcodingOffsetTicks || 0) / TICKS_PER_MS : 0;
        }

        self.duration = function () {
            var rt = runtimeMs();
            if (rt > 0) {
                return rt;
            }
            return elementSeconds() ? elementSeconds() * 1000 : null;
        };

        // Direct play seeks in the file; a transcode can't (jellyfin-web asks the server for a new stream from there).
        self.seekable = function () {
            if (!direct() || !el || !el.seekable || !el.seekable.length) {
                return false;
            }
            return el.seekable.end(0) - el.seekable.start(0) > 0;
        };

        self.getBufferedRanges = function () {
            var out = [], b = el && opts ? el.buffered : null, shift = shiftMs() / 1000;
            for (var i = 0; b && i < b.length; i++) {
                var s = b.start(i), e = b.end(i);
                if (isFinite(s) && isFinite(e)) {
                    out.push({ start: Math.floor((s + shift) * TICKS), end: Math.floor((e + shift) * TICKS) });
                }
            }
            return out;
        };

        self.currentSrc = function () {
            return opts ? opts.url : null;
        };

        // ---- what jellyfin-web asks of a player: its controls

        self.pause = function () {
            if (!betweenFiles(true) && el) {
                pauseNext = moveUnderWay(); // see "a pause between two files"
                el.pause();
            }
        };

        self.unpause = function () {
            betweenFiles(false);
            pauseNext = startPaused = false;
            if (!el || !opts) {
                return;
            }
            var s = seekTo;
            if (el.ended && s && !s.element && (seekOnItsWay() || s.held === opts)) {
                // Ran out while a seek's new stream comes (waitsForSeek), or late with waitsForSeek's timer not run yet (a
                // hidden page's timers come late): play would replay it from its start.
                log('play before a seek\'s stream', { toS: Math.round(s.ms / 1000) });
                return;
            }
            var p = el.play();
            if (p && p.catch) {
                p.catch(function (e) { log('unpause refused', String(e && e.name)); });
            }
        };

        // A retry after an error.
        self.resume = function () {
            self.unpause();
        };

        self.paused = function () {
            return el && opts ? el.paused : pausedBetween();
        };

        // Jellyfin's own speed controls (its menu, the speed keys, a remote's command): kept for the book by DogEar.
        self.setPlaybackRate = function (value) {
            var r = parseFloat(value);
            if (!(r > 0)) {
                return;
            }
            setRate(r);
            tellDogEar('rateChosen', r);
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
        // and pitch there. In the Android app it is built (boost off) as soon as the element plays, in a context that
        // already runs (see "the Android app's audio output").
        function buildGraph(running) {
            var AC = audioContextClass();
            var ctx = running || new AC();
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
            if (typeof ctx.addEventListener === 'function') {
                ctx.addEventListener('statechange', sleepChanged); // Android putting it to sleep says so
            }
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

        // ================================================================ Jellyfin's bugs
        //
        // Bugs of jellyfin-web's and the apps' that reach books in this player. Elsewhere in this file: a remote source
        // keeps CORS once the element is routed (play), and the speed and the position survive every new stream
        // (applyRate, fileMs and addedMs), where jellyfin-web would lose them.

        function elementPlays() {
            return !!el && !!opts && !el.paused && !el.ended;
        }

        // fn at every tap or key press (the document's, before the page's own handlers) until the returned function stops it.
        function onTapOrKey(fn) {
            document.addEventListener('click', fn, true);
            document.addEventListener('keydown', fn, true);
            return function () {
                document.removeEventListener('click', fn, true);
                document.removeEventListener('keydown', fn, true);
            };
        }

        // Jellyfin's own player, stopped for a book after a song, stays current with nothing loaded until the book's
        // start is reported (`playbackmanager.js` 12.4 lines 3627-3635, 3366). A play refused here, or stopped as its
        // file loads, never is, and every later play then throws there (3617): that player is let go, as
        // removeCurrentPlayer would (945-950). That gets the player out of the way without acting on it (root
        // CLAUDE.md, One plugin per conversation; DogEar/CLAUDE.md). Only Jellyfin's own audio player, local and
        // holding nothing: jellyfin-web's (htmlaudioplayer) or the desktop app's mpv one (jellyfin-desktop
        // native/mpvAudioPlayer.js v2.0.0 line 43); its video player and readers are local players too.
        function leftBehind(pm) {
            try {
                var cur = pm && pm._currentPlayer, audio = cur && (cur.id === 'htmlaudioplayer' || cur.id === 'mpvaudioplayer');
                return audio && cur.isLocalPlayer && !pm.currentItem(cur) ? cur : null;
            } catch (e) {
                return null;
            }
        }

        function letGoOther(pm) {
            var cur = leftBehind(pm);
            if (!cur) {
                return;
            }
            pm._currentPlayer = null;
            if (typeof pm.setActivePlayer === 'function') {
                pm.setActivePlayer('localplayer');
            }
            log('let go of a player left with nothing loaded', cur.id);
            tellPlayerGone(pm, cur);
        }

        // jellyfin-web's word that no player is current any more. A listener's failure stays out of what led here (a
        // Stop, a play(), a cancelled play's own listeners).
        function tellPlayerGone(pm, was) {
            try {
                events.trigger(pm, 'playerchange', [null, null, was]);
            } catch (e) { /* jellyfin-web's trigger has no catch (utils/events.ts 12.4 line 41) */ }
        }

        // ---- the sound path's sleep (Android)

        // Android suspends a Web Audio context whenever something else takes the audio (a call, a video in the app's own
        // player, another app) and never wakes it, and the page isn't told: the element then plays into a sleeping
        // context, silent and stuck. The sound path is woken whenever the element plays, when the page comes back to the
        // front, when DogEar asks (hub.wake: Play pressed, while the tap still counts), at the next tap or key press where
        // Android wants one, and while the element plays into it asleep (see watchSleep). A start that stays asleep
        // through those wakes is told to DogEar (tellStart: 'asleep').
        var WAKES_WHILE_PLAYING = 2, WAKE_REST_MS = 10000;
        var lastWake = 0, sleepTimer = null, sleepWakes = 0, wakeOnTap = null;
        var ranFrom = 0;      // when the context was heard to run, until it is heard asleep
        var wakeTook = false; // one of the pair's wakes made it run
        var wakeRest = WAKE_REST_MS; // how long after its last wake a spent pair may be followed by a fresh one
        var startAsleep = null; // a stream starting, until its sound path is seen awake or it stops (see watchSleep)

        // The element's 'play' (see "the element"): the sound path woken, and watched while asleep (watchSleep).
        function elementPlayed() {
            wake('play');
            freshWakes(WAKE_REST_MS); // played again: a fresh pair, should its sound path stay asleep
            watchSleep();
        }

        function freshWakes(rest) {
            sleepWakes = 0;
            wakeTook = false;
            wakeRest = rest;
        }

        // A stream starting (play): a new file's hasn't been heard; and DogEar is told should it start into a sound path
        // that stays asleep.
        function streamStarting(streamInfo) {
            heard = heard && streamChange(streamInfo);
            startAsleep = streamInfo;
        }

        function asleep() {
            return !!graph && graph.ctx.state !== 'running' && graph.ctx.state !== 'closed';
        }

        function wake(reason) {
            if (!asleep() || typeof graph.ctx.resume !== 'function') {
                return false;
            }
            var ctx = graph.ctx, was = ctx.state;
            lastWake = Date.now();
            // The next tap tries again, should this one not take (Android may refuse, or answer only after a tap).
            wakeAtTap();
            try {
                Promise.resolve(ctx.resume()).then(function () {
                    if (ctx.state === 'running') {
                        log('sound path woken', { reason: reason, was: was });
                    }
                }, noop);
            } catch (e) { /* the tap tries again */ }
            return true;
        }

        function wakeAtTap() {
            if (wakeOnTap) {
                return;
            }
            wakeOnTap = onTapOrKey(function () {
                wakeOnTap();
                wakeOnTap = null;
                wake('tap'); // nothing when it woke meanwhile
            });
        }

        // The context's 'statechange': it fell asleep, or runs. A phone asleep hears it late, when it may be asleep again:
        // after a wake, the event itself says that the wake took.
        function sleepChanged() {
            wakeTook = wakeTook || sleepWakes > 0;
            if (asleep() && ranFrom && Date.now() - ranFrom >= wakeRest) {
                freshWakes(WAKE_REST_MS);
            }
            ranFrom = asleep() ? 0 : ranFrom || Date.now();
            watchSleep();
        }

        // The element plays into a sleeping context: its context fell asleep (sleepChanged), or the element started or went
        // on in one ('play': the element's clock may not move then, nor its play() settle). Woken, then again 3 s on while
        // it stays asleep (Android can say yes and leave it asleep), twice in all, and never sooner than 3 s after the last
        // wake. After those the next tap tries; and where one of them took (a call or another app's sound then took the
        // context again), so does a fresh pair once the last wake has had its rest (wakeRest), as the page hears nothing
        // when the system is done with it: 10 s, then 20 s, 40 s and each minute, so a long call isn't fought over, and
        // 10 s again once the context has run that long.
        function watchSleep() {
            clearTimeout(sleepTimer);
            if (!asleep() || !elementPlays()) {
                startAsleep = null;
                return;
            }
            var wait = lastWake + 3000 - Date.now();
            if (wait > 0) {
                sleepTimer = setTimeout(watchSleep, wait);
                return;
            }
            if (sleepWakes >= WAKES_WHILE_PLAYING) {
                log('sound path still asleep', { state: graph.ctx.state });
                if (startAsleep && startAsleep === opts) {
                    tellStart(startAsleep, 'asleep', startsAsked);
                }
                startAsleep = null;
                wakeAtTap();
                if (wakeTook) {
                    sleepTimer = setTimeout(function () {
                        if (Date.now() - lastWake >= wakeRest) { // no wake since (a tap's, refused)
                            freshWakes(Math.min(60000, wakeRest * 2));
                        }
                        watchSleep();
                    }, lastWake + wakeRest - Date.now());
                }
                return;
            }
            sleepWakes++;
            sleepTimer = setTimeout(watchSleep, 3000); // again, should this one not take
            wake('asleep while playing');
        }

        // ---- the Android app's audio output

        // The Android app plays a plain media element through a power-saving output with deep buffers: pause, seek, stop
        // and play take effect about half a second late, on the speaker and on Bluetooth. Played through Web Audio, the
        // element goes to the low-latency output and answers at once (jellyfin-web's own audio player does so with audio
        // normalization on). So there the element gets its sound path (the voice boost's, boost off) once it plays, in a
        // context that runs (the app's web view lets one start without a tap; otherwise at the next tap), and only while
        // it asks for CORS (Web Audio would get silence from media fetched without it). The context keeps the
        // low-latency output open while the app runs: some battery, as normalization's does.
        var routing = null; // the context waiting to run

        function routeForApp() {
            if (graph || routing || !androidApp() || !hub.boostAvailable() || !el.crossOrigin) {
                return;
            }
            var AC = audioContextClass(), ctx;
            try {
                ctx = new AC();
            } catch (e) {
                log('no sound path', String(e));
                return;
            }
            routing = ctx;
            whenRunning(ctx, function () {
                routing = null;
                if (graph || !el.crossOrigin) {
                    closeContext(ctx); // the voice boost built one meanwhile, or the element plays a remote source now
                    return;
                }
                try {
                    buildGraph(ctx);
                    log('routed for the low-latency output');
                } catch (e) {
                    log('sound path failed', String(e));
                    closeContext(ctx);
                }
            });
        }

        // fn() once ctx runs: at once if it does, else once resume() takes, tried again at each tap or key press.
        function whenRunning(ctx, fn) {
            var done = false, off = noop;
            var stop = function () {
                done = true;
                off();
            };
            var settle = function () {
                if (!done && ctx.state === 'running') {
                    stop();
                    fn();
                }
            };
            var resume = function () {
                if (ctx.state === 'closed') {
                    stop();
                    return;
                }
                try {
                    Promise.resolve(ctx.resume()).then(settle, noop);
                } catch (e) { /* the next tap tries again */ }
            };
            if (ctx.state === 'running') {
                settle();
                return;
            }
            off = onTapOrKey(resume);
            resume();
        }

        function closeContext(ctx) {
            try {
                if (typeof ctx.close === 'function') {
                    Promise.resolve(ctx.close()).then(noop, noop);
                }
            } catch (e) { /* already closed */ }
        }

        // ---- a book started without a tap (the Android app, jellyfin-android #2259)

        // The app's web view lets an element's first play() through only within a few seconds of a tap: a book started
        // from another device ("Play on" this phone), or whose start took a while, is refused, and waits paused. The next
        // tap that isn't on a control (those do their own thing, Jellyfin's play button among them), or the next key
        // press, starts it, once the page's own handlers have had that tap, if the same stream still waits paused.
        var tapStarts = null; // the stream the next tap starts
        var stopTapStart = null;

        function startAtTap(streamInfo) {
            if (!androidApp()) {
                return; // browsers let a page play once it has had any tap, and their users press play
            }
            if (!tapStarts) {
                stopTapStart = onTapOrKey(tapToStart);
            }
            tapStarts = streamInfo;
        }

        function tapToStart(e) {
            var waiting = tapStarts;
            if (!waiting || leftToPage(e)) {
                return;
            }
            tapStarts = null;
            stopTapStart();
            setTimeout(function () {
                if (opts !== waiting || !el.paused) {
                    return; // stopped or replaced since, or started by that tap's own handler
                }
                var p = el.play();
                if (p && typeof p.then === 'function') {
                    p.then(function () {
                        log('started at a tap');
                    }, function (err) {
                        if (err && err.name === 'NotAllowedError' && opts === waiting) {
                            startAtTap(waiting);
                        }
                    });
                }
            }, 0);
        }

        // A tap on a control (a button, link or field), or a key that goes back or types: the page's to handle.
        function leftToPage(e) {
            if (e.type === 'keydown') {
                return /^(Escape|Backspace|GoBack|BrowserBack)$/.test(e.key || '') || /^(INPUT|TEXTAREA|SELECT)$/.test((e.target && e.target.tagName) || '');
            }
            return !!(e.target && e.target.closest && e.target.closest('button, a[href], input, select, textarea, [role="button"]'));
        }

        // ---- a leftover player after a video (the Android app, jellyfin-web #8900)

        // Starting a video while a book plays has playbackManager stop this player with its 'stopped' event unbound
        // (onPlaybackChanging, whichever way the play came: playbackManager.play, nextTrack, the queue): it clears the
        // stream it held for this player, then announces the stop, naming the video as the next item. The video goes to
        // the app's own player, which keeps its own playlist and never becomes current, so this player stays current with
        // nothing loaded. The next play throws inside jellyfin-web (onPlaybackChanging reads currentItem(...).ServerId),
        // which swallows it: nothing plays until the app restarts. jellyfin-web leaves this player so nowhere else, and
        // that stop is always heard here (from this player's first play on, before it can be the one stopped): this player
        // is let go right there, at a stop of its own that names an item it doesn't play (canPlayItem) and leaves it
        // current with nothing loaded. Where that item's player becomes current as it plays (Jellyfin's own, in a
        // browser), it is let go only a moment before jellyfin-web would replace it. A change to another book, or to the
        // book's next file (whose first stop leaves jellyfin-web holding the file that ended), never qualifies. Should a
        // player be left over some other way all the same, it is let go before the next play, unless a change of item is
        // under way, when this player looks the same for a moment (see "changes of item").
        //
        // Let go, it goes with its target, as setCurrentPlayerInternal keeps them: playbackManager keeps the current
        // player's target apart from _currentPlayer, and announces no change to a player whose target is the one it still
        // holds (`playbackmanager.js` setCurrentPlayerInternal, triggerPlayerChange: 12.4 lines 953 and 67), so the next
        // start of this player would announce nothing, and the now-playing bar, once released, would stay down.
        // setActivePlayer('localplayer') with no player current clears the target and announces nothing (line 805).
        //
        // Let go at that stop, no player is current until the new item starts. A Stop in that time still reaches this
        // player (see "a stop between two items"). Should playbackManager give up on the new item instead
        // (cancelPlayback: the server refused it, say, or had no stream for it), it finds no player current, so it
        // neither removes this one nor announces the player change (`playbackmanager.js` cancelPlayback,
        // removeCurrentPlayer: 12.4 lines 2419 and 945), and the now-playing bar and the media session (Android's
        // notification), which follow playerchange, stay on the book. The change it would have announced, had this player
        // not been let go, is announced here.
        function leftover(pm) {
            try {
                return !opts && pm._currentPlayer === self && !pm.currentItem(self);
            } catch (e) {
                return false;
            }
        }

        function letGo(pm, why) {
            if (!leftover(pm)) {
                return false;
            }
            pm._currentPlayer = null;
            if (typeof pm.setActivePlayer === 'function') {
                pm.setActivePlayer('localplayer');
            }
            log('let go of the leftover player', why);
            return true;
        }

        var letGoChange = false; // the change of item noted last (changeAt) began with this player let go at its stop

        // playbackManager's 'playbackstop' naming a next item (as the change of item is noted): whether this player
        // stopped for an item another player plays, and was let go.
        function stoppedForAnother(pm, info) {
            return info.player === self && !self.canPlayItem(named) && letGo(pm, 'stopped for another player');
        }

        // The change of item under way began with this player let go at its stop, and no player is current yet.
        function letGoUnderWay(pm) {
            return letGoChange && !pm._currentPlayer && changePastStop();
        }

        // playbackManager's 'playbackcancelled' (before the change is noted as over): see the top of this section.
        function cancelledAfterLetGo(pm) {
            if (letGoUnderWay(pm)) {
                log('player change announced after a cancelled play');
                tellPlayerGone(pm, self);
            }
        }

        // ---- changes of item

        // Every change of item looks the same for a moment: the old item stopped, the new one set only once the server has
        // answered, this player holding nothing, or the old item, until it plays. jellyfin-web is changing items from
        // playbackManager.play until its promise settles, and from a stop that names a next item until playbackstart,
        // playbackcancelled, playbackerror or a Stop that ends it (see "a stop between two items"); 15 s at most either
        // way, as some changes end with no event at all (onPlaybackStopped goes on to a video only with the user's
        // autoplay on, and to nothing when the user can't be fetched). DogEar asks it (hub.changing: its book's player,
        // empty then, is between two items, not stopped), and so do a Stop between two items and the look for a leftover
        // player before each play.
        var PLAY_SETTLES = 15000;
        var watchedPm = null, playsUnderWay = [], changeAt = 0;
        var picks = [], picksMade = 0; // see picked

        // Until when a change of item is under way at the latest (Date.now's ms), 0 when none is.
        function changeUnderWay() {
            var now = Date.now();
            playsUnderWay = playsUnderWay.filter(function (at) { return now - at < PLAY_SETTLES; });
            if (changeAt && now - changeAt >= PLAY_SETTLES) {
                changeAt = 0;
            }
            var latest = Math.max.apply(Math, playsUnderWay.concat(changeAt));
            return latest > 0 ? latest + PLAY_SETTLES : 0;
        }

        // A change of item past its stop (changeAt, forgotten after PLAY_SETTLES), not just a play asked for.
        function changePastStop() {
            changeUnderWay();
            return changeAt > 0;
        }

        // What was asked of playbackManager, in order (hub.picks counts it, hub.picksSince lists it, the last 20 kept): each
        // Stop of what plays, each play, and each move in Jellyfin's queue that goes to an item (DogEar's hooks tell those:
        // hub.picked). DogEar's own start is overtaken once anything but its own play was asked since. ids: the items it
        // goes to, as asked (a folder's id, not its files'); null for a Stop. group: it came in a SyncPlay group, where
        // playbackManager's own play runs once the group's queue comes back, so it may be one asked long before.
        function picked(ids) {
            picksMade++;
            picks.push({ ids: ids, group: !!(watchedPm && watchedPm.syncPlayEnabled) });
            if (picks.length > 20) {
                picks.shift();
            }
        }

        // A play asked (o: its options), save a theme song Jellyfin starts for the page shown: nobody picked it
        // (themeMediaPlayer.js 12.4 lines 41-46, the only play with enableRemotePlayers false).
        function playPicked(o) {
            if (!o || o.enableRemotePlayers !== false) {
                picked((o && (o.ids || (o.items || []).map(function (i) { return i && i.Id; }))) || []);
            }
        }

        // Hooked at DogEar's first start in the page (hub.watch), or at this player's first play, the earliest it can be
        // left over (or between two items); its play(), stop() and moves run and answer as they are. A fresh page's
        // playbackManager has no _currentPlayer until that play has landed (jellyfin-web makes it then): leftover reads
        // it whenever it is there.
        function watchPlaybackManager() {
            var pm = deps.playbackManager;
            if (watchedPm || !pm || typeof pm.play !== 'function') {
                return;
            }
            watchedPm = pm;
            watchStop(pm);
            watchMoves(pm);
            watchPause(pm);
            var play = pm.play;
            pm.play = function () {
                if (!changeUnderWay()) {
                    letGo(pm, 'before play');
                }
                var at = Date.now(), m = noteStart(arguments[0], beginMove()), result;
                playsUnderWay.push(at);
                playPicked(arguments[0]);
                stopEnded.forEach(function (s) { s.old = true; }); // see endedFor
                pauseNext = false;
                var settled = m.settle = function () { // m.settle: see gaveWayFor
                    var i = playsUnderWay.indexOf(at);
                    m.settled = true;
                    if (i >= 0) {
                        playsUnderWay.splice(i, 1);
                    }
                    if (move === m) {
                        move = null; // its new item started, or went elsewhere, or it failed
                    }
                };
                // Resolved, it is taken to have landed the change of item announced since it was asked, unless a newer
                // move is under way (that one's). Failed, it announced none: a play fails only before its stop
                // (playInternal catches every failure after it, 12.4 lines 2412-2416).
                var landed = function () {
                    if (changeAt >= at && !(move && move !== m)) {
                        changeAt = 0;
                    }
                    settled();
                };
                try {
                    result = play.apply(this, arguments);
                } catch (e) {
                    settled();
                    throw e;
                }
                if (result && typeof result.then === 'function') {
                    result.then(landed, settled);
                } else {
                    landed();
                }
                return result;
            };
            events.on(pm, 'playbackstop', function (e, info) {
                if (info && info.nextItem) {
                    changeAt = Date.now();
                    named = info.nextItem.item || info.nextItem;
                    letGoChange = stoppedForAnother(pm, info);
                }
            });
            ['playbackstart', 'playbackcancelled', 'playbackerror'].forEach(function (type) {
                events.on(pm, type, function (e, player) {
                    (firstOn[type] || noop)(pm, player);
                    // An older start's report, or error (which names no player, 12.4 line 3529, but follows the play()
                    // of the start it fails): Next pressed as the file loads. The move, its Pause and its change stay.
                    if ((player === self || type === 'playbackerror') && move && startAskedAt < move.at) {
                        if (changeAt < move.at) {
                            changeAt = 0;
                        }
                        return;
                    }
                    changeAt = 0;
                    pauseNext = false;
                    // The move's end, unless a play asked of playbackManager is still under way: this may be an
                    // older play's start, failure or cancel, and the move a newer one's. Each such play ends its own
                    // (settled). Nor a move a Stop ended.
                    if (!changeUnderWay() && !(move && move.stopped)) {
                        move = null;
                    }
                });
            });
        }

        // ---- a start elsewhere as a file loads

        // A book started with no player current (from idle: a player becomes current only as its start is reported,
        // `playbackmanager.js` 12.4 line 3366) is stopped by no play picked meanwhile: that play finds no player to stop
        // (onPlaybackChanging, lines 3615-3650), and plays in its own player. The book's file would play along with it,
        // and its start, reported last, would make this player the current one: the other item would play on with no
        // player jellyfin-web follows, out of reach of Stop and Pause. Jellyfin's own audio items share one player and
        // one element, so the item that reaches the player last replaces the other. Here the book gives way, whichever
        // was picked first, while another local player is current and holds an item (after a change of item that
        // stopped it for the book, it holds none):
        //  - a file still loading as that player's start is reported ends its load (giveWay);
        //  - a file's play() that arrives then isn't played (yields): a book waits for the server's PlaybackInfo and a
        //    song doesn't, so a song picked just after a book has often started by then.
        // Either way the play() is left unanswered (see "a stop between two items": jellyfin-web would report a start
        // for it and make this player current), whether the emptied element rejects it or, just ready, resolves it;
        // nothing is fired (a 'stopped' would have jellyfin-web reset the queue of the item that plays:
        // onPlaybackStopped with nothing next); DogEar is told the start was interrupted; and the play that asked for the
        // book is no longer under way (the play asked of playbackManager that starts with its item), while any other
        // play is. The other player isn't touched. Limits: a theme song that starts there counts as any other item; and jellyfin-web reports a start,
        // with the player made current and holding the item, for a play() that failed too (lines 2775-2778), so a book
        // may give way to an item that then fails, and nothing plays.
        // the stream that gave way, to another player's start or a newer start here (replaced): its play() isn't answered
        var gaveWay = null;
        var stoppedStream = null; // the stream on its way when a Stop ended its move (see emptied)
        // the moves of the plays asked of playbackManager under way, by the id of the item each starts with
        var starts = {};

        // Another local player, current, holding an item and playing it (as jellyfin-web's isPlaying reads it: with a
        // source, playbackmanager.js 12.4 lines 984-992). A player stopped as its item loaded may hold that item again
        // with nothing loaded: its aborted play() counts as started (htmlMediaHelper.js 12.4 lines 204-207).
        function elsewhere(pm) {
            try {
                var cur = pm && pm._currentPlayer;
                return !!cur && cur !== self && !!cur.isLocalPlayer && !!pm.currentItem(cur) && !!pm.isPlaying(cur);
            } catch (e) {
                return false;
            }
        }

        function bareId(id) {
            return String(id || '').replace(/-/g, '').toLowerCase();
        }

        // A play asked of playbackManager (its options: items or ids, from startIndex), noted for gaveWayFor.
        function noteStart(options, m) {
            var now = Date.now(), o = options || {}, first = (o.items || o.ids || [])[o.startIndex || 0];
            Object.keys(starts).forEach(function (id) {
                starts[id] = starts[id].filter(function (s) { return !s.settled && now - s.at < PLAY_SETTLES; });
            });
            if (first) {
                var id = bareId(first.Id || first);
                starts[id] = (starts[id] || []).concat(m);
            }
            return m;
        }

        // The stream gave way, and the play that asked for its item is over: it never settles now, so it isn't under way
        // any more (see "changes of item"), and if its move is still the latest, no file is on its way here (see "a
        // pause as a file comes"). jellyfin-web passes nothing to play() that names its play: taken to be the newest play
        // of the item asked before the stream's play() came (asked), not settled. A play asked after is still under way
        // (the book picked again), and an older one is over (left unanswered at a Stop, or replaced by that newer one).
        // Limit: with two plays of the book on their way at once, the newer is taken.
        function gaveWayFor(stream, asked) {
            var m = (starts[bareId(stream.item && stream.item.Id)] || []).filter(function (s) {
                return !s.settled && s.at <= asked && asked - s.at < PLAY_SETTLES;
            }).pop();
            if (m) {
                m.settle();
            }
            gaveWay = stream;
        }

        // A file's start on its way, its play() not settled yet (failStart is set until it starts, fails or is emptied):
        // jellyfin-web has reported the start of a file whose play() failed too (`playbackmanager.js` 12.4 lines
        // 2775-2778, its retry a change of stream), and of one whose stream changes.
        function giveWay(pm, player) {
            if (!opts || !failStart || streamChange(opts) || pm._currentPlayer !== player || !elsewhere(pm)) {
                return;
            }
            log('another player started as the file loaded: not played', { item: opts.item && opts.item.Id });
            gaveWayFor(opts, startAskedAt); // its play(), settling, tells DogEar
            opts = null;
            heldOver = false;
            el.pause();
            clearElement();
        }

        // A start of another item replacing a file's start still on its way (a second book picked from idle as the
        // first one's file loads, a wrong tap put right): that file's play(), aborted by the new source, is left
        // unanswered as one that gave way. Answered, jellyfin-web would report the first book's start and progress after
        // the second one's play() (lines 2770-2773), at the place the player then holds, the second book's, and the
        // server would save the first book there (dogear-second-start-reports-first). With a player current,
        // jellyfin-web has stopped that start first (onPlaybackChanging), and this player holds nothing then. Another
        // start of the same item (a double tap) leaves it be: jellyfin-web holds the first one's stream as it builds a
        // change of stream (`playbackmanager.js` 12.4 line 1725).
        function replaced(streamInfo) {
            var was = opts && opts.item, item = streamInfo.item;
            if (failStart && !streamChange(opts) && was && item && was.Id !== item.Id) {
                log('replaced by another start as the file loaded: not played', { item: was.Id });
                gaveWayFor(opts, startAskedAt);
            }
        }

        function yields(streamInfo) {
            if (streamChange(streamInfo) || !elsewhere(deps.playbackManager)) {
                return false;
            }
            log('another player plays as the file comes: not played', { item: streamInfo.item && streamInfo.item.Id });
            gaveWayFor(streamInfo, Date.now());
            tellStart(streamInfo, 'interrupted', ++startsAsked); // untold, DogEar would send its own start again
            return true;
        }

        // What a report of playbackManager's does first (see watchPlaybackManager).
        var firstOn = {
            playbackcancelled: cancelledAfterLetGo,
            playbackstart: giveWay
        };

        // ---- a stop between two items

        // Nothing cancels a change of item on its way. playbackManager's play, nextTrack, previousTrack and
        // setCurrentPlaylistItem (something picked, DogEar's own start, Next, Previous, a queue entry: a move) each run
        // playInternal: the pre-play and network checks, then playAfterBitrateDetect, which stops the item playing
        // (onPlaybackChanging, its stop naming the new item), waits for the device profile, the user, the item and the
        // server's PlaybackInfo, and only then calls the new item's player (`playbackmanager.js` playInternal,
        // playAfterBitrateDetect: 12.4 lines 2385 and 2635, its stop at 2646, its play() at 2770). When a file ends with
        // another queued, jellyfin-web names the next item in its stop, keeps this player current and goes on a moment
        // later (onPlaybackStopped: the user's settings, then nextTrack, line 3599). A Stop (DogEar's, Jellyfin's, the
        // Android notification's, a remote's) before the item playing is stopped stops it, and the new one plays after.
        // Once it is stopped, playbackManager.stop clears its _playNextAfterEnded and calls this player's stop (line
        // 4066), which has nothing to stop: no 'stopped' goes out, the queue is kept, this player stays current, and
        // the new item plays all the same.
        // Where another player is current (a song before a book's file), the Stop goes to it, and the book's file plays
        // after it too.
        //
        // So a Stop (playbackManager.stop of the current player, whichever that is) ends the change of item and the
        // move under way (the latest, from its call until its new item starts, fails or is cancelled, 15 s at most):
        // the change is over (hub.changing), and the move's play, reaching this player's play() afterwards, isn't
        // played, unless another move has begun since (nothing jellyfin-web passes along tells the two plays apart, and
        // the newer one wins). Nor, within the 15 s such a play takes at most, is a play of the item that the ended
        // change's stop named (jellyfin-web passes the queue's entry along), newer move or not: each Stop's, so two
        // Stops keep two items' plays back (endedFor). Neither is answered, as
        // jellyfin-web reports a start for every play() that settles, resolved or rejected (and tries a transcode after
        // a rejection: lines 2770-2783), and neither is a play that reached play() just before the Stop and was stopped
        // before it played. Left pending, it is forgotten: the stream jellyfin-web set on this player is taken back,
        // and the loading spinner it shows for that play hidden. A move begun after the Stop plays as usual (between
        // two files the Stop has reset the queue, so jellyfin-web's own nextTrack finds nothing left to play). A Stop
        // that reaches this player holding nothing sends 'stopped' again, and jellyfin-web, with nothing to play next
        // now, stops as for any Stop: the stop reported again if it still holds the file (where it ended, as
        // onPlaybackChanging's second report), the queue reset, 'playbackstop' with nothing next, this player dropped.
        // (jellyfin-web's own stops as it changes items come from onPlaybackChanging, not playbackManager.stop; this
        // player's stop is over at once, with no fade-out (Jellyfin's audio player has one) for a Stop to come during.)
        // Only this player's plays are refused: a move to another player (a video or music in Jellyfin's own after a
        // book) goes on as Jellyfin has it.
        var stopAsked = false; // within playbackManager.stop: a Stop that ended a change of item or a move
        var afterOther = false; // a player was left behind (leftBehind) as the file's play() came
        var lastStop = 0; // when the latest Stop was asked (Date.now's ms)
        // The next item the stop of the change of item noted last (changeAt) named, set with it: the item, where the
        // stop names the queue's entry, { item, index } (the second stop of a file that ended for another player's
        // item: 12.4 lines 3600-3606). A stop naming nothing leaves the change and its item as noted.
        var named = null;
        var stopEnded = []; // the changes Stops ended ({ item, at, old }): a play of such an item on its way isn't played
        var move = null; // the latest move under way ({ at, stopped }): once a Stop came, its play isn't played

        // A move begins (playbackManager.play is watched in "changes of item"): a Stop before it no longer holds a play
        // back, save that of the item it named.
        function beginMove() {
            pausedBetween(); // a Pause whose change or move is over goes now (see "a pause between two files")
            move = { at: Date.now(), stopped: false };
            return move;
        }

        function moveUnderWay() {
            if (move && Date.now() - move.at >= PLAY_SETTLES) {
                move = null;
            }
            return move;
        }

        // A Stop: whether it ended a change of item or a move under way.
        function endChange() {
            var m = moveUnderWay();
            lastStop = Date.now();
            picked(null);
            pauseNext = false;
            if (!changeUnderWay() && !m) {
                return false;
            }
            if (m) {
                m.stopped = true;
                stoppedStream = opts; // its play() isn't a start, whatever move comes next (emptied)
            }
            if (changeAt) {
                endedFor(); // forgets those over 15 s old
                // one for a change: jellyfin-web names the item again as it goes on, and one play() comes for it,
                // within 15 s of the latest Stop
                var had = stopEnded.filter(function (s) { return !s.old && s.item === named; })[0];
                if (had) {
                    had.at = lastStop;
                } else {
                    stopEnded.push({ item: named, at: lastStop });
                }
            }
            changeAt = 0;
            playsUnderWay = [];
            return true;
        }

        function stopBetween() {
            log('stop between two items');
            self.isChangingStream = false; // a stream change of the file that ended would leave it unheard too
            fire('stopped', [{ src: null }]);
        }

        // A play a Stop overtook on its way (a change of the stream playing is "a stop during a stream change"'s), or
        // one whose load ended for another player's start or a newer one here (gaveWay, see "a start elsewhere as a file
        // loads"). Its play() is left unanswered whether the emptied element rejects it (one still loading) or resolves it
        // (Chromium, for one that had just become ready: dogear-stop-overtaken-play-resolved).
        function overtaken(streamInfo) {
            var m = moveUnderWay();
            return gaveWay === streamInfo || (!streamChange(streamInfo) && ((m && m.stopped) || endedFor(streamInfo.item)));
        }

        // Whether a play() that settled was overtaken and its element emptied: one whose stream is still this player's
        // wasn't emptied (the Stop went to another player, a video player or a reader left current) and is a start.
        // A Stop that ended its move counts even once a newer move is under way (stoppedStream).
        function emptied(streamInfo) {
            return opts !== streamInfo && (streamInfo === stoppedStream || overtaken(streamInfo)); // giveWay empties opts too
        }

        // Whether a change a Stop ended (in stopEnded, each forgotten after PLAY_SETTLES) named the item a play() brings:
        // the item itself, or, until a play is asked of playbackManager after that Stop (old), one with its Id.
        // jellyfin-web may hand play() a copy of the item it named (getItemOfMediaSource, for an item with alternate
        // versions: playbackmanager.js 12.4 lines 2988-3008; a book has one version on Jellyfin's own server,
        // Audio.cs 150-151 at 12.4, so only a media source another plugin adds makes one). A book started again after
        // the Stop comes as items fetched anew, with the same Ids: that play, and its moves on to its next files, play.
        // take: its play has come, and the change is forgotten.
        function endedFor(item, take) {
            var now = Date.now();
            stopEnded = stopEnded.filter(function (s) { return now - s.at < PLAY_SETTLES; });
            for (var i = 0; i < stopEnded.length; i++) {
                if (stopEnded[i].item === item || (item && !stopEnded[i].old && stopEnded[i].item.Id === item.Id)) {
                    if (take) {
                        stopEnded.splice(i, 1);
                    }
                    return true;
                }
            }
            return false;
        }

        function unanswered(streamInfo) {
            var way = gaveWay === streamInfo; // see "a start elsewhere as a file loads": no Stop, nothing left behind
            if (way) {
                gaveWay = null;
            } else {
                log('play after a stop between two items: not played', { item: streamInfo.item && streamInfo.item.Id });
                endedFor(streamInfo.item, true);
                // By Id always: the play() may have brought a copy of the item named, and it has been refused already.
                if (changeAt && streamInfo.item && streamInfo.item.Id === named.Id) {
                    changeAt = 0; // the change of item that named it is over with it (a stop of Jellyfin's after the Stop)
                }
            }
            self.streamInfo = opts;
            if (streamInfo.fullscreen && deps.loading && typeof deps.loading.hide === 'function') {
                deps.loading.hide();
            }
            // No start will be reported to replace that player, unless a newer change of item is past its stop
            // (changeAt: jellyfin-web's onPlaybackChanging has stopped that player and named another item): for a
            // server item, that change's start replaces it (a start is reported even for a failed play(),
            // `playbackmanager.js` 12.4 lines 2775-2778), or cancelPlayback removes it (lines 2419-2425). Dropped now,
            // it would go while a play past its onPlaybackChanging is on its way to it (root CLAUDE.md, One plugin per
            // conversation). A newer play not yet at its onPlaybackChanging doesn't hold the drop back: it would throw
            // there on the empty player (currentItem(activePlayer).ServerId, line 3617), and every later play. Limits:
            // a newer change to the same book isn't told apart from the refused play's own; a Stop has already
            // forgotten a change past its stop that goes on all the same (Jellyfin's stop finds nothing to stop on the
            // emptied player, line 4066): the player is dropped then, and that change's start makes it current again;
            // and a newer change to a reader's item or a URL that fails reports nothing (lines 2659-2672): the player
            // stays current with nothing loaded, as with no plugin (Jellyfin's bug, Web Client Fixes').
            if (!way && !changePastStop()) {
                letGoOther(watchedPm);
            }
            return new Promise(noop);
        }

        // playbackManager.stop is shared (another plugin may hook it too): it goes on to the stop it found, once the
        // Stop is noted, and lets this player's stop() know whether it ended a change. A stop of a player that isn't
        // current (one jellyfin-web leaves for a remote device, a play that failed) isn't a Stop of what plays.
        //
        // Except while this player is let go at its stop for an item another player plays (see "a leftover player after
        // a video"): until that item starts no player is current, and the now-playing bar's Stop still names this
        // player. A Stop then, naming this player or none, is the user's Stop of what plays, and goes to this player:
        // jellyfin-web's stop calls the player named, or the current one, and with none would call nobody (12.4
        // `playbackmanager.js` stop, line 4066), so nothing would reset the queue, announce the stop or hide the bar.
        // And while this player's stream starts with no player current (a book started from idle: a player becomes
        // current only as its start is reported, line 3366), a Stop naming none that overtook its play goes to this
        // player too, so the play() it interrupts is left unanswered (see "a stop between two items"). A theme song's
        // stop on a page change (themeMediaPlayer.js stopIfPlaying) names none too and can't be told apart: it counts
        // as a Stop, since a Stop lost would play the book after the listener stopped it.
        // The same while this player's file loads after a song: a Stop naming none, or Jellyfin's player left current
        // (leftBehind), would find nothing to stop there. It goes to this player, and that player is let go; before the
        // file's play() arrives (its move noted as this player's), that player is let go at the Stop, so a play picked
        // before the refused play() comes doesn't throw there (3617). Not while a change of item past its stop names
        // another player's item (`bound`): that play, past its onPlaybackChanging, is bound for the player and goes on
        // after the Stop (a song picked before a book picked just before it went on, whose profile, asked here, noted
        // the song's move as this player's: dogear-drop-during-fade-song). Not for the
        // page's first book, nor once its move is over 15 s old: no move is known then (playbackManager is watched from
        // this player's first play() on, and a move is forgotten after PLAY_SETTLES), and the Stop is lost (a limit,
        // dogear-stop-while-loading-limits).
        // A Stop naming this player while its file is on its way and no player is current is the Stop naming none
        // (`none`): the now-playing bar and the media session name the player they follow (nowPlayingBar.js 12.4 line
        // 167, mediaSessionSubscriber.ts line 81), still this one after it was let go as a leftover, which announces no
        // change. As it came, it would call this player's stop, which ends no move: the file played when it came, or,
        // stopped as it loaded, its play() was answered (a start reported, this player left current with nothing
        // loaded). Once the move is forgotten it is passed on as it came, and with another player current it isn't the
        // user's Stop (nothing that follows the current player names this one then).
        function watchStop(pm) {
            var stop = pm.stop;
            if (typeof stop !== 'function') {
                return;
            }
            pm.stop = function (player) {
                var m = moveUnderWay(), cur = pm._currentPlayer, letGoStop = (!player || player === self) && letGoUnderWay(pm);
                var none = !player || (player === self && !cur && !!m && pauseIsMine(pm)); // its file on its way, as for a Pause
                var bound = changePastStop() && !self.canPlayItem(named); // a play past its stop, another player's
                stopAsked = none || player === cur || letGoStop ? endChange() : false;
                var toSelf = letGoStop || ((none || player === cur) && (!cur || afterOther && leftBehind(pm)) && !!opts && !errorsLive && overtaken(opts));
                try {
                    return stop.apply(this, toSelf ? [self] : none ? [] : arguments);
                } finally {
                    stopAsked = false;
                    if (!bound && (toSelf || (m && m.mine && m.stopped && !opts))) { // its play() refused when it comes
                        letGoOther(pm);
                    }
                }
            };
        }

        // So are nextTrack, previousTrack and setCurrentPlaylistItem: each goes on to the one it found, once its move
        // is noted.
        function watchMoves(pm) {
            ['nextTrack', 'previousTrack', 'setCurrentPlaylistItem'].forEach(function (name) {
                var fn = pm[name];
                if (typeof fn === 'function') {
                    pm[name] = function () {
                        beginMove();
                        return fn.apply(this, arguments);
                    };
                }
            });
        }

        // ---- a stop during a stream change

        // A seek in a transcode, or the retry after an error, has jellyfin-web change the stream (changeStream): it
        // asks the server for the new stream, sets isChangingStream on the player (its getPlayerData is the player),
        // waits for the old transcode to stop, plays the new stream and clears the flag when that play settles
        // (`playbackmanager.js` changeStream, changeStreamToUrl, setSrcIntoPlayer: 12.4 lines 1712, 1788 and
        // 1809-1815). A Stop in that time goes unheard: onPlaybackStopped returns at once while the flag is set
        // (line 3537: no stop report, no 'playbackstop', the session stays), and then the new stream plays anyway, after
        // the listener stopped it. A Stop pressed before the flag is set is heard, and then the new stream plays all the
        // same, as does a change asked before a newer start or seek (built from the item it was asked under, line 1763).
        // So a stop here clears the flag first, and each change is noted as asked (getDeviceProfile with options and that
        // item, 1725-1728, its only such call), at the player's place (placeMs, 2272-2285). A start supersedes the notes,
        // a landing those asked before its seek, except a retry's at the element's own seek (isRetry: the failed stream
        // still plays). A change plays (play) if it answers a live note (its item, within 1 s), or if a live note has its
        // item and no superseded one is at its place: a seek the wrapper missed (SyncPlay swaps playbackManager.seek,
        // syncPlay/ui/players/NoActivePlayer.js 33-40, 91) is noted where it began. Refused, logged: one after a Stop,
        // one whose item has no live note (an earlier start's, a seek's between files), one at superseded notes alone
        // (an older seek's, an earlier start's of the same item object: itemDetails/index.js 1974-1977).
        function staleChange(streamInfo) {
            var ms = (streamInfo.playerStartPositionTicks || 0) / TICKS_PER_MS, live = null, known = false, old = false;
            changesAsked.forEach(function (c) {
                var mine = c.item === streamInfo.item, answers = mine && Math.abs(c.ms - ms) < 1000;
                known = known || (mine && !c.old);
                old = old || (answers && c.old);
                live = answers && !c.old ? c : live; // the latest: those before it are older
            });
            var stale = !opts ? 'stream change after a stop' : live || (known && !old) ? '' : 'stream change of an earlier start or seek';
            if (stale) {
                log(stale + ': not played', { item: streamInfo.item && streamInfo.item.Id });
            } else if (live) {
                supersede(live.n, true);
            }
            return !!stale;
        }

        // Whether a play() is jellyfin-web's change of the stream playing (changeStream): the one play whose streamInfo
        // has resetSubtitleOffset set to false (playbackmanager.js:1766).
        function streamChange(streamInfo) {
            return streamInfo.resetSubtitleOffset === false;
        }

        // ---- a pause between two files

        // Jellyfin's Pause while the book changes files would pause the empty element (`playbackmanager.js` playPause,
        // 12.4 lines 4088-4112): the next file starts paused instead, and its stream changes (a retry) until it plays;
        // so does one after Next before the old file stops (a move under way: playInternal, 2385-2410), pausing it and
        // its stream changes too, until that move ends or a newer one begins (DogEar's hand-over at a book's skipped
        // end credits pauses it, then plays the queue's entry). A play takes it back; the change's end, a Stop, a new
        // play, or the change over unseen (at the next move) forgets it.
        //
        // A file paused before a move (Next, a queue entry, a new play) is stopped for it paused, and the bar and the
        // lock screen go on showing Play while this player holds nothing. The next file plays all the same, as after
        // Jellyfin's own players' Next, unless the move is DogEar's own start in another file of the book: DogEar keeps
        // that Pause itself and pauses the file as it comes (audiobooks.js startMove), and hears of a Play only through
        // this player's 'unpause' (its watchPauseBetween). With no Pause kept here, paused() said false there, so the
        // bar's button was a Pause (playPause, line 4094) and the lock screen's or a headset's Play fired nothing: the
        // listener's Play was lost and the file came paused (dogear-play-between-files-after-paused-move). So this
        // player stays paused between the two files (heldOver) while a move is under way with no Stop: a Play there
        // takes it back and is told. No file starts paused for it.
        var pauseNext = false, startPaused = false; // the kept Pause: true between two files, or the move it's taken in;
        // startPaused: the stream playing came paused, or the listener paused it, and its changes come paused
        var heldOver = false; // the file last stopped was paused: this player is, between two files (pausedBetween)

        // A pause (paused) or play between two files, kept and told; false when not between two files.
        function betweenFiles(paused) {
            if (opts || !(paused ? changeUnderWay() : pausedBetween())) {
                return false;
            }
            pauseNext = paused;
            heldOver = false;
            fire(paused ? 'pause' : 'unpause');
            return true;
        }

        // Whether this player, holding nothing, is paused: a Pause is kept for the file that comes, or the file last
        // stopped was paused and a move is under way, not ended by a Stop.
        function pausedBetween() {
            var m = moveUnderWay();
            heldOver = heldOver && !!m && !m.stopped;
            return kept() || heldOver;
        }

        // Whether a Pause is kept: one taken in a move while that move is under way, one taken between two files while
        // a change or move is (see "changes of item").
        function kept() {
            var m = moveUnderWay();
            return !!(pauseNext = pauseNext === true ? changeUnderWay() > 0 || !!m : pauseNext === m && m);
        }

        // Whether a stream starts paused (play): a file's start takes the kept Pause; a stream change keeps the
        // start's, or takes a kept one (Pause after Next).
        function startsPaused(change) {
            startPaused = change ? startPaused || kept() : kept();
            pauseNext = change && pauseNext;
            return startPaused;
        }

        // ---- a pause as a file comes

        // Jellyfin's Pause and Play go to the player named or the current one (`playbackmanager.js` 12.4 lines
        // 4088-4118). While this player's file is on its way, none is current, or Jellyfin's own is with nothing loaded
        // (leftBehind), and the Pause is lost. It is passed on naming this player then: kept as between two files before
        // play() arrives (once the move's profile was asked here), the element paused while the file loads. So, once the
        // file's play() has come, are a skip (fastForward and rewind, 3974-3995: with no player they throw, and with
        // Jellyfin's they seek it) and a seek (watchSeeks): the keyboard's keys and another device's commands
        // (dogear-seek-rate-while-loading-lost). Not a speed: audiobooks.js puts the book's saved speed back once it
        // knows the file (applySavedRate), a limit.
        // [name, the player's argument, whether it waits for the file's play()]
        var PASSED_ON = [['pause', 0], ['unpause', 0], ['playPause', 0], ['fastForward', 0, true], ['rewind', 0, true]];
        function watchPause(pm) {
            PASSED_ON.forEach(function (w) {
                var fn = pm[w[0]];
                if (typeof fn === 'function') {
                    pm[w[0]] = function () {
                        var args = arguments;
                        if (pauseIsMine(pm, args[w[1]], w[2])) {
                            args = Array.prototype.slice.call(arguments);
                            args[w[1]] = self;
                        }
                        return fn.apply(this, args);
                    };
                }
            });
        }

        // Whether a call of Jellyfin's naming `player` (or none) is meant for this player's file on its way; with
        // afterPlay (a seek, a skip), only once the file's play() has come.
        function pauseIsMine(pm, player, afterPlay) {
            var cur = pm._currentPlayer, m = moveUnderWay();
            return (opts || !afterPlay) && (!player || player === cur) && (!cur || (!opts || afterOther) && leftBehind(pm))
                && (opts ? !errorsLive : !!m && m.mine && !m.stopped);
        }

        // ---- a failing 'playbackstop' listener (Now Playing on phones)

        // Phone layout: when playback stops while Now Playing is open, its 'playbackstop' listener on the player throws
        // (`remotecontrol.js` onPlaybackStopped calls updatePlayerState with no item, which tests item !== null, true
        // for undefined, then reads item.Type: 12.4 lines 566 and 289-290). Events.trigger calls listeners in a plain
        // loop (`utils/events.ts` trigger, line 41), so the throw escapes into playbackManager's stop handling, which
        // fired it: playbackManager's own 'playbackstop' never goes out, this player stays current, and the now-playing
        // bar comes back with the old book and a play button that does nothing; Now Playing's own step back
        // (`remotecontrol.js` line 567) is skipped too. Here the 'playbackstop' events of this player (its own, and
        // playbackManager's naming it) call each listener on its own (a failure is still thrown, on its own, for the
        // console), and when one failed and none went back, with nothing to play next and Now Playing open, the step
        // back is taken: a job of the script's one wrapper of Events.trigger (onTrigger).
        function guardStopEvents() {
            onTrigger(events, 'playbackstop', function (obj, args) {
                var info = args && args[0];
                var list = obj && obj._callbacks && obj._callbacks.playbackstop;
                if (!(obj === self || (info && info.player === self)) || !Array.isArray(list)) {
                    return false;
                }
                runStopListeners(obj, list.slice(0), [{ type: 'playbackstop' }].concat(args || []), info);
                return true;
            });
        }

        function runStopListeners(obj, list, eventArgs, info) {
            var router = deps.appRouter, back = router && typeof router.back === 'function' ? router.back : null;
            var own = router && Object.prototype.hasOwnProperty.call(router, 'back'), wentBack = false, failed = null;
            if (back) {
                router.back = function () {
                    wentBack = true;
                    return back.apply(this, arguments);
                };
            }
            try {
                list.forEach(function (fn) {
                    try {
                        fn.apply(obj, eventArgs);
                    } catch (e) {
                        failed = e;
                        setTimeout(function () { throw e; }, 0);
                    }
                });
            } finally {
                if (back) {
                    if (own) {
                        router.back = back;
                    } else {
                        delete router.back;
                    }
                }
            }
            if (!failed) {
                return;
            }
            var next = info && (info.NextMediaType || info.nextMediaType || info.nextItem);
            var leave = !wentBack && !next && !!back && /^#!?\/(queue|nowplaying)\b/i.test(location.hash || '');
            log('a playbackstop listener failed', { error: String(failed && failed.message), back: leave });
            if (leave) {
                try {
                    back.call(router);
                } catch (e) { /* stays */ }
            }
        }

        // ---- the TV remote's Pause key (LG webOS, jellyfin-web #8484)

        // LG's remote sends Pause as keyCode 19 with an empty code, which jellyfin-web 12 no longer names: it does nothing
        // (Play, 415, still works). jellyfin-web marks every key it acts on, so a press it left unmarked pauses this
        // player while it plays a book, or between two files (see "a pause between two files"), or while its file is on
        // its way when jellyfin-web's own Pause would be taken here (see "a pause as a file comes"); once jellyfin-web
        // handles the key again, it marks it, and this stands down.
        function onPauseKey(e) {
            if (e.keyCode !== 19 || e.code === 'Pause' || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || e.defaultPrevented) {
                return;
            }
            setTimeout(function () { // after every listener had the press (jellyfin-web's is on window, bubbling)
                if (!e.defaultPrevented && (elementPlays() || (!opts && changeUnderWay() && watchedPm._currentPlayer === self)
                    || (watchedPm && pauseIsMine(watchedPm)))) {
                    log('pause key');
                    self.pause();
                }
            }, 0);
        }

        // ---- KDE Plasma's media controls (the Plasma Browser Integration, jellyfin-web #5208, #5087)

        // The extension takes a 'pagehide' reaching window for the page going away: it tells Plasma the player is gone,
        // and forgets the page's media session actions, which its page script sends again only when the set of actions
        // changes. jellyfin-web sets its actions once, at start-up, and sends a bubbling 'pagehide' from the old view at
        // every change of page: after the first one Plasma's Next and Previous (a book's chapters) are greyed out, and
        // one while a book plays drops Plasma's player until it plays again. Only where the extension's shim is on the
        // page (its own setActionHandler and playbackState accessor on navigator.mediaSession; this player never adds a
        // playbackState of its own): while this player has a book, a change of page's 'pagehide' stops at the document
        // (jellyfin-web listens for its page events there and on the views, never on window); and when a book plays here
        // after one reached window, the shim sends its actions again (one added and taken back changes the set, and it
        // sends the set as it is then), and the session's metadata (its title) too.
        var plasmaLost = false;

        function plasmaShim() {
            var s = navigator.mediaSession;
            if (!s || !Object.prototype.hasOwnProperty.call(s, 'setActionHandler')) {
                return false;
            }
            var state = Object.getOwnPropertyDescriptor(s, 'playbackState');
            return !!state && typeof state.get === 'function';
        }

        // jellyfin-web's change of page (a CustomEvent from a view); the browser's own pagehide goes to window alone.
        function pageChange(e) {
            return !!window.CustomEvent && e instanceof window.CustomEvent && !!e.target && e.target.nodeType === 1;
        }

        function announceToPlasma() {
            if (!plasmaLost || !plasmaShim()) {
                return;
            }
            plasmaLost = false;
            var s = navigator.mediaSession;
            try {
                s.setActionHandler('skipad', noop);
            } catch (e) { /* a browser without the action: the shim took it first */ }
            try {
                s.setActionHandler('skipad', null);
            } catch (e) { /* as above */ }
            try {
                var m = s.metadata;
                if (m) {
                    s.metadata = null;
                    s.metadata = m;
                }
            } catch (e) { /* left as it is */ }
            log('Plasma told the actions again');
        }

        // ---- set up as the player is made

        // Once, as the player is made, for the sections above: the guard on 'playbackstop' events, the TV remote's
        // Pause key, a change of page's 'pagehide' (KDE Plasma), and the sound path woken when the page is back in front.
        guardStopEvents();
        window.addEventListener('keydown', onPauseKey, true);
        document.addEventListener('pagehide', function (e) {
            if (opts && pageChange(e) && plasmaShim()) {
                e.stopPropagation(); // the document's other listeners still hear it, window's don't
            }
        });
        window.addEventListener('pagehide', function (e) {
            if (pageChange(e)) {
                plasmaLost = true;
            }
        });
        document.addEventListener('visibilitychange', function () {
            if (document.hidden) {
                return;
            }
            if (elementPlays()) {
                wake('back in front');
            }
        });

        // ================================================================ for DogEar (audiobooks.js)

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

        // Where it is in the file playing, in ticks (null when nothing plays): where a seek on its way goes (see "where a
        // seek lands").
        hub.position = function () {
            var s = seekOnItsWay(), ms = s ? s.ms : fileMs();
            return ms == null ? null : Math.floor(ms * TICKS_PER_MS);
        };

        // Whether a seek is on its way (DogEar hears of its landing: hub.seeked).
        hub.seeking = function () {
            return !!seekOnItsWay();
        };

        // The file's real length in ticks, where the element knows it (direct play), else 0.
        hub.fileLength = function () {
            return direct() ? Math.floor(elementSeconds() * TICKS) : 0;
        };

        hub.seek = seekFile;

        hub.rate = function () {
            return rate;
        };

        // DogEar's own speed control (it keeps the book's speed itself).
        hub.setRate = function (r) {
            if (r > 0) {
                setRate(r);
            }
        };

        // The sleep timer's fade: a share of the listener's volume (1: all of it).
        hub.setGain = function (g) {
            gain = Math.min(1, Math.max(0, g));
            applyVolume();
        };

        // Voice boost on or off; false when it can't be (no Web Audio, iOS, or no sound path yet and not from a tap, or
        // while a remote source plays without CORS: the sound path would get silence from it, see play).
        hub.boost = function (on, fromTap) {
            if (!el || !boostAvailable()) {
                return false;
            }
            if (!graph) {
                if (!on) {
                    return true; // off already
                }
                if (!fromTap || (opts && !el.crossOrigin)) {
                    return false;
                }
                try {
                    buildGraph();
                } catch (e) {
                    log('sound path failed', String(e));
                    return false;
                }
            }
            wake('boost');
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

        // Wakes the sound path where Android put it to sleep (see "the sound path's sleep"); false when it isn't asleep.
        hub.wake = function (reason) {
            return wake(reason || 'asked');
        };

        // Until when jellyfin-web may still be changing items (see "changes of item"), 0 when it isn't.
        hub.changing = changeUnderWay;

        // When playbackManager was last asked to stop what plays (Date.now's ms), 0 if not since it is watched: for DogEar's
        // waits at a book's end (a start of its own goes by hub.picks).
        hub.lastStop = function () {
            return lastStop;
        };

        // How many picks playbackManager was asked for since it is watched, and those after the nth, each
        // { ids, group } (see picked). hub.picked: DogEar's hooks tell a move in Jellyfin's queue that they pass on.
        hub.picks = function () {
            return picksMade;
        };
        hub.picksSince = function (n) {
            return n < picksMade ? picks.slice(-(picksMade - n)) : [];
        };
        hub.picked = picked;

        // The id of the item the change of item past its stop goes to, '' with none: jellyfin-web's own nextTrack, going on
        // at an item's end, goes to that item (onPlaybackStopped, 12.4 lines 3578 and 3599).
        hub.stoppedFor = function () {
            return changePastStop() && named && named.Id || '';
        };

        // How many starts were asked of the player (its play()), changes of the stream playing aside: a count, which a clock
        // set back doesn't move.
        hub.starts = function () {
            return startsAsked;
        };

        // DogEar's own start is about to ask playbackManager for its play: watched from now, so that the page's first
        // play is counted too (the player's first play() would come too late for it).
        hub.watch = watchPlaybackManager;

        // When the play or move in Jellyfin's queue (Next, Previous, a queue entry picked) asked of playbackManager that
        // is under way was asked (Date.now's ms), a Stop since or not, 0 when none is: the player is on its way to another
        // item, until that one started, went elsewhere or failed. A Next or Previous DogEar takes as a chapter move
        // counts too, until it settles.
        hub.moving = function () {
            var m = moveUnderWay();
            return m ? m.at : 0;
        };

        tellDogEar('ready', self);
    }

    // ================================================================ registration

    var PLUGIN_NAME = 'DogEarPlayer';
    window[PLUGIN_NAME] = function () {
        hub.asked = true; // jellyfin-web has asked for the player: it's on the list
        offTrigger('registered'); // the watch on plugin registrations off (see "when jellyfin-web leaves it out")
        return Promise.resolve(DogEarPlayer);
    };

    // ---- when jellyfin-web leaves it out

    // jellyfin-web makes the player only when config.json's plugin list names it (the server adds it there). When it
    // can't read the file it takes the list built into its own script instead, and keeps that list for the page's life,
    // with nothing but a console warning (webSettings.getConfig, for any failure of the request or of its JSON). Seen in
    // the Android app: books then played in Jellyfin's own audio player, with nothing of DogEar's on Now Playing. So the
    // player adds itself when it's left out. jellyfin-web's pluginManager is the object its 'registered' events are
    // triggered on (Events.trigger), and window.Events is set as its script runs, before it loads its plugins (index.ts
    // init, a few requests ahead). It asks for every name on its list at once, a plugin on window (this one) a turn later
    // (pluginManager.loadPlugin), before any is registered: a player not asked for once a plugin is registered isn't on
    // the list. It is then loaded the way jellyfin-web loads its own, by name, with the same parts. hub.added says why,
    // for DogEar's diagnostics.
    var LOOK_FOR_MS = 60000; // how long window.Events is looked for
    lookForEvents();

    // window.Events looked for now and once each script has run (a script's load event comes after it has run), as the
    // Android app adds jellyfin-web's script to the page itself, whenever it's ready.
    function lookForEvents() {
        var stop = function () {
            document.removeEventListener('load', look, true);
        };
        var look = function () {
            var ev = window.Events;
            if (hub.asked || hub.player) {
                stop(); // on the list after all
            } else if (ev && typeof ev.trigger === 'function') {
                stop();
                watchRegistrations(ev);
            }
        };
        document.addEventListener('load', look, true);
        setTimeout(stop, LOOK_FOR_MS);
        look();
    }

    // Until the player is asked for, or the first plugin is registered: a job of the script's one wrapper of
    // Events.trigger (onTrigger), switched off then, the wrapper left for the player's guard on 'playbackstop' events.
    function watchRegistrations(ev) {
        onTrigger(ev, 'registered', function (obj) {
            if (obj && typeof obj.loadPlugin === 'function') {
                offTrigger('registered');
                setTimeout(addTo, 0, obj);
            }
            return false;
        });
    }

    function addTo(pluginManager) {
        if (hub.asked || hub.player) {
            return;
        }
        hub.added = 'jellyfin-web\'s plugin list didn\'t name it';
        readConfig(function (seen) {
            hub.added += '; config.json read again: ' + seen;
        });
        new Promise(function (resolve) {
            resolve(pluginManager.loadPlugin(PLUGIN_NAME));
        }).catch(function (e) {
            hub.added += '; adding it failed: ' + ((e && e.message) || e);
        });
    }

    // config.json as this page gets it now, asked for the way jellyfin-web asks (fetchLocal: XMLHttpRequest, no-store):
    // whether the server's answer names the player.
    function readConfig(done) {
        try {
            var xhr = new XMLHttpRequest();
            xhr.onload = function () {
                var text = xhr.responseText || '', said = ', not JSON (' + text.length + ' characters)';
                try {
                    var c = JSON.parse(text);
                    said = c && Array.isArray(c.plugins) && c.plugins.indexOf(PLUGIN_NAME) >= 0 ? ', names it' : ', doesn\'t name it';
                } catch (e) { /* not JSON */ }
                done(xhr.status + said);
            };
            xhr.onerror = function () {
                done('failed');
            };
            xhr.open('GET', 'config.json');
            xhr.setRequestHeader('Cache-Control', 'no-store');
            xhr.send(null);
        } catch (e) {
            done('failed (' + ((e && e.message) || e) + ')');
        }
    }

    // ================================================================ the device profile

    // The device's profile (appHost's) for the files this player plays, with three changes:
    // - Without HLS for audio: a progressive stream plays in a plain element, and a seek in a transcode asks for a new
    //   stream from there (seekable() is false for them).
    // - MP4 audio (m4b, m4a) in every codec the element plays there: jellyfin-web's own profile plays them only in AAC,
    //   so an Opus m4b (what Combine or convert makes) or an MP3 or FLAC one would go to the server, which remuxes a
    //   codec the profile names elsewhere into MPEG-TS, a stream an audio element can't play.
    // - Where the profile lets every audio file play as it is (the desktop app's, made for its mpv player, which plays
    //   anything), what this element can play instead: Qt's official Windows and macOS builds have no AAC, for one.
    function deviceProfile(base) {
        var p = base ? Object.assign({}, base) : { MaxStreamingBitrate: 120000000, MaxStaticBitrate: 100000000, MusicStreamingTranscodingBitrate: 384000, DirectPlayProfiles: [], TranscodingProfiles: [], ContainerProfiles: [], CodecProfiles: [], SubtitleProfiles: [] };
        p.DirectPlayProfiles = p.DirectPlayProfiles || [];
        p.TranscodingProfiles = p.TranscodingProfiles || [];
        var own = elementProfiles();
        var anything = !base || p.DirectPlayProfiles.some(function (d) { return d.Type === 'Audio' && !d.Container; });
        if (anything) {
            p.DirectPlayProfiles = p.DirectPlayProfiles.filter(function (d) { return d.Type !== 'Audio'; }).concat(own.direct);
            p.TranscodingProfiles = p.TranscodingProfiles.filter(function (t) { return t.Type !== 'Audio'; }).concat(own.transcode);
            return p;
        }
        p.DirectPlayProfiles = p.DirectPlayProfiles.concat(own.direct.filter(function (d) { return d.Container === MP4; }));
        p.TranscodingProfiles = p.TranscodingProfiles.filter(function (t) {
            return !(t.Type === 'Audio' && t.Protocol === 'hls');
        });
        if (!p.TranscodingProfiles.some(function (t) { return t.Type === 'Audio'; })) {
            p.TranscodingProfiles = p.TranscodingProfiles.concat(own.transcode);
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
