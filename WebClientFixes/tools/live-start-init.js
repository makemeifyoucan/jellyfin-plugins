// Web Client Fixes' set-up for the shared start-up check (tools/live-start.js, README at the repository root):
//   flock -o "$(CDPATH= cd -- "$(git rev-parse --git-common-dir)" >/dev/null && pwd -P)/build.lock" bash -c \
//     'trap "./tools/live-server.sh stop" EXIT; export JELLYFIN_LIVE_PLUGINS=WebClientFixes; ./tools/live-server.sh &&
//     node tools/live-start.js --plugin WebClientFixes --script WebClientFixes/fixes.js --budget 80,25 --android \
//       --init-module WebClientFixes/tools/live-start-init.js'
// page runs in each page before it is parsed, with arg, every fix in fixes.js: every fix on, whatever the server saved,
// and a throw at load (failing the run) when one didn't come on, something failed at the start (W.failed) or the script
// didn't time its start. README *Build and test* says why.
'use strict';
const fs = require('fs');
const path = require('path');

module.exports = {
    page: function (FIXES) {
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
            if (W.failed && W.failed.length) {
                throw new Error('Web Client Fixes failed at load: ' + W.failed.join('; '));
            }
            if (typeof W.startMs !== 'number') {
                throw new Error('Web Client Fixes: the script didn\'t time its start');
            }
        });
    },
    arg: function () {
        return fixIds(fs.readFileSync(path.join(__dirname, '../Jellyfin.Plugin.WebClientFixes/Web/fixes.js'), 'utf8'));
    },
    fixIds
};

// Every fix with a section in the script's source, in order: the FIXES['<id>'] = that ends each (the tests use it too).
function fixIds(source) {
    return [...source.matchAll(/^ {4}FIXES\['([a-z0-9-]+)'\] = /gm)].map(m => m[1]);
}
