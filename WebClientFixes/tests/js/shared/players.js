// ================================================================ shared: clocks, timers, players and playbackManager
'use strict';
const { wait } = require('./run');

// A page clock ahead of the real one by by() ms.
const shiftClock = (win, by) => { const clock = win.Date.now.bind(win.Date); win.Date.now = () => clock() + by(); };
// A page's timers whose delay pick(ms) picks, noted in list ({ ms, at, ran, cleared }) as they are set, and run as
// usual, on the clock: the fix's waits, for a test to check. pending(list): those still to run; runNext(list) lets the
// clock run until the first of them has, runAll(list) until all have, those they set included.
function noteTimers(win, list, pick) {
    const later = win.setTimeout.bind(win), unset = win.clearTimeout.bind(win);
    win.setTimeout = (fn, ms, ...a) => {
        if (!pick(ms)) { return later(fn, ms, ...a); }
        const t = { ms, at: Date.now() + ms };
        list.push(t);
        return (t.id = later((...args) => { t.ran = true; fn(...args); }, ms, ...a));
    };
    win.clearTimeout = id => { const t = list.find(x => x.id === id); if (t) { t.cleared = true; } unset(id); };
}
const pending = list => list.filter(t => !t.ran && !t.cleared);
// Until it has run, not only fallen due: VCLOCK_LATE and VCLOCK_JITTER run a timer late.
const runNext = async list => { const [t] = pending(list); while (t && !t.ran && !t.cleared) { await wait(Math.max(1, t.at - Date.now())); } };
const runAll = async list => { while (pending(list).length) { await runNext(list); } };

// jellyfin-web's own local players as playbackManager lists them, and another plugin's.
const playsType = type => mediaType => mediaType === type;
const htmlAudioPlayer = () => ({ name: 'Html Audio Player', id: 'htmlaudioplayer', isLocalPlayer: true, canPlayMediaType: playsType('Audio') });
const htmlVideoPlayer = () => ({ name: 'Html Video Player', id: 'htmlvideoplayer', isLocalPlayer: true, canPlayMediaType: playsType('Video') });
const otherPlayer = () => ({ name: 'Other Player', id: 'otherplayer', isLocalPlayer: true, canPlayMediaType: playsType('Audio') });

// A playbackManager for the hooks that need one (browsers hand it out only through Events.on(playbackManager, ...)).
function fakePm(extra = {}) {
    return Object.assign({ plays: [], play(o) { this.plays.push(o); return Promise.resolve(); }, getCurrentPlayer() { return null; }, getPlayerState() { return {}; } }, extra);
}
// One whose current player the test sets (_currentPlayer).
const currentPm = (player, extra) => Object.assign({ _currentPlayer: player, getCurrentPlayer() { return this._currentPlayer; }, getPlayerState() { return {}; } }, extra);

module.exports = {
    shiftClock, noteTimers, pending, runNext, runAll, htmlAudioPlayer, htmlVideoPlayer, otherPlayer, fakePm, currentPm
};
