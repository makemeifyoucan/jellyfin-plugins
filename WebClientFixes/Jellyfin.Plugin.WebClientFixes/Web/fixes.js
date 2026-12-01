/*
 * Web Client Fixes (device side). Works around bugs in jellyfin-web, which the Android app also runs, until Jellyfin
 * fixes them. The plugin's settings switch each fix on or off; the ones switched on ride in this script's URL
 * (?f=stale-player,nowplaying-stop,wake-audio,native-subtitles). The script runs before jellyfin-web, so its hooks are
 * in place first.
 *
 * When a fix steps in it says so in the console and, at most once a minute per fix, in the server log.
 * window.__webClientFixes = { version, fixes, applied, log, wakeAudio(reason), contextStates() } for other plugins
 * (DogEar uses wakeAudio) and for checking on a device.
 */
(function () {
    'use strict';
    if (window.__webClientFixes) {
        return;
    }

    var tag = document.currentScript || document.querySelector('script[src*="WebClientFixes/fixes.js"]');
    var src = (tag && tag.src) || '';
    var param = function (name) {
        var m = new RegExp('[?&]' + name + '=([^&]*)').exec(src);
        return m ? decodeURIComponent(m[1]) : '';
    };
    var on = {};
    param('f').split(',').forEach(function (f) {
        if (f) {
            on[f] = true;
        }
    });
    var W = window.__webClientFixes = { version: param('v') || null, fixes: on, applied: {}, log: [] };

    // ------------------------------------------------------------------ telling the server
    var lastReport = {};

    function applied(fix, detail) {
        W.applied[fix] = (W.applied[fix] || 0) + 1;
        W.log.push({ at: new Date().toISOString(), fix: fix, detail: detail || '' });
        if (W.log.length > 50) {
            W.log.shift();
        }
        try {
            console.info('[Web Client Fixes] ' + fix + (detail ? ': ' + detail : ''));
        } catch (e) { /* no console */ }
        var now = Date.now();
        if (lastReport[fix] && now - lastReport[fix] < 60000) {
            return;
        }
        lastReport[fix] = now;
        report(fix, detail, 0);
    }

    function report(fix, detail, attempt) {
        var c = window.ApiClient;
        if (!c || typeof c.ajax !== 'function' || !c.accessToken || !c.accessToken()) {
            if (attempt < 30) {
                setTimeout(function () { report(fix, detail, attempt + 1); }, 2000);
            }
            return;
        }
        try {
            var p = c.ajax({ type: 'POST', url: c.getUrl('WebClientFixes/Applied'), data: JSON.stringify({ Fix: fix, Detail: detail || null }), contentType: 'application/json' });
            if (p && p.catch) {
                p.catch(function () { /* the fix worked either way */ });
            }
        } catch (e) { /* the fix worked either way */ }
    }

    // ------------------------------------------------------------------ stale-player: jellyfin-web #8900
    //
    // Android app: starting a video while audio plays makes playbackManager stop the audio player with its "stopped"
    // event unbound, so the audio player stays _currentPlayer with nothing loaded (the video runs in the app's own
    // player, which never becomes current). The next play throws in onPlaybackChanging
    // (currentItem(activePlayer).ServerId on null), playInternal's catch-all swallows it, and nothing resets the
    // state: no audio or video plays until the app restarts. A local player that is current with nothing loaded is
    // that leftover; it is cleared before every play, and after 3 s of idling.
    var hookedPm = null, staleSince = 0;

    function isStale(pm) {
        try {
            var cur = pm && pm._currentPlayer;
            return !!(cur && cur.isLocalPlayer && !pm.currentItem(cur));
        } catch (e) {
            return false;
        }
    }

    function repair(pm, why) {
        if (!isStale(pm)) {
            return false;
        }
        var cur = pm._currentPlayer;
        pm._currentPlayer = null;
        applied('stale-player', why + ' (' + (cur.name || cur.id || 'player') + ')');
        return true;
    }

    // The Android app hands out jellyfin-web's playbackManager as NavigationHelper.playbackManager. Browsers don't,
    // and don't have this bug (their video player becomes current and is removed normally).
    function hookPlaybackManager() {
        var pm = window.NavigationHelper && window.NavigationHelper.playbackManager;
        if (pm && pm !== hookedPm && typeof pm.play === 'function') {
            hookedPm = pm;
            var play = pm.play;
            pm.play = function () {
                repair(pm, 'before play');
                return play.apply(this, arguments);
            };
        }
        return hookedPm;
    }

    function mediaLoaded() {
        var els = document.querySelectorAll('audio, video');
        for (var i = 0; i < els.length; i++) {
            if (els[i].currentSrc || els[i].getAttribute('src')) {
                return true;
            }
        }
        return false;
    }

    function checkStalePlayer() {
        var pm = hookPlaybackManager();
        if (!pm || mediaLoaded() || !isStale(pm)) {
            staleSince = 0;
            return;
        }
        if (!staleSince) {
            staleSince = Date.now();
        } else if (Date.now() - staleSince > 3000) {
            staleSince = 0;
            repair(pm, 'idle');
        }
    }

    // ------------------------------------------------------------------ nowplaying-stop
    //
    // Phone layout: when playback stops while Now Playing is open, its "playbackstop" listener throws
    // (remotecontrol.js updatePlayerState tests `item !== null`, which is true for undefined, then reads item.Type).
    // Events.trigger calls listeners in a plain loop, so the throw also escapes into playbackManager's own stop
    // handling, which fired the event: the stopped player stays current, and the now-playing bar comes back showing
    // the old item with a play button that does nothing. Now Playing's back step after that line is skipped too.
    // Here, listeners of that one event run each on their own; when one failed and none asked to go back, the back
    // step Now Playing meant to take is taken. Every other event goes to Jellyfin's own trigger unchanged.
    function guardStopEvents() {
        var ev = window.Events;
        if (!ev || typeof ev.trigger !== 'function') {
            return false;
        }
        if (ev.trigger.__wcfGuarded) {
            return true;
        }
        var original = ev.trigger;
        var guarded = function (obj, type, args) {
            var list = type === 'playbackstop' && obj && obj._callbacks && obj._callbacks[type];
            if (!Array.isArray(list)) {
                return original.apply(this, arguments);
            }
            var eventArgs = [{ type: type }].concat(args || []);
            var router = window.Emby && window.Emby.Page;
            var back = router && typeof router.back === 'function' ? router.back : null;
            var askedBack = false, failed = null;
            if (back) {
                router.back = function () {
                    askedBack = true;
                    return back.apply(this, arguments);
                };
            }
            try {
                list.slice(0).forEach(function (fn) {
                    try {
                        fn.apply(obj, eventArgs);
                    } catch (e) {
                        failed = e;
                        try {
                            console.error('[Web Client Fixes] a playbackstop listener failed (Jellyfin bug, contained):', e);
                        } catch (x) { /* no console */ }
                    }
                });
            } finally {
                if (back) {
                    router.back = back;
                }
            }
            if (failed) {
                var state = (args && args[0]) || {};
                var leave = !askedBack && !state.NextMediaType && back && /^#!?\/(queue|nowplaying)\b/i.test(location.hash || '');
                applied('nowplaying-stop', String((failed && failed.message) || failed).slice(0, 120) + (leave ? '; closed Now Playing' : ''));
                if (leave) {
                    try {
                        back.call(router);
                    } catch (e) { /* stay */ }
                }
            }
        };
        guarded.__wcfGuarded = true;
        guarded.__abpGuarded = true; // DogEar before 1.8 carried its own copy of this guard: it sees this one and stands down
        ev.trigger = guarded;
        return true;
    }

    // ------------------------------------------------------------------ wake-audio
    //
    // With audio normalization on (Jellyfin's default) the audio element plays through a Web Audio context that
    // jellyfin-web creates once and never resumes. Android suspends it when something else takes the audio (the app's
    // own video player, a call, another app); from then on audio loads but stays silent and frozen. Contexts that
    // route a media element are woken whenever media plays, and on the next tap if Android insists on one.
    var contexts = [], waitingForTap = false, lastWake = 0;

    function hookAudioContext() {
        [window.AudioContext, window.webkitAudioContext].forEach(function (AC) {
            if (!AC || !AC.prototype || AC.prototype.__wcfHooked || typeof AC.prototype.createMediaElementSource !== 'function') {
                return;
            }
            var orig = AC.prototype.createMediaElementSource;
            AC.prototype.__wcfHooked = true;
            AC.prototype.createMediaElementSource = function () {
                var source = orig.apply(this, arguments);
                if (contexts.indexOf(this) < 0) {
                    contexts.push(this);
                }
                return source;
            };
        });
    }

    function mediaPlaying() {
        var els = document.querySelectorAll('audio, video');
        for (var i = 0; i < els.length; i++) {
            if (!els[i].paused && !els[i].ended && (els[i].currentSrc || els[i].getAttribute('src'))) {
                return true;
            }
        }
        return false;
    }

    function wake(reason) {
        if (!on['wake-audio']) {
            return false;
        }
        var asleep = false;
        contexts.forEach(function (ctx) {
            if (ctx.state === 'running' || ctx.state === 'closed' || !ctx.resume) {
                return;
            }
            asleep = true;
            var was = ctx.state, p;
            try {
                p = ctx.resume();
            } catch (e) {
                p = Promise.reject(e);
            }
            Promise.resolve(p).then(function () {
                if (ctx.state === 'running') {
                    applied('wake-audio', reason + ' (was ' + was + ')');
                } else {
                    waitForTap();
                }
            }, function () {
                waitForTap();
            });
        });
        return asleep;
    }

    function waitForTap() {
        if (waitingForTap) {
            return;
        }
        waitingForTap = true;
        var once = function () {
            waitingForTap = false;
            document.removeEventListener('pointerdown', once, true);
            document.removeEventListener('keydown', once, true);
            wake('tap');
        };
        document.addEventListener('pointerdown', once, true);
        document.addEventListener('keydown', once, true);
    }

    function keepAwake() {
        var now = Date.now();
        if (now - lastWake > 3000 && mediaPlaying() && contexts.some(function (c) { return c.state !== 'running' && c.state !== 'closed'; })) {
            lastWake = now;
            wake('playing');
        }
    }

    W.wakeAudio = function (reason) {
        return wake(reason || 'asked');
    };
    W.contextStates = function () {
        return contexts.map(function (c) { return c.state; }).join(',') || 'none';
    };

    // ------------------------------------------------------------------ native-subtitles: jellyfin-web #6728, #8621
    //
    // Chrome, Edge, Brave and other Chromium browsers on a computer: in fullscreen, subtitles drawn by the browser's own
    // text track renderer vanish once the player's controls fade out, mostly on 1440p and 4K screens, and come back
    // while the mouse moves (also #5665, #8622). Jellyfin's own subtitle element (subtitle styling "Custom") isn't
    // affected, and "Auto" already picks it for Firefox, Safari and others, but not for Chromium
    // (subtitleStyles.ts useCustomSubtitles). jellyfin-web reads the styling from localStorage
    // (<user id>-localplayersubtitleappearance3) each time it loads a subtitle track, so while a video player is open,
    // "Auto" reads as "Custom" there on desktop Chromium. "Native" or "Custom" chosen in the settings are left alone, and
    // nothing is written back.
    // userSettings.getSubtitleAppearanceSettings merges what it reads into a shared defaults object, so a "Custom" read
    // during playback would stick for the rest of the page and show on the subtitle settings page. Outside the player a
    // missing styling therefore reads as an explicit "Auto", which is what missing means.
    var SUBTITLE_KEY = 'localplayersubtitleappearance3';
    var subtitleSwitchVideo = null;

    function desktopChromium() {
        var ua = navigator.userAgent || '';
        return /Chrome\/\d+/.test(ua)
            && !/Android|Mobile|; wv\)|Tizen|Web0S|webOS|SmartTV|SMART-TV|CrKey|PlayStation|Xbox/i.test(ua);
    }

    function browserName() {
        var ua = navigator.userAgent || '';
        var m = /Edg\/(\d+)/.exec(ua) || /OPR\/(\d+)/.exec(ua) || /Chrome\/(\d+)/.exec(ua);
        return m ? ({ Edg: 'Edge', OPR: 'Opera' }[m[0].split('/')[0]] || 'Chrome') + ' ' + m[1] : 'Chromium';
    }

    function isSubtitleKey(key) {
        return typeof key === 'string'
            && (key === SUBTITLE_KEY || key.slice(-(SUBTITLE_KEY.length + 1)) === '-' + SUBTITLE_KEY);
    }

    function subtitleStylingRead(value) {
        var settings;
        try {
            settings = JSON.parse(value || '{}');
        } catch (e) {
            return value;
        }
        if (!settings || typeof settings !== 'object' || Array.isArray(settings)) {
            return value;
        }
        if (settings.subtitleStyling && settings.subtitleStyling !== 'Auto') {
            return value; // Native or Custom chosen
        }
        var video = desktopChromium() && document.querySelector('.videoPlayerContainer video');
        settings.subtitleStyling = video ? 'Custom' : 'Auto';
        if (video && video !== subtitleSwitchVideo) {
            subtitleSwitchVideo = video;
            applied('native-subtitles', 'subtitle styling Auto: Jellyfin\'s subtitle element (' + browserName() + ')');
        }
        return JSON.stringify(settings);
    }

    function hookSubtitleStyling() {
        var proto = window.Storage && window.Storage.prototype;
        if (!proto || typeof proto.getItem !== 'function' || proto.getItem.__wcfSubtitles) {
            return;
        }
        var getItem = proto.getItem;
        var wrapped = function (key) {
            var value = getItem.apply(this, arguments);
            try {
                if (isSubtitleKey(key) && this === window.localStorage) {
                    return subtitleStylingRead(value);
                }
            } catch (e) { /* storage unavailable: as stored */ }
            return value;
        };
        wrapped.__wcfSubtitles = true;
        proto.getItem = wrapped;
    }

    // ------------------------------------------------------------------ start
    if (on['native-subtitles']) {
        hookSubtitleStyling(); // before jellyfin-web reads its settings
    }
    if (on['wake-audio']) {
        hookAudioContext(); // before jellyfin-web creates its context
        // Media "play" events don't bubble; listening in the capture phase sees every audio and video element's.
        document.addEventListener('play', function () { wake('play'); }, true);
        document.addEventListener('visibilitychange', function () {
            if (!document.hidden && mediaPlaying()) {
                wake('back in front');
            }
        });
    }

    var stopGuarded = false;

    function tick() {
        if (on['nowplaying-stop'] && !stopGuarded) {
            stopGuarded = guardStopEvents(); // jellyfin-web sets window.Events as it starts
        }
        if (on['stale-player']) {
            checkStalePlayer();
        }
        if (on['wake-audio']) {
            keepAwake();
        }
    }

    // Often at first, so the hooks are in before anything plays; then once a second.
    var early = setInterval(tick, 200);
    setTimeout(function () {
        clearInterval(early);
        setInterval(tick, 1000);
    }, 15000);
    tick();
})();
