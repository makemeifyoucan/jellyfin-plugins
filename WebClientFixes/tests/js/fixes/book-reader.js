// ================================================================ book-reader (jellyfin #8187)
'use strict';
const { appliedCount, fakeRequests, setup, test, xhrFetch } = require('../shared');

const ID = '95331962aa4db1e72719c674d1b18e84', BOOK = 'http://srv/Items/' + ID + '/Download?ApiKey=k';
const OTHERS = [
    ['GET', 'http://srv/Items/' + ID + '/Images/Primary'],
    ['GET', 'http://srv/Items/' + ID + '/Downloads'],
    ['HEAD', BOOK],
    ['GET', 'http://srv/x?next=/Items/1/Download']
];
// A page whose server refuses downloads. byFetch(url, method), byXhr(url, method): a reader's request, as the comic and
// PDF readers (fetch) and epub.js (XMLHttpRequest) make it; the answer's status. asked: what reached the server.
// allowed: whether the user kept on the device may download; left out, no user is kept.
const reader = async (fixes, allowed) => {
    const asked = [];
    const s = await setup(fixes, {
        before: w => fakeRequests(w, (method, url) => {
            asked.push(method + ' ' + url);
            return { status: /\/Download/.test(url) ? 403 : 200 };
        })
    });
    const { w } = s;
    w.ApiClient = Object.assign(w.ApiClient || {}, { getCurrentUserId: () => 'me', serverId: () => 'here' });
    if (allowed !== undefined) {
        w.localStorage.setItem('user-me-here', JSON.stringify({ Policy: { EnableContentDownloading: allowed } }));
    }
    const byFetch = async (url, method) => (await w.fetch(url, method && { method })).status;
    const byXhr = async (url, method) => (await xhrFetch(w)(url, { method })).status;
    return Object.assign(s, { asked, byFetch, byXhr, count: () => appliedCount(w, 'book-reader') });
};
test('book-reader', async check => {
    for (const by of ['byFetch', 'byXhr']) {
        const p = await reader(['book-reader']);
        const status = await p[by](BOOK);
        check('book-reader: ' + by + ': the book comes from the address for reading, its key kept', status === 200 && p.asked[0] === 'GET http://srv/Items/' + ID + '/File?ApiKey=k' && p.count() === 1, p.asked.join());
        const off = await reader([]);
        check('book-reader: ' + by + ': off: refused (the bug)', await off[by](BOOK) === 403);
        const refused = await reader(['book-reader'], false);
        check('book-reader: ' + by + ': a user known to be refused downloads: redirected', await refused[by](BOOK) === 200 && refused.count() === 1);
        const may = await reader(['book-reader'], true);
        await may[by](BOOK);
        check('book-reader: ' + by + ': a user who may download is left to Jellyfin', may.asked.join() === 'GET ' + BOOK && may.count() === 0, may.asked.join());
        const lost = await reader(['book-reader'], true), before = await lost[by](BOOK); // the fake server refuses it
        check('book-reader: ' + by + ': downloads taken away on an open page: after one refusal, books open', before === 403 && await lost[by](BOOK) === 200 && lost.count() === 1, lost.asked.join());
        lost.w.ApiClient.getCurrentUserId = () => 'other';
        lost.w.localStorage.setItem('user-other-here', JSON.stringify({ Policy: { EnableContentDownloading: true } }));
        await lost[by](BOOK);
        check('book-reader: ' + by + ': one user\'s refusal is not the next user\'s', /Download/.test(lost.asked[2]), lost.asked.join());
        const same = await reader(['book-reader']);
        for (const [method, url] of OTHERS) {
            await same[by](url, method);
        }
        check('book-reader: ' + by + ': other requests are left alone', same.asked.join() === OTHERS.map(r => r.join(' ')).join() && same.count() === 0, same.asked.join());
    }
    const together = await reader(['book-reader', 'user-policy', 'ui-language']);
    check('book-reader: beside fixes that watch requests too', await together.byFetch(BOOK) === 200 && await together.byXhr(BOOK) === 200 && together.count() === 2 && !together.w.__webClientFixes.failed.length);
});
