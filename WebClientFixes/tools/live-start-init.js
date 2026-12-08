// Web Client Fixes' set-up for the shared start-up check (tools/live-start.js, README at the repository root):
//   JELLYFIN_LIVE_PLUGINS=WebClientFixes ./tools/live-server.sh
//   node tools/live-start.js --plugin WebClientFixes --script WebClientFixes/fixes.js --budget 80,25 --android \
//       --init-module WebClientFixes/tools/live-start-init.js
// page runs in each page before it is parsed, with every fix in fixes.js (arg, read from its FIXES['<id>'] sections):
// every fix on, whatever the server saved, and a throw once the page has loaded (failing the run) when a fix didn't
// come on, a fix's installer threw or a hook on an object found at load (playbackManager, the query cache) failed (the
// script catches both and only logs "<id> could not start" or "could not hook <what>", so the run would time the
// script without them) or the script didn't time its start. README *Build and test* says why.
'use strict';
const fs = require('fs');
const path = require('path');

module.exports = {
    page: function (FIXES) {
        var failed = [], info = console.info;
        console.info = function (text) {
            var failure = /^\[Web Client Fixes\] ([a-z-]+ could not start|could not hook [^:]+)/.exec(text);
            if (failure) {
                failed.push(failure[1]);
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
                throw new Error('Web Client Fixes failed at load: ' + failed.join('; '));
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
