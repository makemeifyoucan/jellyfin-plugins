// Web Client Fixes' set-up for the shared start-up check (tools/live-start.js, README at the repository root):
//   JELLYFIN_LIVE_PLUGINS=WebClientFixes ./tools/live-server.sh
//   node tools/live-start.js --plugin WebClientFixes --script WebClientFixes/fixes.js --budget 80,25 --android \
//       --init WebClientFixes/tools/live-start-init.js
// Run in each page before it is parsed. Its budgets are for every fix running, whatever the live server has saved (it
// keeps its settings between runs), so the page's tag for the script is given every fix to repair (data-f) and none to
// check or watch, as soon as the parser puts it in; the server's settings are left alone. Once the page has loaded it
// throws, which fails the run, when a fix didn't come on or the script didn't time its own start
// (window.__webClientFixes.startMs). The list is every FIXES['<id>'] in fixes.js, in its order: a set-up test in
// tests/js/fixes.test.js holds it to that.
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
        if (typeof W.startMs !== 'number') {
            throw new Error('Web Client Fixes: the script didn\'t time its start');
        }
    });
})();
