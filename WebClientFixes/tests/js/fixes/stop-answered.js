// ================================================================ stop-answered (not reported)
'use strict';
const { appliedCount, filmItem, followed, jellyfinPlayback, songItem, test, wait } = require('../shared');

// jellyfin-web 12.4's playbackManager and players, whose reports make no request here: send() makes jellyfin-apiclient's
// for a Stop (or another), which the server holds until answer(status, nth): 0 for none; the nth of those held. told(): the items the fix had
// reported. silent(): it did nothing.
async function stops(fixes, opts = {}) {
    const waiting = [];
    const t = await jellyfinPlayback(fixes, Object.assign({
        before: win => {
            const fetch = win.fetch;
            win.fetch = function (url) {
                if (!/\/Sessions\/Playing/.test(url)) { return fetch.apply(this, arguments); }
                return new Promise((resolve, reject) => waiting.push(status => {
                    if (status) { resolve({ ok: status < 300, status, headers: { get: () => null } }); } else { reject(new Error('network')); }
                }));
            };
        }
    }, opts));
    const pick = async item => { t.pm.play({ items: [Object.assign({}, item)], fullscreen: true }).catch(() => {}); await followed(); };
    const told = () => t.pm.reports.filter(r => r.event === 'repeatmodechange').map(r => r.ItemId).join();
    const counted = () => appliedCount(t.w, 'stop-answered'), failed = () => t.w.__webClientFixes.failed.join();
    return Object.assign(t, {
        pick, told, counted, failed,
        plays: async item => { const n = t.starts(); await pick(item); await t.started(n); await followed(); },
        silent: () => !told() && !counted() && !failed(),
        now: () => { const p = t.pm.getCurrentPlayer(); return p && p.streamInfo && p.streamInfo.started ? p.streamInfo.item.Id : null; },
        send: (url = '/Sessions/Playing/Stopped', method = 'POST') => { t.w.fetch('http://jf' + url, { method }).catch(() => {}); },
        answer: async (status, nth = 0) => { waiting.splice(nth, 1)[0](status); await wait(20); },
        detail: () => `now ${t.now()} told ${told()} counted ${counted()} failed ${failed()} reports ${t.pm.reports.map(r => `${r.kind} ${r.ItemId}`)}`
    });
}
const song1 = songItem('song1'), film1 = filmItem('film1');
test('stop-answered', async check => {
    // The song picked again while it plays: the first play's Stop is answered once the second has started.
    const again = async fixes => {
        const t = await stops(fixes);
        await t.plays(song1); t.send(); await t.plays(song1);
        t.before = t.told(); await t.answer(204);
        return t;
    };
    const [on, off] = await Promise.all([again('f=stop-answered'), again('f=')]);
    check('stop-answered: a song played again is reported as the server answers the first play\'s Stop, not before', !on.before && on.told() === 'song1' && on.counted() === 1 && !on.failed(), on.detail());
    check('stop-answered: off: nothing until playbackManager\'s 10 s timer (the bug)', off.silent(), off.detail());
    // A film after it, and an answer that is an error: the server may have cleared the session all the same.
    const film = await stops('f=stop-answered');
    await film.plays(song1); film.send(); await film.plays(film1); await film.answer(500);
    check('stop-answered: another item, the Stop answered with an error: reported too', film.told() === 'film1' && !film.failed(), film.detail());
});
test('stop-answered', async check => {
    // Nothing to report: nothing plays, the next item still loads, another request is answered, or none is.
    const t = await stops('f=stop-answered');
    await t.plays(song1); await t.pm.stop(); await wait(800); t.send(); await t.answer(204);
    check('stop-answered: a Stop answered with nothing playing: nothing sent', !t.now() && t.silent(), t.detail());
    t.media.defaultDuration = undefined; // its file doesn't come
    await t.pick(song1); t.send(); await t.answer(204);
    check('stop-answered: ...with the next item still loading: its own start report is to come', t.silent(), t.detail());
    const other = await stops('f=stop-answered');
    await other.plays(song1); other.send('/Sessions/Playing/Progress'); await other.answer(204); other.send('/Sessions/Playing/Stopped', 'GET'); await other.answer(204); other.send(); await other.answer(0);
    check('stop-answered: ...at a progress report\'s answer, another method\'s, or a Stop that got none', other.now() === 'song1' && other.silent(), other.detail());
    // A progress report on its way as the Stop is answered: jellyfin-apiclient would drop another. Reported once, as it
    // is answered; a later one's answer brings nothing.
    const busy = await stops('f=stop-answered');
    await busy.plays(song1); busy.send(); await busy.plays(song1); busy.send('/Sessions/Playing/Progress'); await busy.answer(204);
    const early = busy.told(); await busy.answer(204); const then = busy.told();
    busy.send('/Sessions/Playing/Progress'); await busy.answer(204);
    check('stop-answered: a Stop answered while a progress report is on its way: reported once that one is answered', !early && then === 'song1' && busy.told() === 'song1' && busy.counted() === 1 && !busy.failed(), `${early} | ${then} | ${busy.detail()}`);
    // ...the same where that report fails, and a report that failed before holds nothing up.
    const lost = await stops('f=stop-answered');
    await lost.plays(song1); lost.send('/Sessions/Playing/Progress'); lost.send(); await lost.plays(song1); await lost.answer(204, 1);
    const held = lost.told(); await lost.answer(0); const after = lost.told();
    lost.send(); await lost.answer(204);
    check('stop-answered: ...or has failed, and the next Stop\'s answer brings its own', !held && after === 'song1' && lost.told() === 'song1,song1' && !lost.failed(), `${held} | ${after} | ${lost.detail()}`);
    // A report that never settles (another server's, gone) holds nothing up once another was sent.
    const gone = await stops('f=stop-answered');
    await gone.plays(song1); gone.send('/Sessions/Playing/Progress'); gone.send('/Sessions/Playing/Progress'); await gone.answer(204, 1);
    gone.send(); await gone.plays(song1); await gone.answer(204, 1);
    check('stop-answered: ...one that never settles, with another answered since, holds nothing up', gone.told() === 'song1' && gone.counted() === 1 && !gone.failed(), gone.detail());
    // Another plugin's player (DogEar's reports its books itself).
    const book = await stops('f=stop-answered', { players: ({ another, video }) => [another('dogearplayer'), video] });
    await book.plays(song1); book.send(); await book.answer(204);
    check('stop-answered: another plugin\'s player is left alone', book.now() === 'song1' && book.silent(), book.detail());
});
