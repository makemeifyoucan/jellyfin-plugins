// ================================================================ deleted-rows (jellyfin #10700)
'use strict';
const { appliedCount, checksOf, fakeRequests, modeOf, setup, test, wait } = require('../shared');

const ONE = '11111111111111111111111111111111', TWO = '22222222222222222222222222222222';
// A page with an album's list as itemDetails draws it: rows in a container that can't fetch (refreshItems does nothing
// without fetchData), each with its menu button. opts.html: the list's own; opts.list(element): what else is set on it;
// opts.fixed: a Jellyfin that draws the list again; opts.status: the server's answer. del(id): ApiClient.deleteItem.
const album = async (fixes, opts = {}) => {
    const s = await setup(fixes, {
        hash: '#/details?id=album',
        before: w => {
            fakeRequests(w, () => ({ status: opts.status || 204 }));
            w.document.documentElement.classList.add(opts.layout || 'layout-desktop');
        }
    });
    const { w, doc } = s, list = doc.createElement('div');
    list.className = 'itemsContainer';
    list.refreshItems = () => Promise.resolve();
    list.innerHTML = opts.html || [ONE, TWO].map(id => `<div class="listItem" data-id="${id}"><button data-id="${id}"></button></div>`).join('');
    if (opts.list) { opts.list(list); }
    doc.body.appendChild(list);
    const del = async (id, url) => {
        await w.fetch(url || 'http://srv/Items/' + id, { method: 'DELETE' });
        if (opts.fixed) { list.querySelector(`.listItem[data-id="${id}"]`).remove(); }
        await wait(20);
    };
    const rows = () => [...list.children].map(r => r.getAttribute('data-id')[0]).join('');
    return Object.assign(s, { list, del, rows, look: () => wait(3100), count: () => appliedCount(w, 'deleted-rows') });
};
test('deleted-rows', async check => {
    const a = await album(['deleted-rows']);
    await a.del(ONE);
    check('deleted-rows: a deleted item\'s row goes, the others stay', a.rows() === '2' && a.count() === 1, a.rows());
    await a.del(ONE);
    check('deleted-rows: an item on no list counts for nothing', a.rows() === '2' && a.count() === 1);
    const off = await album([]);
    await off.del(ONE);
    check('deleted-rows: off: the row stays (the bug)', off.rows() === '12');
    const dashed = await album(['deleted-rows']);
    await dashed.del(ONE, 'http://srv/Items/11111111-1111-1111-1111-111111111111?x=1');
    check('deleted-rows: the id with dashes is the same item', dashed.rows() === '2');
    const card = await album(['deleted-rows'], { html: `<div class="card" data-id="${ONE}"></div>` });
    await card.del(ONE);
    check('deleted-rows: a card goes too', card.rows() === '');
});
test('deleted-rows', async check => {
    const same = async (name, opts, url) => {
        const a = await album(['deleted-rows'], opts), before = a.rows();
        await a.del(ONE, url);
        check('deleted-rows: left alone: ' + name, a.rows() === before && a.count() === 0, a.rows());
    };
    await same('a delete the server refused', { status: 401 });
    await same('something of the item deleted, not it', {}, 'http://srv/Items/' + ONE + '/Images/Primary');
    await same('a list Jellyfin can refresh', { list: l => { l.fetchData = () => Promise.resolve([]); } });
    await same('a list React draws', { list: l => { delete l.refreshItems; } });
    await same('the play queue\'s rows', { html: `<div class="listItem" data-id="${ONE}" data-playlistitemid="q1"></div>` });
    await same('the TV layout', { layout: 'layout-tv' });
});
test('deleted-rows', async check => {
    const bug = await album('c=deleted-rows');
    await bug.del(ONE);
    check('deleted-rows check: Jellyfin is given a while first', bug.rows() === '12' && checksOf(bug) === '');
    await bug.look();
    check('deleted-rows check: a row still there is the bug, and goes', checksOf(bug) === 'deleted-rows:bug' && bug.rows() === '2' && bug.count() === 1, checksOf(bug));
    const clean = await album('c=deleted-rows', { fixed: true });
    await clean.del(ONE);
    await clean.look();
    check('deleted-rows check: a row Jellyfin takes out itself is a clean pass', checksOf(clean) === 'deleted-rows:clean' && clean.count() === 0, checksOf(clean));
    const left = await album('c=deleted-rows');
    await left.del(ONE);
    left.w.location.hash = '#/home';
    left.list.remove();
    await left.look();
    check('deleted-rows check: a page left meanwhile tells nothing', checksOf(left) === '', checksOf(left));
    const watch = await album('w=deleted-rows');
    await watch.del(ONE);
    await watch.look();
    check('deleted-rows watch: the bug reported, the row taken out, and the fix on from then', checksOf(watch) === 'deleted-rows:bug' && modeOf(watch.w, 'deleted-rows') === 'fix' && watch.rows() === '2', checksOf(watch));
});
