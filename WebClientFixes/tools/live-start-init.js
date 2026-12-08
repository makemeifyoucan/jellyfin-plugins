// Web Client Fixes' set-up for the shared start-up check (tools/live-start.js, README at the repository root):
//   JELLYFIN_LIVE_PLUGINS=WebClientFixes ./tools/live-server.sh
//   node tools/live-start.js --plugin WebClientFixes --script WebClientFixes/fixes.js --budget 80,25 --android \
//       --init WebClientFixes/tools/live-start-init.js
// Run in each page before it is parsed: every fix on, whatever the server saved, and a throw once the page has loaded
// (failing the run) when a fix didn't come on, a fix's installer threw (the script's start catches that and only logs
// "<id> could not start", so the run would time the script without it) or the script didn't time its start. README *Build and test* says why;
// a set-up test in tests/js/fixes.test.js holds the list to fixes.js's FIXES['<id>'] sections, in order.
(function () {
    var FIXES = [
        'stale-player', 'wake-audio', 'audio-route', 'bitrate-cap', 'home-refresh', 'app-fullscreen',
        'app-links', 'app-autoplay', 'app-bitrate', 'cast-rejoin', 'app-notification', 'nowplaying-stop',
        'mouse-cursor', 'home-empty', 'pause-key', 'tv-header', 'tv-guide-scroll', 'native-subtitles',
        'letter-bar', 'card-overlay', 'kde-media-keys', 'episode-end', 'queue-space', 'subtitle-offset',
        'dashboard-pages', 'user-policy', 'dashboard-live', 'home-rows', 'shuffle-order', 'library-flash',
        'random-sort', 'stream-position', 'stream-speed', 'stream-stop', 'stream-early', 'next-stop',
        'early-tracks', 'audio-fade', 'still-watching', 'server-name', 'ui-language', 'movie-posters',
        'cast-repair', 'parental-refusal', 'keep-sign-in'
    ];
    if (typeof module === 'object') { // the set-up test, in Node
        module.exports = FIXES;
        return;
    }
    var failed = [], info = console.info;
    console.info = function (text) {
        var start = /^\[Web Client Fixes\] ([a-z-]+) could not start/.exec(text);
        if (start) {
            failed.push(start[1]);
        }
        return info.apply(this, arguments);
    };
    new MutationObserver(function (changes, observer) {
        var tag = document.querySelector('script[src*="WebClientFixes/fixes.js"]');
        if (tag) {
            tag.setAttribute('data-f', FIXES.join(','));
            tag.removeAttribute('data-c');
            tag.removeAttribute('data-w');
            observer.disconnect();
        }
    }).observe(document, { childList: true, subtree: true });
    window.addEventListener('load', function () {
        var W = window.__webClientFixes;
        if (!W) {
            throw new Error('Web Client Fixes never started');
        }
        var off = FIXES.filter(function (id) { return !W.fixes[id]; });
        if (off.length) {
            throw new Error('Web Client Fixes: not on: ' + off.join(', '));
        }
        if (failed.length) {
            throw new Error('Web Client Fixes: could not start: ' + failed.join(', '));
        }
        if (typeof W.startMs !== 'number') {
            throw new Error('Web Client Fixes: the script didn\'t time its start');
        }
    });
})();
