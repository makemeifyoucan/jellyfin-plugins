// ================================================================ stop-answered (not reported)
'use strict';
const { appliedCount, filmItem, followed, jellyfinPlayback, songItem, test, until, wait } = require('../shared');

// jellyfin-web 12.4's playbackManager and players, and a server that holds its answer to a Stop until answer(status):
// jellyfin-apiclient's request for one is stopSent(), as playbackManager's reports here make no request of their own.
// told(): the reports of what plays asked for since (their event and item).
async function stops(fixes, opts = {}) {
    const waiting = [];
    const t = await jellyfinPlayback(fixes, Object.assign({
        before: win => {
            const fetch = win.fetch;
            win.fetch = function (url) {
                return /\/Sessions\/Playing/.test(url) ? new Promise((resolve, reject) => waiting.push(status => (status ? resolve({ ok: status < 300, status, headers: { get: () => null } }) : reject(new Error('network'))))) : fetch.apply(this, arguments);
            };
        }
    }, opts));
    const pick = async (item, more) => { t.pm.play(Object.assign({ items: [Object.assign({}, item)], fullscreen: true }, more)).catch(() => {}); await followed(); };
    const plays = async item => { await pick(item); await until(() => t.now() === item.Id, 9000); await followed(); };
    return Object.assign(t, {
        pick, plays,
        now: () => { const p = t.pm.getCurrentPlayer(); return p && p.streamInfo && p.streamInfo.started ? p.streamInfo.item.Id : null; },
        send: (url = '/Sessions/Playing/Stopped', method = 'POST') => { t.w.fetch('http://jf' + url, { method }).catch(() => {}); },
        answer: async status => { waiting.shift()(status); await wait(20); },
        told: () => t.pm.reports.filter(r => r.event === 'repeatmodechange').map(r => r.ItemId).join(),
        counted: () => appliedCount(t.w, 'stop-answered'), failed: () => t.w.__webClientFixes.failed.join(),
        detail: () => `now ${t.now()} told ${t.told()} counted ${t.counted()} failed ${t.failed()} reports ${t.pm.reports.map(r => `${r.kind} ${r.ItemId}`)}`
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
    check('stop-answered: ...the report comes last, after the new play\'s start', /start song1(,progress song1)*,progress song1$/.test(on.pm.reports.map(r => `${r.kind} ${r.ItemId}`).join()), on.detail());
    check('stop-answered: off: nothing until playbackManager\'s 10 s timer (the bug)', !off.told() && !off.counted(), off.detail());
    // A film after it, and an answer that is an error: the server may have cleared the session all the same.
    const film = await stops('f=stop-answered');
    await film.plays(song1); film.send(); await film.plays(film1); await film.answer(500);
    check('stop-answered: another item, the Stop answered with an error: reported too', film.told() === 'film1' && !film.failed(), film.detail());
});
test('stop-answered', async check => {
    // Nothing to report: nothing plays, the next item still loads, another request is answered, or none is.
    const t = await stops('f=stop-answered');
    await t.plays(song1); await t.pm.stop(); await wait(800); t.send(); await t.answer(204);
    check('stop-answered: a Stop answered with nothing playing: nothing sent', !t.now() && !t.told() && !t.counted() && !t.failed(), t.detail());
    t.media.defaultDuration = undefined; // its file doesn't come
    await t.pick(song1); t.send(); await t.answer(204);
    check('stop-answered: ...with the next item still loading: its own start report is to come', !t.told() && !t.counted() && !t.failed(), t.detail());
    const other = await stops('f=stop-answered');
    await other.plays(song1); other.send('/Sessions/Playing/Progress'); await other.answer(204); other.send('/Sessions/Playing/Stopped', 'GET'); await other.answer(204); other.send(); await other.answer(0);
    check('stop-answered: ...at a progress report\'s answer, another method\'s, or a Stop that got none', other.now() === 'song1' && !other.told() && !other.counted() && !other.failed(), other.detail());
    // Another plugin's player (DogEar's reports its books itself).
    const book = await stops('f=stop-answered', { players: ({ another, video }) => [another('dogearplayer'), video] });
    await book.plays(song1); book.send(); await book.answer(204);
    check('stop-answered: another plugin\'s player is left alone', book.now() === 'song1' && !book.told() && !book.counted() && !book.failed(), book.detail());
});
