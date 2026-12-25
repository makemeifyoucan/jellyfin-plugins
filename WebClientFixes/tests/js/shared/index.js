'use strict';
// Everything the files of this folder lend the tests, in one require. run.js comes first: it puts the virtual clock in
// place before jsdom loads.
module.exports = Object.assign({},
    require('./run'),
    require('./checks'),
    require('./page'),
    require('./query-cache'),
    require('./players'),
    require('./chromecast'),
    require('./library-page'),
    require('./playback'),
    require('./streams'),
    require('./queue-moves'));
