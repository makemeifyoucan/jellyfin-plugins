// The virtual clock is tools/virtual-clock.js, shared by every plugin's suites: this file keeps DogEar's suites'
// require('./virtual-clock') working until they require it from there (item dogear-virtual-clock-require).
'use strict';
module.exports = require('../../../tools/virtual-clock');
