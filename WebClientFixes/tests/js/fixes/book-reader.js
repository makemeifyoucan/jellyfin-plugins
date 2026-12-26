// ================================================================ book-reader (jellyfin #8187)
'use strict';
const { appliedCount, fakeRequests, setup, test, wait } = require('../shared');

const ID = '95331962aa4db1e72719c674d1b18e84', BOOK = 'http://srv/Items/' + ID + '/Download?ApiKey=k';
// A page whose server refuses downloads. byFetch(url, method), byXhr(url, method): a reader's request, as the comic and
// PDF readers (fetch) and epub.js (XMLHttpRequest) make it; the answer's status. asked: what reached the server.
const reader = async fixes => {
    const asked = [];
    const s = await setup(fixes, {
        before: w => fakeRequests(w, (method, url) => {
            asked.push(method + ' ' + url);
            return { status: /\/Download/.test(url) ? 403 : 200 };
        })
    });
    const { w } = s;
    const byFetch = async (url, method) => (await w.fetch(url, method && { method })).status;
    const byXhr = async (url, method) => {
        const x = new w.XMLHttpRequest();
        x.open(method || 'GET', url, true);
        x.send();
        await wait(5);
        return x.status;
    };
    return Object.assign(s, { asked, byFetch, byXhr, count: () => appliedCount(w, 'book-reader') });
};
test('book-reader', async check => {
    for (const by of ['byFetch', 'byXhr']) {
        const p = await reader(['book-reader']);
        const status = await p[by](BOOK);
        check('book-reader: ' + by + ': the book comes from the address for reading, its key kept', status === 200 && p.asked[0] === 'GET http://srv/Items/' + ID + '/File?ApiKey=k' && p.count() === 1, p.asked.join());
        const off = await reader([]);
        check('book-reader: ' + by + ': off: refused (the bug)', await off[by](BOOK) === 403);
        const same = await reader(['book-reader']), others = [['http://srv/Items/' + ID + '/Images/Primary'], ['http://srv/Items/' + ID + '/Downloads'], [BOOK, 'HEAD'], ['http://srv/x?next=/Items/1/Download']];
        for (const [url, method] of others) {
            await same[by](url, method);
        }
        check('book-reader: ' + by + ': other requests are left alone', same.asked.join() === others.map(([url, method]) => (method || 'GET') + ' ' + url).join() && same.count() === 0, same.asked.join());
    }
    const together = await reader(['book-reader', 'user-policy', 'ui-language']);
    check('book-reader: beside fixes that watch requests too', await together.byFetch(BOOK) === 200 && await together.byXhr(BOOK) === 200 && together.count() === 2 && !together.w.__webClientFixes.failed.length);
});
