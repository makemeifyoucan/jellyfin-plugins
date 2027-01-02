/*
 * Web Client Fixes (device side). Works around bugs in jellyfin-web, which the Android app and the LG TV app also run,
 * until Jellyfin fixes them. The server adds this script to jellyfin-web's index.html, ahead of jellyfin-web's own
 * scripts, so its hooks are in place first. Its URL changes only with the plugin version (one cached copy per device);
 * which fixes run, and how, comes in the script tag's data attributes:
 *   data-f  repair, as always;
 *   data-c  repair, and report to the server when the situation behind the bug came up and Jellyfin handled it by itself
 *           ("clean"), or when the bug happened ("bug"): checking whether Jellyfin still needs the fix, after an upgrade.
 *           Where one look settles it, Jellyfin handling the bug is "fixed": the fix stands down, and the server retires it;
 *   data-w  the fix is off and Jellyfin runs as it is; when the bug shows up anyway it is reported, and the fix switches
 *           back on, on this device at once and on the server for every device.
 *
 * Layout: this file has the set-up, the order of the rest, and the start. The rest is in fixes/, a file each, which the
 * build puts in place of the "// @include" line that names it (README *A script in parts* at the repository's root), so
 * devices get one script and everything here is in one function:
 * - fixes/shared/: what the fixes share (modes and the console, telling the server, the page, requests, waiting for
 *   jellyfin-web's objects, playback, where a player last was, the query cache, the Chromecast player, Web Audio);
 * - fixes/<id>.js: a fix each, in the settings page's order (Android, phones, TVs, computers, every device), ending with
 *   FIXES['<id>'], the function that installs its hooks (back-view.js is back-place's second part). playing-favorite,
 *   late-stop, remote-sessions, app-script-cache, sessions-hardware, library-add-scan, delete-folder,
 *   transcode-folder, cache-folder, unflagged-sound, empty-images and plugin-scripts have none: they work on the
 *   server alone (Web/PlayingFavorite.cs, Web/LateStop.cs, Web/RemoteSessions.cs, Web/AppScriptCache.cs,
 *   Web/SessionsHardware.cs, Web/LibraryAddScan.cs, Web/DeleteFolder.cs, Web/TranscodeFolder.cs, Web/CacheFolder.cs,
 *   Web/UnflaggedSound.cs, Web/EmptyImages.cs, Web/PluginScripts.cs).
 * Then the start calls the functions of the fixes that are on, each on its own so one failing can't stop the others.
 *
 * When a fix steps in it says so in the console and, at most once a minute and as the page is hidden (every fix in one
 * report), to the server.
 * window.__webClientFixes = { version, fixes, modes, applied, log, checks, found, failed, startMs, contextStates() },
 * for checking on a device (in its developer tools); failed lists what threw at the start or in a hook (the console
 * has it too), and startMs is how long the script took to start, in ms.
 */
(function () {
    'use strict';
    if (window.__webClientFixes) {
        return;
    }

    // ================================================================== set-up
    var perf = window.performance, startedAt = perf && perf.now ? perf.now() : null;
    var tag = document.currentScript || document.querySelector('script[src*="WebClientFixes/fixes.js"]');
    var src = (tag && tag.src) || '';
    // data-f/-c/-w on the tag, and data-v where a page sent while Jellyfin started has no ?v=; a page from before 0.14 put
    // them all in the URL (?f=&c=&w=).
    var setting = function (name) {
        var data = tag && tag.getAttribute && tag.getAttribute('data-' + name);
        if (data !== null && data !== undefined) {
            return data;
        }
        var m = new RegExp('[?&]' + name + '=([^&]*)').exec(src);
        return m ? decodeURIComponent(m[1]) : '';
    };
    var on = {}, mode = {};
    [['f', 'fix'], ['c', 'check'], ['w', 'watch']].forEach(function (p) {
        setting(p[0]).split(',').forEach(function (f) {
            if (f && !mode[f]) {
                mode[f] = p[1];
                on[f] = true;
            }
        });
    });
    var W = window.__webClientFixes = { version: setting('v') || null, fixes: on, modes: mode, applied: {}, log: [], checks: [], found: {}, failed: [] };
    var FIXES = {}; // id -> the function that installs the fix's hooks (each fix's section ends by setting it)
    var AFTER_START = []; // what a section does once the fixes have started, its own on or not

    // ================================================================== shared helpers
    // @include fixes/shared/modes.js
    // @include fixes/shared/telling-the-server.js
    // @include fixes/shared/page.js
    // @include fixes/shared/requests.js
    // @include fixes/shared/waiting.js
    // @include fixes/shared/playback.js
    // @include fixes/shared/last-read.js
    // @include fixes/shared/play-numbers.js
    // @include fixes/shared/query-cache.js
    // @include fixes/shared/chromecast.js
    // @include fixes/shared/web-audio.js

    // ================================================================== the fixes
    // @include fixes/stale-player.js
    // @include fixes/wake-audio.js
    // @include fixes/audio-route.js
    // @include fixes/bitrate-cap.js
    // @include fixes/home-refresh.js
    // @include fixes/app-fullscreen.js
    // @include fixes/app-links.js
    // @include fixes/app-back.js
    // @include fixes/app-autoplay.js
    // @include fixes/app-bitrate.js
    // @include fixes/cast-rejoin.js
    // @include fixes/app-notification.js
    // @include fixes/nowplaying-stop.js
    // @include fixes/mouse-cursor.js
    // @include fixes/video-landscape.js
    // @include fixes/description-select.js
    // @include fixes/edge-swipe.js
    // @include fixes/home-empty.js
    // @include fixes/pause-key.js
    // @include fixes/tv-header.js
    // @include fixes/tv-guide-scroll.js
    // @include fixes/native-subtitles.js
    // @include fixes/mkv-sound.js
    // @include fixes/letter-bar.js
    // @include fixes/card-overlay.js
    // @include fixes/narrow-bar.js
    // @include fixes/kde-media-keys.js
    // @include fixes/episode-end.js
    // @include fixes/queue-space.js
    // @include fixes/subtitle-offset.js
    // @include fixes/dashboard-pages.js
    // @include fixes/sidebar-links.js
    // @include fixes/user-policy.js
    // @include fixes/dashboard-live.js
    // @include fixes/library-options.js
    // @include fixes/home-rows.js
    // @include fixes/next-up-list.js
    // @include fixes/landing-tab.js
    // @include fixes/book-reader.js
    // @include fixes/list-pick.js
    // @include fixes/deleted-rows.js
    // @include fixes/shuffle-order.js
    // @include fixes/filtered-play.js
    // @include fixes/repeat-mode.js
    // @include fixes/library-flash.js
    // @include fixes/back-view.js
    // @include fixes/back-place.js
    // @include fixes/random-sort.js
    // @include fixes/genres-refresh.js
    // @include fixes/stream-position.js
    // @include fixes/stream-speed.js
    // @include fixes/stream-stop.js
    // @include fixes/stream-early.js
    // @include fixes/server-wait.js
    // @include fixes/next-twice.js
    // @include fixes/next-repeat.js
    // @include fixes/playlist-twice.js
    // @include fixes/old-segments.js
    // @include fixes/next-episode-box.js
    // @include fixes/skipped-load.js
    // @include fixes/next-stop.js
    // @include fixes/loading-place.js
    // @include fixes/early-tracks.js
    // @include fixes/early-pause.js
    // @include fixes/stop-answered.js
    // @include fixes/audio-fade.js
    // @include fixes/still-watching.js
    // @include fixes/server-name.js
    // @include fixes/ui-language.js
    // @include fixes/movie-posters.js
    // @include fixes/episode-poster.js
    // @include fixes/cast-repair.js
    // @include fixes/parental-refusal.js
    // @include fixes/keep-sign-in.js

    // ================================================================== start
    Object.keys(FIXES).forEach(function (id) {
        if (on[id]) {
            try {
                FIXES[id]();
            } catch (e) {
                noteFailure(id + ' could not start: ' + message(e));
            }
        }
    });
    if (Object.keys(mode).some(checking)) {
        noteSignIns();
    }
    callEach(AFTER_START, [], 'the work after the start');
    document.addEventListener('visibilitychange', reportOnHide);
    if (startedAt !== null) {
        W.startMs = Math.round((perf.now() - startedAt) * 10) / 10;
    }
})();
