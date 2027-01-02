// The start-up check's set-up for player.js (tools/live-start.js; the command: DogEar's CLAUDE.md, *The budgets*).
// live-start.js times the script's own run, and nearly all of player.js is the player's constructor, which jellyfin-web
// calls later, on every page load, as it loads its plugins (pluginManager.js v12.4 line 104). page times that call in the
// page, and a load where it takes longer than the limit, or never comes, fails the run.
'use strict';

const LIMIT = 50; // ms, one load with the CPU slowed 4 times: no median here, so with a margin for a busy machine

module.exports = {
    page: function (limit) {
        var made = null, asked;
        Object.defineProperty(window, 'DogEarPlayer', {
            configurable: true,
            get: function () { return asked; },
            set: function (ask) {
                asked = function () {
                    return ask.apply(this, arguments).then(function (Player) {
                        return function (deps) {
                            var from = performance.now(), player = new Player(deps);
                            made = performance.now() - from;
                            if (made > limit) {
                                setTimeout(function () { // not here: jellyfin-web would catch it
                                    throw new Error('player.js: making the player took ' + made.toFixed(1) + ' ms, limit ' + limit + ' ms');
                                });
                            }
                            return player;
                        };
                    });
                };
            },
        });
        window.addEventListener('load', function () {
            setTimeout(function () {
                if (made === null) {
                    throw new Error('player.js: jellyfin-web never made the player');
                }
            }, 400);
        });
    },
    arg: LIMIT,
};
