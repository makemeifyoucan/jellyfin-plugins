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
 * the volume, smart rewind after a pause, and the boost's sound path.
 *
 * It also works around the bugs of Jellyfin's that reach books in it (see "Jellyfin's bugs"), for this player and its
 * element only (letGoOther gets another player out of the way without acting on it): Jellyfin's own players
 * are the Web Client Fixes plugin's to repair, and the two never look for each other. Each shared function hooked here
 * (playbackManager's play, nextTrack, previousTrack, setCurrentPlaylistItem, stop, seek, pause, unpause, playPause,
 * fastForward and rewind; Events.trigger) goes on to the one found there, and acts only for this player.
 *
 * window.__dogearPlayer (hub) is how audiobooks.js reaches it (see "for DogEar", at the end of the player), and how
 * the player reaches DogEar: through the hooks audiobooks.js sets on it (its hookPlayerEvents).
 *
 * One script, one closure: constants, what the device has, the page's clock, the answers until the player is made and
 * the one wrapper of Events.trigger, then five parts (marked "// ===="), some in sections (marked "// ----"). The first
 * three are the player's constructor (DogEarPlayer) and share its state; the other two are outside it.
 *   the player          (its state first) where it is in the file · the element · smart rewind ·
 *                       a file's end, a stop, an error · a stream gone silent · how a start went · speed and volume ·
 *                       where a seek lands · what jellyfin-web asks of a player · a play and its stream ·
 *                       what jellyfin-web asks of a player: its controls · the voice boost's sound path
 *   Jellyfin's bugs     the sound path's sleep (Android) · the Android app's audio output ·
 *                       a book started without a tap · a leftover player after a video · changes of item ·
 *                       the newest start wins · a start given up on · a stop between two items ·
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

    // This page, in the play session ids its player makes (playSessionId): letters and digits, new at each load.
    var PAGE = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

    var hub = window.__dogearPlayer = window.__dogearPlayer || {};
    hub.speeds = SPEEDS;
    hub.page = PAGE;

    // The page's clock for the times both scripts compare: Date.now() plus how far the device's clock went back so far,
    // so a set back stretches no wait; a jump forward passes. A set back shows when the clock would go back, or stay
    // over a second behind the time performance.now() says has passed since the last reading, however long ago that
    // was (nobody reads the clock while a book just plays); the clock then goes on from that reading by that time.
    // Over a second, as Date.now() counts whole milliseconds and performance.now() fractions, or steps of its own:
    // following the longer of the two at each reading, the clock would run ahead. Not performance.now() alone, which
    // stops with a suspended page. Its answers can carry a fraction of a millisecond.
    var clockBack = 0, clockLast = 0, clockRun = 0;
    hub.clock = function () {
        var now = Date.now() + clockBack, run = performance.now(), least = clockLast + run - clockRun;
        if (now < clockLast || now < least - 1000) {
            clockBack += least - now;
            now = least;
        }
        clockRun = run;
        return (clockLast = now);
    };
    // What DogEar (audiobooks.js) asks of the player, answered as for one with nothing loaded until jellyfin-web has
    // made it: the player then puts its own in (and sets hub.player).
    hub.item = hub.element = hub.position = function () { return null; };
    hub.fileLength = function () { return 0; };
    hub.rate = function () { return 1; };
    hub.seek = hub.setRate = hub.setGain = hub.watch = hub.letGo = hub.giveUp = noop;
    hub.boost = hub.boostOn = hub.wake = hub.changing = hub.seeking = hub.moving = hub.brokeOff = function () { return false; };
    hub.contextState = function () { return 'none'; };
    hub.lastStop = hub.picks = hub.starts = hub.leftAt = function () { return 0; };
    hub.picksSince = function () { return []; };
    hub.picked = noop;
    hub.stoppedFor = function () { return ''; };
    hub.boostAvailable = boostAvailable;

    // jellyfin-web's Events.trigger runs for every event on the page. player.js wraps it once, for good, with a job per
    // event type, on while its part needs it: the watch on plugin registrations (see "when jellyfin-web leaves it out")
    // and the guard on this player's 'playbackstop'. A job, handler(obj, args, pass), passes the call on itself (pass).
    // The wrapper is never taken off: with another on top (Web Client Fixes'), putting back the trigger found does
    // nothing. So an Events object gets one: an object wrapped here is known, and a trigger with the mark (__dogearStop,
    // which Web Client Fixes' wrappers keep) has it in its chain, reached through another object.
    var triggerJobs = Object.create(null); // event type → handler
    var triggersWrapped = []; // the Events objects whose trigger this script has wrapped

    function onTrigger(ev, type, handler) {
        triggerJobs[type] = handler;
        if (!ev || triggersWrapped.indexOf(ev) >= 0 || typeof ev.trigger !== 'function' || ev.trigger.__dogearStop) {
            return;
        }
        var trigger = ev.trigger;
        var wrapper = function (obj, eventType, args) {
            var job = triggerJobs[eventType]; // bind: no scope kept for the events with no job, nearly all of them
            return job ? job(obj, args, trigger.apply.bind(trigger, this, arguments)) : trigger.apply(this, arguments);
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
        var playedFrom = 0;       // where the stream loaded last started, in ms, moved along by each seek in it (see playedMs)
        var absolute = null;      // whether a transcode's clock starts at the file's (true) or at 0; null: not known yet
        var pendingStartS = null; // direct play: the start position, until the element has gone there (or cutSilent's place)
        var startSeek = false;    // its seek there (goToStart's, or the browser's for #t=) is to come: not the listener's
        var seekTo = null;        // {ms, from, at, element, n, late, held}: a seek on its way (see "where a seek lands")
        var finalAt = null;       // stopped: where in the file it stopped (ms), until the next file plays
        var stopping = false;
        var leftAt = 0;           // when the listener last paused, or picked a place while paused (hub.leftAt), by hub.clock
        var rewinds = false;      // whether that break brings a smart rewind: the file heard, and no place picked since
        var heard = false;        // the file has played (kept from one of its streams to the next)
        var errorsLive = false;   // the element's errors are reported once it has started (before, play() rejects)
        var failStart = null;     // until then: rejects the play() of the stream starting (see onError)
        var cutShort = null;      // where the file's last stream cut short ended, in ms (see ended)
        var brokenOff = null;     // {at, left, stream, end, loads, taken, play, again}: the last stream cut short, failed or at the file's end (end: see ended), when (by hub.clock; at: moved on by each ask; left, taken: see broke), the load at the break and those at the asks, in a row (loadAgain), a Play since, asked for again (awaitOrRetryStream)
        var asksOn = false;       // DogEar asks for the stream that broke off (hub.lost): the player says it plays
        var hidPause = false;     // and jellyfin-web, told so, hasn't heard of the element's pause (hub.lost)
        var failing = false;      // while jellyfin-web is told of an error (fail)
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

        // DogEar's hook hub[name], where audiobooks.js set it, and its answer. A failure in it is thrown on its own.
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

        // How long the stream loaded last has played, in ms: 0 until it has. A seek isn't time
        // played: it moves playedFrom as far (currentTime; not Plasma's slider, which moves the element alone).
        function playedMs() {
            return fileMs() - playedFrom;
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
                if (brokenOff) {
                    brokenOff.left = 0; // the sound is back: a later break is a new one (broke)
                }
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
                if (opts && !stopping && !el.ended && !el.error) {
                    notePaused(); // the listener's Pause, not the stream's end, nor its failure (Chromium pauses then too)
                }
                hidPause = asking(); // while DogEar asks for a stream that broke off, the book is shown as playing
                if (!hidPause) {
                    fire('pause');
                }
            });
            el.addEventListener('play', function () {
                startPaused = false;
                forgetTapStart();
                elementPlayed();
                announceToPlasma();
                rewindAfterPause();
                hidPause = false;
                watchSilence();
                fire('unpause');
            });
            el.addEventListener('seeking', function () { // Plasma's slider too, which moves the element alone
                if (!startSeek) { rewinds = false; leftAt = leftAt && hub.clock(); } // as in seeking
                if (!startSeek && !seekOnItsWay()) { tellDogEar('sought', Math.floor(fileMs() * TICKS_PER_MS)); }
                startSeek = false;
                if (brokenOff && brokenOff.end && brokenOff.stream === opts && !el.ended) {
                    brokenOff = null; // back from a file's end that waited for the server (see ended): it plays on from there
                    if (!startPaused) {
                        playOn();
                    }
                }
            });
            el.addEventListener('seeked', function () {
                var s = seekTo;
                if (s && s.element && opts && !stopping) {
                    seekTo = null;
                    landed(s, fileMs());
                }
            });
            el.addEventListener('waiting', function () { watchSilence(); fire('waiting'); });
            el.addEventListener('stalled', watchSilence);
            el.addEventListener('progress', function () { fed = true; });
            el.addEventListener('ended', ended);
            el.addEventListener('error', onError);
            return el;
        }

        // The listener's Pause: a new stream of the file (a seek's, a retry's: changeStream) comes paused too. No smart
        // rewind before the start has played: nothing was heard, and the server has stepped its place back already.
        // A stream that broke off was left when its sound stopped (brokenOff.left: broke), not at the Pause that follows
        // (the listener's, or DogEar's as it gives up asking for it): a Play soon after still asks where the book is.
        function notePaused() {
            leftAt = (brokenOff && brokenOff.stream === opts && hub.brokeOff() && brokenOff.left) || hub.clock();
            rewinds = heard;
            startPaused = true;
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

        // ---- smart rewind

        // Smart rewind: on resuming after a pause, back a little, more the longer the break (DogEar's settings). At the
        // element's play, so every way of resuming gets it; none after a seek asked while paused (seeking).
        function rewindAfterPause() {
            var away = rewinds ? hub.clock() - leftAt : 0;
            rewinds = false;
            leftAt = 0;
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
            var at = fileMs(), rt = runtimeMs();
            // Direct play knows the file's real length: a VBR file's can fall short of the one Jellyfin measured. So can a
            // transcode's: a retry that finds nothing more to play, in the file's second half, is at its end.
            var full = direct() && elementSeconds() ? el.currentTime >= el.duration - 1 : nearEnd(at);
            // Cut short: an error, jellyfin-web's to answer with a new stream from here. So is a stream asked for later
            // (awaitOrRetryStream) that ends at once: the server was away, and may be again; its own retry then counts as
            // any other (dogear-bug-broken-stream-silent).
            if (!full && (retryPlayed(at) >= 2000 || (brokenOff && brokenOff.again))) {
                log('stream cut short', { at: Math.round(at), runtime: Math.round(rt) });
                cutShort = at;
                broke();
                failBreak();
                return;
            }
            cutShort = null;
            // Played to its end: reported as the whole file, wherever the stream's last reading was. jellyfin-web asks the
            // server once for what comes next, and refused, drops the book (playbackmanager.js 12.4 lines 3210-3233,
            // 2436-2452). So the end is a break too, told to jellyfin-web once DogEar's server has answered
            // (awaitOrRetryStream), or at once when DogEar doesn't ask (dogear-bug-queue-ends-server-away).
            var end = { full: full, ms: full && rt > 0 ? rt : at };
            if (!broke(end)) {
                tellEnd(end);
            }
        }

        function tellEnd(end) {
            tellDogEar('ended', { itemId: (opts.item || {}).Id, full: end.full, ticks: end.ms * TICKS_PER_MS });
            stopped(end.ms);
        }

        // How much the retry of a stream cut short played before a place (ms; Infinity: this stream is no retry).
        function retryPlayed(at) {
            return cutShort === null ? Infinity : Math.abs(cutShort - at);
        }

        // Whether a stream that ends at a place (ms) is taken for the file's end: near the length Jellyfin measured, and
        // nearer for a first one than for a retry that found nothing more there.
        function nearEnd(at) {
            var rt = runtimeMs();
            return !(rt > 0) || at >= rt - Math.min(FILE_END_SLACK_MS, rt / (retryPlayed(at) < 2000 ? 2 : 5));
        }

        // A retry whose play() failed where the last stream was cut, at the file's end: an element refuses an empty stream,
        // as not supported (its name), which a stream that broke off isn't.
        function emptyRetry(name) {
            return name === 'notsupportederror' && retryPlayed(fileMs()) < 2000 && nearEnd(cutShort);
        }

        // The stream playing broke off (cut short, or failed), told to jellyfin-web next (a break: unless its retries are
        // used up, failBreak): noted, for a retry that never comes (awaitOrRetryStream), and told to DogEar, which asks
        // for it again by itself (hub.streamLost), once the file has played. jellyfin-web counts its two retries in the
        // stream's URL (onPlaybackError, playbackmanager.js 12.4 lines 3507-3512), hours apart in a long file: a stream
        // that played a minute first counts from none again (uncounted), so that jellyfin-web answers its break at once,
        // whatever the failure. end: the stream didn't break off, the file is over ({full, ms}: see ended). Answers taken.
        function broke(end) {
            // left: when the sound stopped, by hub.clock as every time here: at the listener's Pause, for a book that
            // stands paused. A new stream that fails before it plays leaves that as it was; one that plays ends it
            // (element). A place picked since doesn't move it: DogEar's own seeks (the smart rewind, a credits skip)
            // come as the listener's do, and a question cut short by one would miss a move elsewhere.
            var now = hub.clock(), since = silenced || now, last = brokenOff || {}, played = playedMs();
            // loads: in a row. A stream that played a minute ends the row, and so does another one than the last (a place
            // picked meanwhile brings it) that played at all.
            var loads = played >= (last.stream === opts ? 60000 : 1000) ? 0 : last.loads || 0;
            brokenOff = { at: now, stream: opts, end: end, loads: loads, left: last.left || (startPaused && leftAt) || since };
            if (!end && played >= 60000) {
                uncounted();
            }
            // taken: the break is DogEar's (its answer): it asks for it, or, the book paused, a Play will. One that
            // isn't (a SyncPlay group, a book it doesn't follow, no page) is jellyfin-web's alone, as without this
            // player's asking.
            return (brokenOff.taken = heard && !!tellDogEar('streamLost', { left: brokenOff.left, at: since, ended: !!end }));
        }

        // A new stream whose start failed (name: its play()'s error) with no failure to answer jellyfin-web with:
        // - an empty retry: the file's end;
        // - any other new stream, of a break DogEar takes (broke: the file has played here, and its page asks): the
        //   connection's doing, whatever the element calls it. Chromium reports a stream cut off or refused as it starts
        //   as not supported (seen live). Answered, jellyfin-web would retry at once, twice, then stop the book
        //   (playbackmanager.js 12.4 lines 1817, 3512-3529). So it is a break, noted here if not yet: DogEar asks again.
        function endedOrBroke(streamInfo, name) {
            if (emptyRetry(name)) {
                self.isChangingStream = false; // or jellyfin-web lets the stop go unheard
                ended();
                return true;
            }
            if (!streamChange(streamInfo) || name === 'mediadecodeerror') {
                return false;
            }
            if (el.error && !(brokenOff && brokenOff.stream === opts)) {
                broke();
            }
            if (!brokenOff || !brokenOff.taken) {
                return false;
            }
            self.isChangingStream = false;
            log('new stream failed as it started', name);
            return true;
        }

        function uncounted() {
            if (opts.url) {
                opts.url = opts.url.replace(/([?&])Allow(Video|Audio)StreamCopy=false/gi, '$1');
            }
        }

        // A break told to jellyfin-web, which answers with a new stream from there, or, its two retries used up (their
        // second mark is in the stream's URL, unless it played a minute: broke), by stopping the book. So that one isn't
        // told when DogEar takes the break: DogEar asks instead, some seconds on and a few times at most, and an ask
        // (again: DogEar's, or a Play's) starts the retries over.
        function failBreak(again) {
            if (!again && brokenOff.taken && silenced && hub.clock() - silenced > SILENT_LOOKS_STARTING * SILENCE_LOOK_MS + 60000) {
                return; // found over a minute late (a page frozen in a silence): DogEar asks first whether the book went on elsewhere
            }
            if (loadAgain(again)) {
                return;
            }
            if (/AllowAudioStreamCopy=false/i.test(opts.url)) {
                if (again) {
                    uncounted();
                } else if (brokenOff.taken) {
                    return;
                }
            }
            fail('NETWORK_ERROR');
        }

        // A direct play's break, answered here: its address is loaded again from where it broke off, and jellyfin-web isn't
        // told, whose retry always asks for a conversion (playbackmanager.js 12.4 line 3519), or stops the book of a user
        // who may not convert (lines 3484-3487). At once at the first break, or after a minute played; then at each ask.
        // The third ask in a row goes to jellyfin-web's conversion, where there is one: a file the server refuses, or cuts
        // at one spot, may play converted. Only a break DogEar takes (broke): nobody else would ask again. As video.js's
        // reload-source-on-error and nup's audio-wrapper.ts do (dogear-idea-player-reloads-direct-stream).
        function loadAgain(again) {
            if (!direct() || !brokenOff.taken || (again && brokenOff.loads > 2 && (opts.mediaSource || {}).SupportsTranscoding !== false)) {
                return false;
            }
            if (!brokenOff.loads || again) {
                // 1: the load at the break, counted at an ask even when it wasn't made (a break found late: failBreak).
                brokenOff.loads = again ? (brokenOff.loads || 1) + 1 : 1;
                reload();
            }
            return true;
        }

        function reload() {
            var stream = opts, start = startsAsked, ms = placeMs(), cut = brokenOff;
            log('the same file again', { s: Math.round(ms / 100) / 10, loads: brokenOff.loads });
            stream.playerStartPositionTicks = Math.floor(ms * TICKS_PER_MS);
            var loaded = load(stream, true);
            landHere(stream);
            loaded.play.then(function () {
                if (loaded.stands()) {
                    loaded.started();
                    tellStart(stream, 'started', start);
                }
            }, function (e) {
                var name = nameOf(e);
                if (!loaded.stands()) {
                    return; // stopped, or loaded once more
                }
                if (name === 'notallowederror' || name === 'aborterror') {
                    startBlocked(stream, name, start, loaded.started);
                } else if (name === 'mediadecodeerror') {
                    fail('MEDIA_DECODE_ERROR'); // the file's matter, not the connection's
                } else if (brokenOff === cut ? !broke() : !brokenOff.taken) { // a break again, noted by onError if that came first
                    fail('NETWORK_ERROR'); // DogEar doesn't ask any more (a SyncPlay group joined since)
                }
            });
        }

        // Told to jellyfin-web, which asks for a new stream from currentTime(), or, as 0 is no place to it, from where the
        // last one started (playbackmanager.js 12.4 line 3513): the file's very start is 1 ms meanwhile.
        function fail(type) {
            failing = true;
            try {
                fire('error', [{ type: type }]);
            } finally {
                failing = false;
            }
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

        // jellyfin-web reads currentTime() at 'stopped' and as it starts the next file: finalAt, where a seek under way goes.
        function stopped(atMs) {
            var src = opts.url;
            finalAt = atMs != null ? atMs : placeMs();
            stopping = true;
            rewinds = false;
            heldOver = startPaused || (el.paused && !hub.brokeOff()); // see "a pause between two files"
            el.pause();
            clearElement();
            try {
                fire('stopped', [{ src: src }]);
            } finally {
                opts = null; // a listener failing in there mustn't leave this player half stopped
                stopping = false;
            }
        }

        function clearElement() {
            errorsLive = false;
            failStart = null;
            pendingStartS = null;
            seekTo = null;
            el.removeAttribute('src');
            el.load();
        }

        function onError() {
            var code = el.error ? (silenced ? 2 : el.error.code) : 0; // cutSilent's doing: the connection's
            if (!opts || code === 1 || !code) {
                return; // nothing plays, aborted for a new source, or no code
            }
            if (!errorsLive) {
                broke();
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
            broke();
            if (code === 2 || (code === 4 && brokenOff.loads)) { // loaded again, and refused: some browsers answer play() first
                failBreak();
            } else {
                fail(code === 3 ? 'MEDIA_DECODE_ERROR' : 'MEDIA_NOT_SUPPORTED');
            }
        }

        // ---- a stream gone silent

        // A connection can go silent without closing (a router that vanishes): the element then waits for good, with no
        // error, also once the network is back (seen live in Chromium and Firefox). It says 'waiting' as it runs dry
        // (Firefox not always, its readyState still 4) and 'stalled' once, after 3 s with no data. From either on, or a
        // Play, it is looked at every 5 s until it moves on with data coming, or none needed. Asking for data
        // (networkState 2), getting none and standing still for 15 s, or a minute as a conversion starts (ffmpeg can be
        // that slow), its source is taken away: it fails, a break as any other (onError). Not in a SyncPlay group, where
        // jellyfin-web answers a break by stopping the book. dogear-bug-silent-connection.
        var SILENCE_LOOK_MS = 5000, SILENT_LOOKS = 3, SILENT_LOOKS_STARTING = 12;
        var fed = false;      // data came since the last look
        var watching = 0;     // the next look's timer
        var silenced = 0;     // the source was taken away: when the sound stopped, by hub.clock

        function watchSilence() {
            if (!opts || !heard || startPaused || watching) {
                return;
            }
            var at = el.currentTime, stoodAt = hub.clock(), looks = 0;
            fed = false;
            watching = setTimeout(function look() {
                var moved = el.currentTime !== at, asks = el.networkState === 2;
                var over = !opts || startPaused || el.error || el.ended || (watchedPm || {}).syncPlayEnabled || (moved && (fed || !asks));
                looks = moved || fed || !asks ? 0 : looks + 1;
                at = el.currentTime;
                if (!looks) {
                    stoodAt = hub.clock(); // it stands still since
                }
                fed = false;
                var silent = !over && looks >= (direct() || playedMs() >= 1000 ? SILENT_LOOKS : SILENT_LOOKS_STARTING);
                watching = over || silent ? 0 : setTimeout(look, SILENCE_LOOK_MS);
                if (silent) {
                    cutSilent(stoodAt);
                }
            }, SILENCE_LOOK_MS);
        }

        function cutSilent(stoodAt) {
            var ms = fileMs();
            log('stream silent', { s: Math.round(ms / 100) / 10, started: errorsLive });
            silenced = stoodAt;
            pendingStartS = ms / 1000; // the element is at 0 from here on
            el.src = 'data:,'; // no source at all would give no error
        }

        // ---- how a start went

        // How a stream's start went, for DogEar (hub.started), once its play() has settled: 'started' (it plays),
        // 'refused' (it waits for a tap, see "a book started without a tap"), 'interrupted' (paused, stopped or replaced
        // first), 'passed over' (for a newer pick still on its way to another player, see losesLate: nothing plays here
        // any more) or 'failed' (jellyfin-web tries a transcode or gives up). And 'asleep', whether or not its play() has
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

        // From the moment a seek is asked until it lands, the player is where it goes (hub.position, and placeMs for
        // currentTime): DogEar acts on the place picked, and jellyfin-web reports it and skips on from it (seekRelative).
        // The element's own seek (currentTime(ms), in direct play) lands at its 'seeked'; any other at the play() of
        // jellyfin-web's new stream from there (changeStream), the old one playing on meanwhile. DogEar's seeks and the
        // player's own (seekFile), and jellyfin-web's, through playbackManager.seek (watchSeeks), are all seen, and
        // DogEar hears of each as it lands (hub.seeked: from where, to where, in ticks). One that hasn't landed in 15 s is
        // late: the player is where its stream is meanwhile, and the seek still lands should its stream come. While a new
        // stream is on its way, the old one running out or failing is no end of the file, nor an error (waitsForSeek). A
        // seek's stream that comes once a newer seek has landed isn't played (staleChange).
        var SEEK_LANDS_MS = 15000;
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
                deps.playbackManager.seek(Math.floor(ms * TICKS_PER_MS), self, true); // true: DogEar's own (watchSeeks)
            }
        }

        // A seek asked, to ms in the file (own: the element's own), from where the player is (where the seek before it
        // goes, if one is on its way). One asked while paused is the place the listener picked: no smart rewind from it.
        function seeking(ms, own) {
            var s = seekOnItsWay();
            seekTo = { ms: Math.max(0, ms), from: s ? s.from : fileMs(), at: hub.clock(), element: !!own, n: ++seeksMade };
            rewinds = false; // here too: a new stream fires no 'seeking'
            leftAt = leftAt && seekTo.at;
        }

        // Where the player is, in ms (null when nothing plays): where a seek on its way for a new stream goes, otherwise
        // where the stream is (the element's own seek puts the element there at once).
        function placeMs() {
            var s = seekOnItsWay();
            return s && !s.element ? s.ms : fileMs();
        }

        // The seek on its way (not late), or null.
        function seekOnItsWay() {
            if (seekTo && !seekTo.late && hub.clock() - seekTo.at >= SEEK_LANDS_MS) {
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
        // only once the server has answered for the new stream, so the old one can run out or fail before that: neither is
        // the file's end, nor an error to retry from the old place (the retry could replace the seek). The new stream's
        // play() lands the seek. Should none come before the seek is late, again() looks at the element then, as the old
        // stream left it; a stream coming after that finds the file stopped (staleChange). A Stop meanwhile is heard as
        // ever. The element's own seek brings no new stream: run past the end, it is the end.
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
            }, s.at + SEEK_LANDS_MS - hub.clock());
            return true;
        }

        // jellyfin-web's seeks for this player (playbackManager.seek: the one it names, else the current one), from its
        // first start on. They go on as they are, but for one meant for this player's file on its way: passed on naming
        // this player (see "a pause as a file comes").
        function watchSeeks(pm) {
            var seek = pm.seek;
            if (typeof seek !== 'function') {
                return;
            }
            pm.seek = function (ticks, player, own) {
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
                    if (!own) { tellDogEar('sought', t); }
                }
                return seek.apply(this, args);
            };
        }

        // ---- what jellyfin-web asks of a player

        self.canPlayMediaType = function (mediaType) {
            return (mediaType || '').toLowerCase() === 'audio';
        };

        // No remux (playbackmanager.js v12.4 lines 489-494): Jellyfin's is MPEG-TS (StreamBuilder.cs v12.4 lines 130-134,
        // 485-500), which no audio element plays, so each start and seek of an MP3 book with "Always remux MP3" failed
        // once before its conversion was asked for (dogear-bug-mka-fails-before-fallback).
        self.supportsPlayMethod = function (method) {
            return method !== 'DirectStream';
        };

        self.canPlayItem = function (item) {
            return !!item && item.Type === 'AudioBook';
        };

        self.getDeviceProfile = function (item, options) {
            if (!options && (!opts || failStart) && self.canPlayItem(item)) { // a start's: its file is on its way here
                watchPlaybackManager();
                noteComing(item);
            }
            if (options && opts) {
                watchStops(item);
                changesAsked.push({ item: item, ms: placeMs(), n: ++seeksMade, retry: !!options.isRetry });
                // a live note stays until superseded: its stream can come after 20 newer notes (a slow server)
                var olds = 0;
                changesAsked = changesAsked.reverse().filter(function (c) { return !c.old || ++olds <= 20; }).reverse();
            }
            var base = appHost && typeof appHost.getDeviceProfile === 'function' ? appHost.getDeviceProfile(item, options) : null;
            return Promise.resolve(base).then(deviceProfile);
        };

        // jellyfin-web's stream for this player (`playbackmanager.js` 12.4 lines 2163-2179), and the one it held before it
        // last set it: a refused change of stream gives that back. Between two files that is the ended file's stream, not
        // the null this player holds: that file's start reads its item (lines 3585-3589, 3617), which would throw on none,
        // and every later play with it. Every write counts, the player's own give-backs too.
        var heldNow = null, heldBefore = null;
        Object.defineProperty(self, 'streamInfo', {
            configurable: true,
            enumerable: true,
            get: function () {
                return heldNow;
            },
            set: function (v) {
                heldBefore = heldNow;
                heldNow = v;
            }
        });

        // The play session id jellyfin-web reports this player's play by (`playbackmanager.js` 12.4 lines 773-784, 2223):
        // the stream's own when the server gave it one (a transcode's, which it is stopped by: PlaystateController.cs
        // 12.4 lines 252-255). A file played directly has none (line 2942): its play gets one here, the same until the
        // file's next start, that names this page. Two tabs of one browser are one device to Jellyfin, and one session,
        // and the server tells by it which tab a report is from (PlaybackMonitor's PageOf), so that a tab left paused
        // doesn't take back the place another tab reached (dogear-bug-two-tabs-same-book). It is no transcode's id:
        // watchStops answers jellyfin-web's request to stop it.
        var playMade = null;
        self.playSessionId = function () {
            return heldNow ? heldNow.playSessionId || playMade : null;
        };

        // jellyfin-web's request to stop a play's transcodes, before a change of its stream and after (playbackmanager.js
        // 12.4 lines 1788-1797): one by the id of a file played directly here is answered at once, with none sent. Such a
        // file has no transcode to stop, and a request that fails leaves the change undone (line 1791 has no handler).
        // Wrapped on the prototype of jellyfin-web's own client (line 1735), before the first change.
        var stopsOf = null; // that prototype, once wrapped
        function watchStops(item) {
            var connections = deps.ServerConnections, client = connections && item && connections.getApiClient(item);
            var proto = client && Object.getPrototypeOf(client), stop = proto && proto.stopActiveEncodings;
            if (typeof stop !== 'function' || stopsOf === proto) {
                return;
            }
            stopsOf = proto;
            proto.stopActiveEncodings = function (id) {
                return /^dogear-/.test(id) ? Promise.resolve() : stop.apply(this, arguments);
            };
        }

        function fileAsked(streamInfo) {
            seekTo = null; // only jellyfin-web's change of the file's stream can be where a seek lands
            supersede(seeksMade, true);
            cutShort = brokenOff = null; // the file started again, wherever it broke off before
            startAskedAt = Date.now();
            startsAsked++;
            playMade = 'dogear-' + PAGE + '-' + startsAsked;
            startNumber = streamInfo.dogearStart;
            heldOver = false;
            afterOther = !!leftBehind(watchedPm);
        }

        // ---- a play and its stream

        self.play = function (streamInfo) {
            var change = streamChange(streamInfo);
            if (change && staleChange(streamInfo)) {
                self.streamInfo = heldBefore; // jellyfin-web set it before play(): given back, so it reports nothing for it
                return Promise.resolve();
            }
            var m = change ? {} : startOf(streamInfo.item, streamInfo.playerStartPositionTicks || 0, true, streamInfo.aspectRatio);
            if (overtaken(streamInfo) || lateStart(streamInfo, m) || loses(streamInfo, m)) {
                return unanswered(streamInfo); // a Stop overtook it, DogEar gave up on it, or it lost to another start
            }
            element();
            if (!change) {
                fileAsked(streamInfo);
            }
            var start = startsAsked, loaded = load(streamInfo, change);
            fileOf(streamInfo.item).coming = false;
            landHere(streamInfo);
            return loaded.play.then(function () {
                var over = losesLate(streamInfo, start);
                loaded.started();
                return over || (emptied(streamInfo) ? (tellStart(streamInfo, 'interrupted', start), unanswered(streamInfo)) : tellStart(streamInfo, 'started', start));
            }, function (e) {
                return losesLate(streamInfo, start) || startFailed(streamInfo, start, e, loaded.started);
            });
        };

        // A stream set on the element and played from its start, or left paused; more: another stream of the file here, or
        // the same again (loadAgain). play: how its play() went (startPaused: at once); started: to be called once it
        // has; stands: whether it is still the stream loaded last.
        var loadNumber = 0;
        function load(streamInfo, more) {
            var a = element(), mine = ++loadNumber;
            heard = heard && more; // a new file's hasn't been
            startAsleep = streamInfo; // DogEar is told should it start into a sound path that stays asleep (watchSleep)
            watching = clearTimeout(watching);
            silenced = 0;
            opts = streamInfo;
            var transcode = streamInfo.playMethod === 'Transcode';
            var startTicks = streamInfo.playerStartPositionTicks || 0;
            playedFrom = startTicks / TICKS_PER_MS;
            startMs = transcode ? playedFrom : 0;
            absolute = null;
            pendingStartS = !transcode && startTicks > 0 ? startTicks / TICKS : null;
            startSeek = pendingStartS >= 0.5;
            finalAt = null;
            rewinds = more && startPaused && rewinds; // kept paused: its break goes on
            errorsLive = false;
            log('play', { item: streamInfo.item && streamInfo.item.Id, method: streamInfo.playMethod, startS: Math.round(startTicks / TICKS) });
            // As Jellyfin's own player: CORS for the server's files, so Web Audio can read them (the sound path), and none
            // for a remote site, which may not allow it. Once the element is routed, media fetched without CORS would be
            // silent: a remote source then asks for it too, and jellyfin-web plays one refused through the server.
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
            var p = startsPaused(more) ? null : a.play();
            var failed = new Promise(function (resolve, reject) {
                failStart = function (code) {
                    var e = new Error('media error ' + code);
                    e.name = code === 4 ? 'NotSupportedError' : code === 3 ? 'MediaDecodeError' : 'NetworkError';
                    reject(e);
                };
            });
            var stands = function () { return opts === streamInfo && mine === loadNumber; };
            return {
                play: Promise.race([p && p.then ? p.catch(function (e) {
                    if (silenced) {
                        return failed; // the element's error follows (onError)
                    }
                    throw e;
                }) : Promise.resolve(), failed]),
                stands: stands,
                started: function () {
                    if (stands()) {
                        errorsLive = true;
                        failStart = null;
                        hub.giveUp(startNumber); // see "a start given up on"
                    }
                }
            };
        }

        // A seek on its way, or a late one, lands with a new stream from there, once that is set up (DogEar reads the place);
        // another change of the file's stream (an older seek's, a retry) leaves it be.
        function landHere(streamInfo) {
            var seek = seekTo, ms = (streamInfo.playerStartPositionTicks || 0) / TICKS_PER_MS;
            if (seek && Math.abs(ms - seek.ms) < 1000) {
                seekTo = null;
                landed(seek, ms);
            }
        }

        // A stream's play() was refused, interrupted or failed: the answer play() gives jellyfin-web.
        function startFailed(streamInfo, start, e, started) {
            var name = nameOf(e), held = opts === streamInfo;
            if (name === 'notallowederror' || name === 'aborterror') {
                startBlocked(streamInfo, name, start, started);
                // Blocked until a tap (the listener can press play), or replaced by a newer source; or a Stop overtook it
                // as it loaded ("a stop between two items").
                return name === 'aborterror' && emptied(streamInfo) ? unanswered(streamInfo) : undefined;
            }
            if (held) {
                failStart = null;
                if (endedOrBroke(streamInfo, name)) {
                    return new Promise(noop); // an answer would report on a file over by now, or stop the book
                }
            }
            tellStart(streamInfo, 'failed', start);
            throw e;
        }

        function startBlocked(streamInfo, name, start, started) {
            started();
            if (name === 'notallowederror' && opts === streamInfo) {
                startAtTap(streamInfo);
            }
            tellStart(streamInfo, name === 'notallowederror' ? 'refused' : 'interrupted', start);
        }

        function nameOf(e) {
            return ((e && e.name) || '').toLowerCase();
        }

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
                rewinds = false;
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
                if (opts && el && isFinite(ms)) { // a remote client's Seek can name no place
                    playedFrom += ms - fileMs(); // before the place changes
                    pendingStartS = null;
                    seeking(ms, true);
                    el.currentTime = streamSeconds(Math.max(0, ms));
                }
                return undefined;
            }
            var at = opts ? placeMs() : finalAt;
            return at != null ? (failing ? Math.max(1, at) : at) - addedMs() : 0;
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

        // Direct play seeks in the file; a transcode can't, nor an element that failed (jellyfin-web asks the server for a
        // new stream from there).
        self.seekable = function () {
            if (!direct() || !el || el.error || !el.seekable || !el.seekable.length) {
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
                pauseNext = !!(failStart && coming()) || moveUnderWay(); // see "a pause between two files"
                tellDogEar('pauseAsked');
                forgetTapStart();
                if (opts && !startPaused) {
                    notePaused(); // here too: an element whose stream has run out or failed is paused already, and fires none
                }
                el.pause();
            }
        };

        // At a stream's end or failure, whether a new one is due: for a seek, a change of stream (endAfterChange) or one
        // that broke off. Only the last can be left with nothing to end the wait: 15 s after it, or after the place picked
        // since, Play reports the error again, which asks for the stream there again. One pressed sooner does then,
        // unless a Pause, a Stop or a new stream came meanwhile. DogEar's own ask (byDogEar: hub.askAgain) is made as
        // it comes, once its server has answered. Each is jellyfin-web's next retry (a stream the device can't play as
        // first sent, a copy, is then converted in full), and the one after its two starts them over (failBreak).
        // A file at its end that waited for the server (see ended), with no place picked since: jellyfin-web is told of the
        // end at DogEar's ask. A Play has DogEar ask its server again.
        function awaitOrRetryStream(byDogEar) {
            var seek = seekTo && !seekTo.element ? seekTo : null, cut = brokenOff && brokenOff.stream === opts ? brokenOff : null;
            if (!cut) {
                return self.isChangingStream || (!!seek && (!!seekOnItsWay() || seek.held === opts));
            }
            var asked = seek && seek.at >= cut.at ? seek : cut, wait = asked.at + SEEK_LANDS_MS - hub.clock();
            if (cut.end && asked === cut) {
                if (byDogEar || !broke(cut.end)) {
                    tellEnd(cut.end);
                }
                return true;
            }
            if (byDogEar || wait <= 0) {
                asked.at = cut.at = hub.clock();
                asked.late = self.isChangingStream = false; // a seek is on its way again; a change was stuck (endAfterChange)
                cut.again = true; // see ended
                failBreak(true);
                if (!byDogEar) {
                    cut.taken = !!tellDogEar('streamLost', { left: cut.left, at: cut.at }); // should this ask fail too
                }
            } else if (!cut.play) {
                cut.play = setTimeout(function () {
                    cut.play = 0;
                    if (brokenOff === cut && hub.brokeOff()) {
                        playOn();
                    }
                }, wait);
            }
            return true;
        }

        // Play. DogEar may take it (hub.playAsked), to ask first where the book is now: it calls playOn or starts it there.
        self.unpause = function () {
            betweenFiles(false);
            pauseNext = false;
            if (!hub.leftAt() || !tellDogEar('playAsked', leftAt)) {
                playOn();
            }
        };

        function playOn() {
            startPaused = false;
            if (!el || !opts) {
                return;
            }
            if (hub.brokeOff() && awaitOrRetryStream()) {
                log('play before the new stream'); // play would replay the old one from its start, or load nothing (failed)
                return;
            }
            var p = el.play();
            if (p && p.catch) {
                p.catch(function (e) { log('unpause refused', String(e && e.name)); });
            }
        }

        self.resume = self.unpause; // a retry after an error

        // While DogEar asks for a stream that broke off, the book is shown as playing: a press on any control is then
        // a Pause, which ends the asking and keeps the book quiet (dogear-bug-broken-stream-silent).
        function asking() {
            return (asksOn || (silenced && !el.error)) && hub.brokeOff(); // or is about to: the failure of a silent one is to come
        }

        self.paused = function () {
            return el && opts ? el.paused && !asking() : pausedBetween();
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

        // Jellyfin's skips (12.4 lines 3974-3996: the lock screen, a headset) are the player's own when it has these.
        [['rewind', -1], ['fastForward', 1]].forEach(function (w) {
            self[w[0]] = function (ms) {
                return tellDogEar('skipAsked', w[1]) || deps.playbackManager.seekRelative(w[1] * ms * TICKS_PER_MS, self);
            };
        });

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

        // Another player, stopped for a book after a song or a video, stays current with nothing loaded until the book's
        // start is reported (`playbackmanager.js` 12.4 lines 3627-3635, 3366). A play refused here, or stopped as its
        // file loads, never is, and every later play then throws there (3617): that player is let go, as
        // removeCurrentPlayer would (945-950; root CLAUDE.md, One plugin per conversation). Never a remote device's, nor one with
        // its own queue: the Android app's video player doesn't tell what it plays (ExoPlayerPlugin.js v2.7.3). A video's
        // only when emptied for a file of this player's (named): its own next video may still wait for the server.
        function leftBehind(pm) {
            try {
                var cur = pm && pm._currentPlayer;
                return cur && cur !== self && cur.isLocalPlayer && !cur.getPlaylist && !pm.currentItem(cur)
                    && (!cur.canPlayMediaType('Video') || self.canPlayItem(named)) ? cur : null;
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

        // Android suspends a Web Audio context whenever something else takes the audio (a call, another app) and never wakes
        // it, nor tells the page: the element then plays into a sleeping context, silent and stuck. The sound path is woken
        // whenever the element plays, when the page comes back to the front, when DogEar asks (hub.wake: Play pressed), at
        // the next tap or key press where Android wants one, and while the element plays into it asleep (watchSleep). A
        // start that stays asleep through those wakes is told to DogEar (tellStart: 'asleep').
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

        // It has started some other way, or was paused: no tap is awaited any more.
        function forgetTapStart() {
            if (tapStarts) {
                tapStarts = null;
                stopTapStart();
            }
        }

        function tapToStart(e) {
            var waiting = tapStarts;
            if (!waiting || leftToPage(e)) {
                return;
            }
            forgetTapStart();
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
        // (onPlaybackChanging): it clears the stream it held for this player, then announces the stop, naming the video.
        // The app's own player never becomes current, so this player stays current with nothing loaded, and the next play
        // throws inside jellyfin-web (onPlaybackChanging reads currentItem(...).ServerId), which swallows it: nothing
        // plays until the app restarts. So this player is let go right there, at a stop of its own that names an item it
        // doesn't play (canPlayItem) and leaves it current with nothing loaded. At a change to another book or file only
        // for a newer play: the file on its way here, the older, won't be played (see "the newest start wins"), so that
        // play would throw too. It is let go at the stop if the newer play was asked by then (stoppedForPlay), and
        // otherwise, or left over some other way, before the next play.
        // It goes with its target, which playbackManager keeps apart from _currentPlayer: a change to a player whose
        // target it still holds isn't announced (12.4 lines 953 and 67), and the now-playing bar would stay down at this
        // player's next start. setActivePlayer('localplayer') with no player current clears it, announcing nothing (805).
        //
        // Then no player is current until the new item starts. A Stop in that time still reaches this player (see "a
        // stop between two items"). Should playbackManager give up on the new item (cancelPlayback, 2419), it announces no
        // player change, and the now-playing bar and Android's notification stay on the book: it is announced here,
        // also when this player was let go for a newer play (letGoPlay) and that one is given up on.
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

        // Whether this player was let go, at its stop for an item another player plays or for a play (letGoPlay),
        // and no player is current yet. A cancelled play then announces that it is gone, and a Stop goes to it: once,
        // so each clears letGoPlay, the Stop only when it ends something (else nothing is reported for it).
        function letGoUntold(pm) {
            return letGoUnderWay(pm) || (letGoPlay && !pm._currentPlayer);
        }

        // playbackManager's 'playbackcancelled' (before the change is noted as over): see the top of this section.
        function cancelledAfterLetGo(pm) {
            if (letGoUntold(pm)) {
                letGoPlay = false;
                log('player change announced after a cancelled play');
                tellPlayerGone(pm, self);
            }
        }

        // ---- changes of item

        // In a change of item, this player holds nothing, or the old item, until the new one plays. jellyfin-web is
        // changing items from playbackManager.play until its promise settles, and from a stop that names a next item until
        // playbackstart, playbackcancelled, playbackerror or a Stop that ends it (see "a stop between two items"); 15 s at
        // most, as some changes end with no event (onPlaybackStopped's for a video with the user's autoplay off). DogEar
        // asks it (hub.changing), and so do a Stop between two items and the look for a leftover player.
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

        // A theme song Jellyfin starts for the page shown: nobody picked it (themeMediaPlayer.js 12.4 lines 41-46, the
        // only play with enableRemotePlayers false). playPicked: a play asked (o: its options), save that one.
        function themeSong(o) {
            return !!o && o.enableRemotePlayers === false;
        }

        function playPicked(o) {
            if (!themeSong(o)) {
                picked((o && (o.ids || (o.items || []).map(function (i) { return i && i.Id; }))) || []);
            }
        }

        // playbackManager's 'playbackstop' naming a next item: a change of item begins.
        function stopReported(pm, info) {
            if (info && info.nextItem) {
                changeAt = Date.now();
                named = info.nextItem.item || info.nextItem;
                var mark = (named.playOptions || {}).aspectRatio;
                (marked[mark] || {}).givenUp = false; // see "a start given up on"
                letGoChange = stoppedForAnother(pm, info);
                stoppedForPlay(pm, info.player === self, startOf(named, null, false, mark).n);
            }
        }

        // Hooked as the player is made, so that every play asked in the page has its number (see "the newest start
        // wins"); or, with no playbackManager yet, at DogEar's first start (hub.watch) or as a start first asks for this
        // player's profile. Its play(), stop() and moves run and answer as they are. A fresh page's playbackManager has no _currentPlayer until
        // a play has landed: leftover reads it whenever it is there.
        function watchPlaybackManager() {
            var pm = deps.playbackManager;
            if (watchedPm || !pm || typeof pm.play !== 'function') {
                return;
            }
            watchedPm = pm;
            watchStop(pm);
            watchMoves(pm);
            watchPause(pm);
            watchSeeks(pm);
            var play = pm.play;
            pm.play = function () {
                var at = Date.now(), m = noteStart(arguments[0], beginMove()), result;
                letGoBefore(pm, m);
                playsUnderWay.push(at);
                playPicked(arguments[0]);
                stopEnded.forEach(function (s) { s.old = true; }); // see endedFor
                pauseNext = false;
                var settled = m.settle = function () { // m.settle: see lost
                    var i = playsUnderWay.indexOf(at);
                    m.settled = true;
                    m.options = null; // read only while it is under way (see shown)
                    startsOver(m);
                    if (i >= 0) {
                        playsUnderWay.splice(i, 1);
                    }
                    if (move === m) {
                        move = null; // its new item started, or went elsewhere, or it failed
                    }
                };
                // Resolved, it is taken to have landed the change of item announced since, unless a newer move is under
                // way (that one's). Failed, it announced none (playInternal catches a failure after its stop, 2412-2416).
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
            events.on(pm, 'playbackstop', function (e, info) { stopReported(pm, info); });
            ['playbackstart', 'playbackcancelled', 'playbackerror'].forEach(function (type) {
                events.on(pm, type, function (e, player) {
                    (firstOn[type] || noop)(pm, player);
                    // An older start's report, or error (which names no player, 12.4 line 3529, but follows the play()
                    // of the start it fails): Next pressed as the file loads. The move, its Pause and its change stay.
                    if ((player === self || type === 'playbackerror') && (move ? startAskedAt < move.at : coming())) {
                        changeAt = move && changeAt >= move.at ? changeAt : 0;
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

        // ---- the newest start wins

        // A play asked with no player current (a player becomes current only as its start is reported, `playbackmanager.js`
        // 12.4 line 3366) is stopped by no play asked meanwhile (onPlaybackChanging, 3615-3650), and nothing cancels one:
        // both would play, the one reported first out of reach of Stop and Pause; or the older one, slower, would replace
        // the newer. So each play asked of playbackManager has a number, and the newest wins, whichever comes first:
        // - a file's play() isn't played while a newer play is under way, or while one that reached a player plays
        //   there (loses); nor is its file, once loaded, with a newer play under way that it wasn't stopped for (losesLate);
        // - this player, stopped for a play with a newer one asked since, is let go: the newer one would throw on it
        //   (3617), and the older one's file won't be played (stoppedForPlay, letGoBefore).
        // What a play started isn't taken back: a file loading as another local player's start is reported ends its
        // load, whichever is the newer (giveWay), and a file whose play() comes as such a player plays isn't played.
        // A play() that isn't played is left unanswered (see "a stop between two items"), nothing is fired (a 'stopped'
        // would reset the other item's queue), and DogEar is told the start was interrupted, unless it lost to a newer
        // play: it isn't the start DogEar watches then. A theme song is no pick of the listener's: no play a file loses
        // to (see noteStart). Limits: one that starts as a book loads ends the load, and one asked as a book loads may
        // stop it once it plays (its play is Jellyfin's, and comes to its stop then); an older play of Jellyfin's player
        // that starts once a newer book plays here plays beside it (that player isn't this script's to stop:
        // wcf-bug-older-song-over-marked-play); an older play that comes to its stop only once the newer one plays (it
        // fetches its items first, 2139-2141) replaces it; a start is reported for a play() that failed too (2775-2778), and a
        // play under way may fail yet, so a book may lose to an item that then fails, and nothing plays; a pick as the
        // queue's next file loads throws in jellyfin-web (3617: that file is no numbered play's, so the player isn't let
        // go for the pick); and Jellyfin's own plays have no mark: which play a file is of is taken from its item and
        // its place (startOf).
        // the stream that lost, to another player's start or a newer start here (replaced): its play() isn't answered
        var gaveWay = null;
        var stoppedStream = null; // the stream on its way when a Stop ended its move (see emptied)
        // the plays asked of playbackManager under way (their moves)
        var starts = [];
        // the newest play's number, that of the newest playing in a player (0: none, or a play has taken over what
        // played), and that of the play this player was last stopped for (see stoppedForPlay)
        var startNo = 0, reachedNo = 0, stopNo;
        var numbered = {}; // by DogEar's start, its plays' number
        var playHere = {}; // the play whose file came here last (its move); {} for a file of no play known
        var letGoPlay = false; // this player was let go for a play, and no start reported since (see letGoUntold)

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

        function underWay(s) {
            return !s.settled && Date.now() - s.at < PLAY_SETTLES;
        }

        // A play asked of playbackManager (its options: items or ids, from startIndex), numbered and noted with the
        // item it starts with (first, id) and its place (ticks), and its options (see shown).
        function noteStart(options, m) {
            var o = options || {};
            starts = starts.filter(underWay).concat(m);
            m.first = (o.items || o.ids || [])[o.startIndex || 0];
            m.id = bareId(m.first && (m.first.Id || m.first));
            m.ticks = o.startPositionTicks || 0;
            m.options = o;
            m.start = +(/^dogear-(\d+)/.exec(o.aspectRatio) || [])[1]; // see "a start given up on"
            m.here = !!m.start || self.canPlayItem(m.first); // it comes to this player (see losesLate)
            if (m.start) {
                marked[o.aspectRatio] = m;
                // DogEar's plays of one start (sent again when the first seemed lost) are one play: whichever comes
                // first plays.
                m.n = numbered[m.start] = numbered[m.start] || ++startNo;
            } else {
                m.n = themeSong(o) ? 0 : ++startNo; // no pick of the listener's: numbered 0, no file loses to it
            }
            return m;
        }

        // The play that asked for an item whose start comes (seen: it has come), or none known. DogEar's is told by its
        // mark, however long ago it was asked; the queue may bring its item again, mark and all, which is no play's.
        // Jellyfin's own have none: of those under way that haven't come, one that starts with the item: the one that
        // named this very item (a play's items are handed on as they are, `playbackmanager.js` 12.4 lines 1835-1839),
        // or else the oldest asked from the place it starts at (ticks, when known), or else the oldest. Or else, for a
        // song another player starts, the oldest that named its album (handed what the server lists for it,
        // translateItemsForPlayback, 1824; a song always names its album, jellyfin-server 12.4 DtoService.cs lines
        // 1310-1315). Limit: a book's file handed to a play that named a folder or a playlist doesn't name it (it
        // names no album, Audio.cs line 61, and its ParentId comes only when asked for, DtoService.cs line 1237), nor
        // does a playlist's song: it is of no play known, and a book's file is then played, as with no numbers.
        function startOf(item, ticks, seen, mark) {
            var id = bareId(item && item.Id), album = bareId(item && item.AlbumId), own = /^dogear-/.test(mark);
            var open = own ? [] : starts.filter(function (s) { return underWay(s) && !s.came && !s.start; });
            var first = function (fits) { return open.filter(fits)[0]; };
            var m = own ? marked[mark] : first(function (s) { return s.first === item; })
                || first(function (s) { return s.id === id && s.ticks === ticks; })
                || first(function (s) { return s.id === id; })
                || first(function (s) { return !!album && s.id === album; });
            if (m && seen) {
                m.came = true;
                delete marked[mark];
            }
            return m || {};
        }

        // The stream lost: the play that asked for its item (m) never settles, and is no longer under way (see "changes
        // of item"), nor is its file if its move is the latest.
        function lost(stream, m) {
            (m.settle || noop)();
            gaveWay = stream;
        }

        // Another local player's start is reported: its play is the one playing. A file's start still on its way here
        // (its play() not settled yet: failStart is set until it starts, fails or is emptied) ends its load.
        // jellyfin-web has reported the start of a file whose play() failed too (`playbackmanager.js` 12.4 lines
        // 2775-2778, its retry a change of stream), and of one whose stream changes.
        function giveWay(pm, player) {
            letGoPlay = false;
            if (pm._currentPlayer !== player || !elsewhere(pm)) {
                return;
            }
            reachedNo = Math.max(reachedNo, startOf(pm.currentItem(player), null, true).n || 0);
            if (!opts || !failStart || streamChange(opts)) {
                return;
            }
            endLoad('another player started as the file loaded');
        }

        // The file loading here lost: its play(), settling, tells DogEar.
        function endLoad(why) {
            log(why + ': not played', { item: opts.item && opts.item.Id });
            lost(opts, playHere);
            opts = null;
            heldOver = false;
            el.pause();
            clearElement();
        }

        // A start of another item replacing a file's start still on its way (from idle, a wrong tap put right): that
        // file's play(), aborted by the new source, is left unanswered as one that lost. Answered, jellyfin-web
        // would report the first book's start and progress (lines 2770-2773) at the second book's place, and the server
        // would save it there (dogear-bug-second-start-reports-first). With a player current, jellyfin-web has stopped
        // that start first (onPlaybackChanging). Another start of the same item (a double tap) leaves it be:
        // jellyfin-web holds the first one's stream as it builds a change of stream (`playbackmanager.js:1725`, 12.4).
        function replaced(streamInfo) {
            var was = opts && opts.item, item = streamInfo.item;
            if (failStart && !streamChange(opts) && was && item && was.Id !== item.Id) {
                log('replaced by another start as the file loaded: not played', { item: was.Id });
                lost(opts, playHere);
            }
        }

        // An e-book or photos opened: handed to their own player with nothing stopped (playOther, `playbackmanager.js`
        // 12.4 lines 2343 and 2290-2298, which sets the items on the play's options once it has them): no play a
        // book's would lose to. Limit: until its items are there, one named by its id counts as any play.
        function shown(o) {
            var i = o && o.items && (o.items[o.startIndex || 0] || o.items[0]);
            return !!i && (i.MediaType === 'Photo' || i.MediaType === 'Book');
        }

        // The number of the newest play under way or playing in a player.
        function newest() {
            var n = reachedNo;
            starts.filter(underWay).forEach(function (s) { n = shown(s.options) ? n : Math.max(n, s.n); });
            return n;
        }

        // Before a play (m): this player, left current with nothing loaded, is let go, or the play would throw on it
        // (see "a leftover player after a video"). In a change of item, only for a pick, and when the player was
        // stopped for a play (the older, whose file won't be played): the queue's own next file would play beside
        // what was picked.
        function letGoBefore(pm, m) {
            if (!changeUnderWay() || (m.n && stopNo)) {
                letGoFor(pm, 'before play');
            }
        }

        // This player is let go for a play: see letGoPlay.
        function letGoFor(pm, why) {
            if (letGo(pm, why)) {
                letGoPlay = true;
            }
        }

        // playbackManager's 'playbackstop' naming a next item, for a play's (n: its number; none for the queue's own
        // move or after a Stop, 0 for a theme song). A numbered play takes over what played, which no longer does: its
        // file is played if no newer play is under way, or nothing would play. This player (own), stopped for a play
        // that isn't the newest, is let go, or the newer one would throw on it (see "a leftover player after a video").
        function stoppedForPlay(pm, own, n) {
            if (n) {
                reachedNo = 0;
            }
            if (own) {
                stopNo = n;
                if (n < newest()) {
                    letGoFor(pm, 'stopped for an older start');
                }
            }
        }

        // A file's play() comes: whether it isn't played. One that is, is the play here from now on.
        function loses(streamInfo, m) {
            var item = { item: streamInfo.item && streamInfo.item.Id };
            if (streamChange(streamInfo)) {
                return false;
            }
            if (m.n < newest()) {
                // Not the start DogEar watches: untold. See leftEmpty.
                log('a newer start since: not played', item);
                lost(streamInfo, m);
                cameUnplayed(streamInfo.item);
                leftEmpty(streamInfo);
                return true;
            }
            if (!elsewhere(deps.playbackManager)) {
                replaced(streamInfo);
                playHere = m;
                reachedNo = Math.max(reachedNo, m.n || 0);
                return false;
            }
            log('another player plays as the file comes: not played', item);
            lost(streamInfo, m);
            cameUnplayed(streamInfo.item);
            tellStart(streamInfo, 'interrupted', ++startsAsked); // untold, DogEar would send its own start again
            return true;
        }

        // A start's file is ready, or failed: the answer its play() gives jellyfin-web if it loses to a pick made as it
        // loaded, still under way and going to another player, or null. With no player current that pick stopped nothing,
        // so it would play beside this file. With this player current its stop ends the file; and a play that comes here
        // (a start of DogEar's, a book) replaces the file as it comes, which plays until then. A pick named by an id is
        // seen to be a book's as its start asks for this player's profile (here). Limits: until then it counts
        // too, as does a folder's or a playlist's book all its way (startOf's limit), and an e-book or photos until
        // jellyfin-web has them (shown); and a pick that comes to nothing leaves nothing playing (as in loses).
        function losesLate(streamInfo, start) {
            var late = opts === streamInfo && !streamChange(streamInfo) && watchedPm._currentPlayer !== self && starts.some(function (s) {
                return underWay(s) && s.n > playHere.n && !s.here && !shown(s.options);
            });
            if (!late) {
                return null;
            }
            endLoad('a newer start since');
            leftEmpty(streamInfo);
            tellStart(streamInfo, 'passed over', start);
            return unanswered(streamInfo);
        }

        // ---- a start given up on

        // jellyfin-web waits for the server's PlaybackInfo with no limit, and nothing cancels a play: a book DogEar said didn't
        // start would play minutes later. DogEar marks each play with its start's number, in the one option handed to the
        // player as given: aspectRatio (`playbackmanager.js` 12.4 lines 663 and 2761; only its video player reads it). Once a
        // start's play() has come, earlier ones' are left unanswered; once it plays, or DogEar has said it didn't start
        // (hub.giveUp), its own others too. Not one whose stop has ended what played: nothing would play.
        var marked = {}; // by mark, the moves (start, givenUp) of DogEar's plays yet to come
        var startNumber; // the start of the file here, kept through its changes of stream (a retry's has no mark); or none

        function lateStart(streamInfo, m) {
            if (m.givenUp) {
                log('a start given up on came: not played', { item: streamInfo.item && streamInfo.item.Id });
                m.settle();
            } else {
                hub.giveUp(m.start - 1);
                streamInfo.dogearStart = m.start;
            }
            return !!m.givenUp;
        }

        hub.giveUp = function (start) {
            Object.keys(marked).forEach(function (mark) { if (marked[mark].start <= start) { marked[mark].givenUp = true; } });
        };

        // What a report of playbackManager's does first (see watchPlaybackManager).
        var firstOn = {
            playbackcancelled: function (pm) {
                if (!move || move.asked || !move.settle) {
                    startsOver();
                }
                (move || {}).asked = true; // a play that asked for no file here: another player's, its own cancel
                cancelledAfterLetGo(pm);
            },
            playbackstart: giveWay // no file asked for before is over with it: nothing cancels those, and they come yet
        };

        // ---- a stop between two items

        // Nothing cancels a change of item on its way. playbackManager's play, nextTrack, previousTrack and
        // setCurrentPlaylistItem (a move) each run playInternal: checks, then playAfterBitrateDetect (`playbackmanager.js`
        // 12.4 line 2635), which stops the item playing (its stop naming the new item, 2646), waits for the server's
        // PlaybackInfo and only then calls the new item's player (2770). At a file's end with another queued, it names the
        // next item in its stop, keeps this player current and goes on a moment later (nextTrack, 3599). A Stop once the
        // old item is stopped (even one that went to the player before it, a song's) calls this player's stop (4066),
        // which has nothing to stop: no 'stopped' goes out, and the new item plays all the same.
        // So a Stop (playbackManager.stop of the current player, whichever that is) ends the change of item
        // (hub.changing), the move under way and every file's way here (filesAsked): their play() isn't played, nor
        // answered: jellyfin-web reports a start for every one that settles, and transcodes after a rejection (2770-2783).
        // A Stop that reaches this player holding nothing sends 'stopped' again, and jellyfin-web, with nothing to play
        // next, stops as for any Stop: the queue reset, 'playbackstop' with nothing next, this player dropped. Only this
        // player's plays are refused: a move to another player goes on as Jellyfin has it.
        var stopAsked = false; // within playbackManager.stop: a Stop that ended a change of item or a move
        var afterOther = false; // a player was left behind (leftBehind) as the file's play() came
        var lastStop = 0; // when the latest Stop was asked (Date.now's ms)
        // The next item named by the stop noted last (changeAt), also where it names the queue's entry, { item, index }
        // (the second stop of a file that ended for another player's item: 12.4 lines 3600-3606).
        var named = null;
        var stopEnded = []; // the changes Stops ended ({ item, at, old }): a play of such an item on its way isn't played
        var move = null; // the latest move under way ({ at, stopped, asked: its file was, see filesAsked })

        // A move begins (a play, or see watchMoves): a Stop before it holds back only the files asked for or named by then.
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

        // The files asked for here, by their item's id: { coming, stopped, by, asks }, the starts that asked since
        // the file was last not coming. A start asks for this player's profile
        // (12.4 line 2683) as the item before is stopped: its file is coming until its play() arrives, however slow the
        // server, or its start ends without: for a play as it settles (by: its move), for another start (Next, the page's
        // first) at a 'playbackcancelled'. A Stop, before or since, has the file not played, however often it was asked
        // for, until a start asks again. Limits: before the profile is asked, a Stop or a Pause is lost for the page's
        // first start, or over 15 s on; over 15 s on, a Pause is lost for a book asked for twice once the first play() has
        // come, and for Next's file once another start fails; and a start that dies untold (two books picked within a
        // song's fade, the page's first failing as a song starts) counts until a Stop: a Pause with nothing playing is
        // then kept for the next book, which comes paused.
        var filesAsked = {};

        // The note of an item's file; for an item not asked for, one that isn't kept.
        function fileOf(item) {
            return filesAsked[bareId(item && item.Id)] || {};
        }

        function noteComing(item) {
            var m = moveUnderWay(), stopped = endedFor(item) || (m && m.stopped), was = fileOf(item);
            pauseNext = kept(); // a Pause taken in the move is the coming file's
            filesAsked[bareId(item.Id)] = { coming: true, stopped: stopped, by: m, asks: (was.coming ? was.asks : 0) + 1 };
            (m || {}).asked = true;
            starts.forEach(function (s) { s.here = s.here || s.id === bareId(item.Id); }); // picked by its id, once or twice
        }

        // One of the starts that asked for a file has come, and its play() isn't played (it lost): the file is
        // still coming if another start asked for it since. Which start a play() is of needn't be known for that.
        function cameUnplayed(item) {
            var f = fileOf(item);
            f.asks -= 1;
            f.coming = f.coming && f.asks > 0;
        }

        function eachFile(fn) {
            Object.keys(filesAsked).forEach(function (id) { fn(filesAsked[id]); });
        }

        // The starts of a play (m: its move) are over, or those whose end nothing tells.
        function startsOver(m) {
            eachFile(function (f) { f.coming = f.coming && (m ? f.by !== m : !!f.by && !!f.by.settle); });
        }

        // Whether a file is on its way here to be played: not one a Stop ended, nor one given up on.
        function coming() {
            var any = false;
            eachFile(function (f) { any = any || (f.coming && !f.stopped && !(f.by || {}).givenUp); });
            return any;
        }

        // A Stop: whether it ended a change of item, a move under way, or a file's way here.
        function endChange() {
            var m = moveUnderWay(), loading = failStart && !streamChange(opts), first = coming();
            var asked = (m && m.asked) || (fileOf(named).coming && !fileOf(named).stopped) || (loading && fileOf(named) === fileOf(opts.item));
            eachFile(function (f) { f.stopped = true; });
            lastStop = Date.now();
            tellDogEar('stopAsked');
            picked(null);
            pauseNext = false;
            if (!changeUnderWay() && !m && !first && !loading) {
                return false;
            }
            stoppedStream = ((m || loading) && opts) || stoppedStream; // its play() isn't a start (emptied)
            (m || {}).stopped = true;
            if (changeAt && !asked) { // a start may ask yet for the file it goes to
                stopEnded.push({ item: named, at: lastStop });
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

        // A play a Stop overtook on its way (a change of the stream playing is "a stop during a stream change"'s), or one
        // whose load ended for another start (gaveWay). Its play() is left unanswered whether the emptied element rejects
        // it or resolves it (Chromium, for one that had just become ready: dogear-bug-stop-overtaken-play-resolved).
        function overtaken(streamInfo) {
            return gaveWay === streamInfo || (!streamChange(streamInfo) && !!fileOf(streamInfo.item).stopped);
        }

        // Whether a play() that settled was overtaken and its element emptied: one whose stream is still this player's
        // wasn't emptied (the Stop went to a player leftBehind doesn't take) and is a start.
        function emptied(streamInfo) {
            return opts !== streamInfo && (stoppedStream === streamInfo || overtaken(streamInfo)); // giveWay empties opts too
        }

        // Whether a change a Stop ended (in stopEnded, forgotten after PLAY_SETTLES, or here) named the item a start asks
        // for: the item itself, or one with its Id until a play is asked after that Stop (old: it may be the same book).
        function endedFor(item) {
            var now = Date.now(), at = -1;
            stopEnded = stopEnded.filter(function (s) { return now - s.at < PLAY_SETTLES; });
            stopEnded.forEach(function (s, i) {
                at = s.item === item || (item && !s.old && s.item.Id === item.Id) ? i : at;
            });
            return at >= 0 && stopEnded.splice(at, 1);
        }

        function unanswered(streamInfo) {
            var way = gaveWay === streamInfo; // see "the newest start wins": no Stop, nothing left behind
            if (way) {
                gaveWay = null;
            } else {
                log('play after a stop between two items: not played', { item: streamInfo.item && streamInfo.item.Id });
            }
            var f = fileOf(streamInfo.item);
            // After a Stop, the file's note stays only when it is a play's (a play's ends as it settles). For a
            // stream that lost, see cameUnplayed: one that had loaded here ended its own note as it came.
            f.coming = f.coming && (way || !!f.by);
            self.streamInfo = opts;
            if (streamInfo.fullscreen && deps.loading && typeof deps.loading.hide === 'function') {
                deps.loading.hide();
            }
            if (!way) {
                leftEmpty(streamInfo);
            }
            return new Promise(noop);
        }

        // A file's play() isn't played, a Stop having overtaken it or a newer play being under way: the change of item
        // that named it is over with it (a stop of Jellyfin's after the Stop), and no start will be reported to replace
        // a player left current with nothing loaded for it. That player is let go, unless a newer change of item is
        // past its stop (changeAt), whose start replaces it (even for a failed play(), 12.4 lines 2775-2778) or whose
        // cancelPlayback removes it (2419-2425). A newer play not yet at its onPlaybackChanging doesn't hold it back:
        // it would throw there on the empty player (3617), as would every later play. Limits: a newer change to the
        // same book isn't told from the refused play's own; a change past its stop that goes on after a Stop (4066)
        // makes the player dropped current again; one to a reader's item or a URL may fail unreported (2659-2672).
        function leftEmpty(streamInfo) {
            if (changeAt && streamInfo.item && streamInfo.item.Id === named.Id) {
                changeAt = 0;
            }
            hub.letGo();
        }

        // playbackManager.stop is shared (another plugin may hook it too): it goes on to the stop it found, once the
        // Stop is noted, and lets this player's stop() know whether it ended a change. A stop of a player that isn't
        // current (one left for a remote device, a play that failed) isn't a Stop of what plays.
        // But these go to this player, as jellyfin-web's stop would find nobody or nothing to stop (line 4066):
        //  - while this player is let go at its stop for an item another player plays, or for a newer play (see "a
        //    leftover player after a video"): a Stop naming this player or none, or nothing would reset the queue or
        //    hide the bar;
        //  - while this player's stream starts from idle (no player is current until its start is reported, line 3366): a
        //    Stop naming none. A theme's on a page change (themeMediaPlayer.js stopIfPlaying) counts too, here and below:
        //    a Stop lost would play the book after the listener stopped it;
        //  - while this player's file loads after a song or a video: a Stop naming none, or the player left current
        //    (leftBehind), which is let go; before the file's play() arrives, at the Stop itself, so a play picked
        //    before that doesn't throw there (3617). Not while a change of item past its stop names another player's
        //    item (`bound`): that play goes on after the Stop.
        // A Stop naming this player while its file is on its way and no player is current is the Stop naming none
        // (`none`): the bar and the media session name the player they follow (nowPlayingBar.js 12.4 line 167,
        // mediaSessionSubscriber.ts line 81), still this one. With another player current it isn't the user's Stop.
        function watchStop(pm) {
            var stop = pm.stop;
            if (typeof stop !== 'function') {
                return;
            }
            pm.stop = function (player) {
                var first = coming(), cur = pm._currentPlayer, letGoStop = (!player || player === self) && letGoUntold(pm);
                var none = !player || (player === self && !cur && pauseIsMine(pm)); // its file on its way, as for a Pause
                var bound = changePastStop() && !self.canPlayItem(named); // a play past its stop, another player's
                var ends = none || player === cur || letGoStop;
                stopAsked = ends && endChange();
                letGoPlay = letGoPlay && !(letGoStop && stopAsked);
                var toSelf = letGoStop || (ends && (!cur || afterOther && leftBehind(pm)) && !!opts && !errorsLive && overtaken(opts));
                try {
                    return stop.apply(this, toSelf ? [self] : none ? [] : arguments);
                } finally {
                    stopAsked = false;
                    if (!bound && (toSelf || (ends && first && !opts))) { // its play() refused when it comes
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

        // A seek in a transcode, or the retry after an error, has jellyfin-web change the stream (changeStream): it asks
        // the server for the new one, sets isChangingStream on this player, waits for the old transcode to stop, plays the
        // new stream and clears the flag when that play settles (12.4 lines 1712, 1788 and 1809-1815). A Stop meanwhile
        // goes unheard (onPlaybackStopped, 3537), so a stop here clears the flag first. And the new stream plays all the
        // same after a Stop, or a newer start or seek. So each change is noted as asked (getDeviceProfile with options,
        // 1725-1728, its only such call), at the player's place. A start supersedes the notes, a landing those asked
        // before its seek, except a retry's at the element's own seek. A change plays if it answers a live note (its item,
        // within 1 s), or if a live note has its item and no superseded one is at its place: a seek the wrapper missed
        // (SyncPlay swaps playbackManager.seek, NoActivePlayer.js 33-40, 91) is noted where it began.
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
        // has resetSubtitleOffset set to false (playbackmanager.js:1766 at 12.4).
        function streamChange(streamInfo) {
            return streamInfo.resetSubtitleOffset === false;
        }

        // ---- a pause between two files

        // Jellyfin's Pause while the book changes files would pause the empty element (`playbackmanager.js` playPause,
        // 12.4 lines 4088-4112): the next file starts paused instead, and its stream changes until it plays; so does one
        // after Next before the old file stops (a move under way: playInternal, 2385-2410) or while the file is on its
        // way here (filesAsked). A play takes it back; the change's end, a Stop, a new play or the next move forgets it.
        // After a file stopped paused for a move, the next plays all the same, as after Jellyfin's own players' Next,
        // unless the move is DogEar's own start in another file of the book: DogEar keeps that Pause (audiobooks.js
        // startMove), and hears of a Play only through this player's 'unpause' (its watchPauseBetween). So this player
        // stays paused between the files (heldOver) until a Stop: the bar's button is a Play, which ends that and is told.
        var pauseNext = false, startPaused = false; // the kept Pause: true between two files, or the move it's taken in;
        // startPaused: the stream playing came paused, or the listener paused it, and its changes come paused
        var heldOver = false; // the file last stopped was paused: this player is, between two files (pausedBetween)

        // A pause (paused) or play between two files, kept and told; else false.
        function betweenFiles(paused) {
            if (opts || !(paused ? changeUnderWay() || coming() : pausedBetween())) {
                return false;
            }
            pauseNext = paused;
            heldOver = false;
            fire(paused ? 'pause' : 'unpause');
            return true;
        }

        // Whether this player, holding nothing, is paused: a Pause kept, or the file last stopped paused (heldOver).
        function pausedBetween() {
            var m = moveUnderWay();
            heldOver = heldOver && !!(m ? !m.stopped : coming());
            return kept() || heldOver;
        }

        // Whether a Pause is kept: one taken in a move while it is under way, one between two files while any change is.
        function kept() {
            var m = moveUnderWay();
            return !!(pauseNext = pauseNext === true ? !!(changeUnderWay() || m || coming()) : pauseNext === m && m);
        }

        // Whether a stream starts paused (play): a file's start takes the kept Pause; a stream change keeps the
        // start's, or takes a kept one (Pause after Next).
        function startsPaused(change) {
            startPaused = change ? startPaused || kept() : kept();
            leftAt = startPaused ? (change && leftAt) || hub.clock() : 0;
            pauseNext = change && pauseNext;
            return startPaused;
        }

        // ---- a pause as a file comes

        // Jellyfin's Pause and Play go to the player named or the current one (12.4 lines 4088-4118). While this player's
        // file is on its way, none is current, or Jellyfin's own with nothing loaded (leftBehind), and the Pause is lost.
        // It is passed on naming this player then: kept as between two files before play() arrives, the element paused
        // while the file loads. So, once play() has come, are a skip (3974-3995) and a seek (watchSeeks). Not a speed, a
        // limit: applySavedSound puts the book's back. [name, the player's argument, whether it waits for the file's play()]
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
            var cur = pm._currentPlayer;
            return (opts || !afterPlay) && (!player || player === cur) && (!cur || (!opts || afterOther) && leftBehind(pm))
                && (opts ? !errorsLive : !!coming());
        }

        // ---- a failing 'playbackstop' listener (Now Playing on phones)

        // Phone layout: when playback stops while Now Playing is open, its 'playbackstop' listener on the player throws
        // (`remotecontrol.js` onPlaybackStopped calls updatePlayerState with no item: 12.4 lines 566 and 289-290), and out
        // of Events.trigger's plain loop (`utils/events.ts` 12.4, line 41) into playbackManager's stop handling: its own
        // 'playbackstop' never goes out, this player stays current, the now-playing bar comes back with the old book and a
        // dead play button, and Now Playing's step back (line 567) is skipped. Here this player's 'playbackstop' events are
        // passed on with each listener guarded (a failure is still thrown, on its own, for the console), and when one
        // failed and none went back, with nothing to play next, the step back is taken: a job of onTrigger.
        function guardStopEvents() {
            onTrigger(events, 'playbackstop', function (obj, args, pass) {
                var info = args && args[0], listeners = obj && obj._callbacks;
                if (!(obj === self || (info && info.player === self)) || !Array.isArray(listeners && listeners.playbackstop)) {
                    return pass();
                }
                return runStopListeners(listeners, info, pass);
            });
        }

        function runStopListeners(listeners, info, pass) {
            var router = deps.appRouter, back = router && typeof router.back === 'function' ? router.back : null;
            var own = router && Object.prototype.hasOwnProperty.call(router, 'back'), wentBack = false, failed = null;
            var list = listeners.playbackstop, guard = function (fn, obj, eventArgs) {
                try {
                    fn.apply(obj, eventArgs);
                } catch (e) {
                    failed = e;
                    setTimeout(function () { throw e; }, 0);
                }
            };
            if (back) {
                router.back = function () {
                    wentBack = true;
                    return back.apply(this, arguments);
                };
            }
            listeners.playbackstop = list.map(function (fn) {
                return function () {
                    listeners.playbackstop = list; // jellyfin-web goes through a copy: one may put others on or take them off
                    guard(fn, this, arguments);
                };
            });
            guard(pass); // another plugin's wrapper beneath can fail too
            listeners.playbackstop = list;
            if (back && own) {
                router.back = back;
            } else if (back) {
                delete router.back;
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

        // LG's remote sends Pause as keyCode 19 with an empty code, which jellyfin-web 12 no longer names: it does nothing.
        // jellyfin-web marks every key it acts on, so a press it left unmarked pauses this player: as a book plays, as its
        // next stream is awaited, between two files, or while its file is on its way ("a pause as a file comes").
        function onPauseKey(e) {
            if (e.keyCode !== 19 || e.code === 'Pause' || e.ctrlKey || e.altKey || e.metaKey || e.shiftKey || e.defaultPrevented) {
                return;
            }
            setTimeout(function () { // after every listener had the press (jellyfin-web's is on window, bubbling)
                var plays = opts ? elementPlays() || hub.brokeOff()
                    : changeUnderWay() && watchedPm._currentPlayer === self;
                if (!e.defaultPrevented && (plays || (watchedPm && pauseIsMine(watchedPm)))) {
                    log('pause key');
                    self.pause();
                }
            }, 0);
        }

        // ---- KDE Plasma's media controls (the Plasma Browser Integration, jellyfin-web #5208, #5087)

        // The extension takes a 'pagehide' reaching window for the page going away: it tells Plasma the player is gone,
        // and forgets the page's media session actions until their set changes. jellyfin-web sets them once, at
        // start-up, and sends a bubbling 'pagehide' from the old view at every change of page: Plasma's Next and
        // Previous (a book's chapters) are then greyed out, and one while a book plays drops Plasma's player. Where the
        // extension's shim is on the page (its own setActionHandler and playbackState accessor): while this player has a
        // book, a change of page's 'pagehide' stops at the document (jellyfin-web never listens for it on window); and
        // when a book plays after one reached window, the shim is made to send its actions and metadata again.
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
            if (!document.hidden && elementPlays()) {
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
        hub.seeking = function () { return !!seekOnItsWay(); };

        // The file's real length in ticks, where the element knows it (direct play), else 0.
        hub.fileLength = function () {
            return direct() ? Math.floor(elementSeconds() * TICKS) : 0;
        };

        // Whether the stream playing ran out (at the file's end too, while that waits: see ended), failed or was taken away
        // (cutSilent), not paused by the listener: the element says paused all the same.
        hub.brokeOff = function () { return !!opts && !startPaused && !!(el.ended || el.error || silenced); };
        // DogEar's asking for a stream that broke off (audiobooks.js, "a stream that broke off"): whether it is on (lost,
        // told to jellyfin-web as a Play or a Pause when that changes what it was told last), and each ask (askAgain).
        // What it was told last is what paused() answers, except for a pause the asking hid (hidPause) that stands
        // though the stream is no longer broken off: a new one refused until a tap fires nothing.
        hub.lost = function (on) {
            var was = self.paused() && !hidPause;
            asksOn = on;
            var now = self.paused();
            if (opts && now !== was) {
                fire(now ? 'pause' : 'unpause');
            }
            hidPause = asking() && el.paused;
        };
        hub.askAgain = function () {
            return hub.brokeOff() && awaitOrRetryStream(true);
        };
        hub.leftAt = function () { return opts && el.paused ? leftAt : 0; };
        hub.playOn = playOn;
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

        // DogEar takes its start as lost: the player it left with nothing loaded goes, as for a play refused.
        hub.letGo = function () {
            if (!changePastStop()) {
                letGoOther(watchedPm);
            }
        };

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

        // DogEar's own start is about to ask playbackManager for its play: watched by now at the latest.
        hub.watch = watchPlaybackManager;
        watchPlaybackManager();

        // When the play or move in Jellyfin's queue (Next, Previous, a queue entry picked) asked of playbackManager that
        // is under way was asked (Date.now's ms), a Stop since or not, 0 when none is: the player is on its way to another
        // item, until that one started, went elsewhere or failed. A chapter move of DogEar's counts too, until it settles.
        hub.moving = function () {
            var m = moveUnderWay();
            return m ? m.at : 0;
        };

        // jellyfin-web registers the player next, with its pluginManager, which DogEar gets.
        watchRegistrations(events, function (pluginManager) { tellDogEar('plugins', pluginManager); });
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
    // can't read the file it keeps the list built into its own script for the page's life (webSettings.getConfig; seen in
    // the Android app: books then played in Jellyfin's own audio player). So the player adds itself when left out.
    // pluginManager is the object jellyfin-web triggers 'registered' events on, and window.Events is set as its script
    // runs, before it loads its plugins (index.jsx 12.4 init). It asks for every name on its list at once, a plugin on
    // window (this one) a turn later (pluginManager.loadPlugin), before any is registered: a player not asked for once a
    // plugin is registered isn't on the list. It is then loaded the way jellyfin-web loads its own, by name, with the
    // same parts. hub.added says why, for DogEar's diagnostics.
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
                watchRegistrations(ev, addTo);
            }
        };
        document.addEventListener('load', look, true);
        setTimeout(stop, LOOK_FOR_MS);
        look();
    }

    // Until the player is asked for, or the first plugin is registered: a job of the script's one wrapper of
    // Events.trigger (onTrigger), switched off then, the wrapper left for the player's guard on 'playbackstop' events.
    function watchRegistrations(ev, then) {
        onTrigger(ev, 'registered', function (obj, args, pass) {
            if (obj && typeof obj.loadPlugin === 'function') {
                offTrigger('registered');
                setTimeout(then, 0, obj);
            }
            return pass();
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

    // The device's profile (appHost's) for the files this player plays, with these changes:
    // - Without HLS for audio: a progressive stream plays in a plain element, and a seek in a transcode asks for a new
    //   stream from there (seekable() is false for them).
    // - MP4 audio (m4b, m4a) in every codec the element plays there: jellyfin-web's own profile plays them only in AAC,
    //   so an Opus m4b (what Combine or convert makes) or an MP3 or FLAC one would go to the server, which converts it.
    // - Matroska audio (mka) where the element plays it, as Chromium does: jellyfin-web's own profile names none.
    //   Neither where jellyfin-web overrules the element's yes: Matroska in Firefox, which loads the whole file first, and
    //   Opus, in MP4 too, on an Xbox and older LG TVs (browserDeviceProfile.js v12.4 lines 177-184, 207-221).
    // - Where the profile lets every audio file play as it is (the desktop app's, made for its mpv player, which plays
    //   anything), what this element can play instead: Qt's official Windows and macOS builds have no AAC, for one.
    function deviceProfile(base) {
        var p = base ? Object.assign({}, base) : { MaxStreamingBitrate: 120000000, MaxStaticBitrate: 100000000, MusicStreamingTranscodingBitrate: 384000, DirectPlayProfiles: [], TranscodingProfiles: [], ContainerProfiles: [], CodecProfiles: [], SubtitleProfiles: [] };
        p.DirectPlayProfiles = p.DirectPlayProfiles || [];
        p.TranscodingProfiles = p.TranscodingProfiles || [];
        var some = function (type, test) { return p.DirectPlayProfiles.some(function (d) { return d.Type === type && test(d); }); };
        var anything = !base || some('Audio', function (d) { return !d.Container; });
        var mkv = some('Video', function (d) { return d.Container === 'mkv'; });
        var own = elementProfiles(anything || some('Audio', function (d) { return d.Container === 'opus'; }));
        if (anything) {
            p.DirectPlayProfiles = p.DirectPlayProfiles.filter(function (d) { return d.Type !== 'Audio'; }).concat(own.direct);
            p.TranscodingProfiles = p.TranscodingProfiles.filter(function (t) { return t.Type !== 'Audio'; }).concat(own.transcode);
            return p;
        }
        p.DirectPlayProfiles = p.DirectPlayProfiles.concat(own.direct.filter(function (d) { return d.Container === MP4 || (d.Container === MKA && mkv); }));
        p.TranscodingProfiles = p.TranscodingProfiles.filter(function (t) {
            return !(t.Type === 'Audio' && t.Protocol === 'hls');
        });
        if (!p.TranscodingProfiles.some(function (t) { return t.Type === 'Audio'; })) {
            p.TranscodingProfiles = p.TranscodingProfiles.concat(own.transcode);
        }
        return p;
    }

    var MP4 = 'mp4,m4a,m4b,mov', MKA = 'mka', CODEC_STRINGS = { aac: 'mp4a.40.2', mp3: 'mp4a.6B' };

    // What an audio element here can play, asked of the element itself. opus: whether jellyfin-web's profile names Opus. Where
    // it doesn't though the element says yes to jellyfin-web's own question (line 186), it overruled that answer.
    function elementProfiles(opus) {
        var a = document.createElement('audio');
        var can = function (type) {
            try {
                return !!(a.canPlayType && a.canPlayType(type).replace(/no/, ''));
            } catch (e) {
                return false;
            }
        };
        opus = opus || !can('audio/ogg; codecs="opus"');
        // A container's entry, with the codecs the element plays in it; none when it plays none of them.
        var holding = function (container, type, codecs) {
            var played = codecs.filter(function (c) { return (opus || c !== 'opus') && can(type + '; codecs="' + (CODEC_STRINGS[c] || c) + '"'); });
            return played.length ? [{ Container: container, AudioCodec: played.join(','), Type: 'Audio' }] : [];
        };
        var whole = function (container, type, codec) { return can(type) ? [{ Container: container, AudioCodec: codec, Type: 'Audio' }] : []; };
        var direct = [].concat(holding(MP4, 'audio/mp4', ['aac', 'mp3', 'flac', 'opus', 'alac']),
            holding(MKA, 'audio/x-matroska', ['aac', 'mp3', 'flac', 'opus', 'vorbis']),
            whole('mp3', 'audio/mpeg', 'mp3'), whole('aac', 'audio/aac', 'aac'), whole('flac', 'audio/flac'),
            holding('ogg,oga', 'audio/ogg', ['opus', 'vorbis']), holding('webm', 'audio/webm', ['opus']), whole('wav', 'audio/wav'));
        var format = can('audio/aac') ? 'aac' : 'mp3';
        var transcode = ['Streaming', 'Static'].map(function (context) {
            return { Container: format, Type: 'Audio', AudioCodec: format, Context: context, Protocol: 'http', MaxAudioChannels: '2' };
        });
        return { direct: direct, transcode: transcode };
    }
})();
