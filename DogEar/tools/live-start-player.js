// The start-up check's set-up for player.js (tools/live-start.js; the command: DogEar's CLAUDE.md, *The budgets*).
// live-start.js times the script's own run, and nearly all of player.js is the player's constructor, which jellyfin-web
// calls later, on every page load, as it loads its plugins (pluginManager.js v12.4 line 81). page times that call, what
// audiobooks.js does as it hears the player is ready (hub.ready) included, and fails the run when a load takes longer
// than the limit. Whether jellyfin-web makes the player, and it works, is live-player.js's to check.
'use strict';

// In ms, one load with the CPU slowed 4 times: no median here, so with a margin for a busy machine. 0 prints each time.
const LIMIT = 50;

module.exports = {
    page: function (limit) {
        var timed;
        Object.defineProperty(window, 'DogEarPlayer', {
            configurable: true,
            get: function () { return timed; },
            set: function (ask) {
                timed = function () {
                    return ask.apply(this, arguments).then(function (Player) {
                        return function (deps) {
                            var from = performance.now(), player = new Player(deps), took = performance.now() - from;
                            if (took > limit) {
                                setTimeout(function () { // not here: jellyfin-web would catch it
                                    throw new Error('player.js: making the player took ' + took.toFixed(1) + ' ms, limit ' + limit + ' ms');
                                });
                            }
                            return player;
                        };
                    });
                };
            },
        });
        window.addEventListener('load', function () {
            if (!timed) {
                throw new Error('player.js never set window.DogEarPlayer: nothing to time');
            }
        });
    },
    arg: LIMIT,
};
