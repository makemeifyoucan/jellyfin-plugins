// ================================================================ deleted-rows (jellyfin #10700)
'use strict';
const { appliedCount, fakeRequests, setup, test, wait } = require('../shared');

const ONE = '11111111111111111111111111111111', TWO = '22222222222222222222222222222222';
const video = (type, inside) => `<div class="listItem" data-type="${type}" data-mediatype="Video" data-id="${ONE}">${inside || ''}</div>`;
const LIST = '<list></list>';
const SEASON = `<div id="listChildrenCollapsible"><div id="childrenContent">${LIST}</div></div>`; // its own page's list
const MORE = `<div class="moreFromSeasonSection"><div is="emby-scroller">${LIST}</div></div>`; // an episode's page
const PERSON = `<div id="listChildrenCollapsible"><div id="childrenContent"><div class="verticalSection" data-type="Episode">${LIST}</div></div></div>`; // itemsByName.js
// A page with an album's list as itemDetails draws it: rows in a container that can't fetch (refreshItems does nothing
// without fetchData), each with its menu button. opts.html: the list's own; opts.list(element): what else is set on it;
// opts.status: the server's answer. del(id): ApiClient.deleteItem.
// opts.around: where the page has the list, as itemDetails/index.html has it, LIST standing for the list.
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
    doc.body.innerHTML = opts.around || LIST;
    doc.querySelector('list').replaceWith(list);
    const del = async (id, url) => {
        await w.fetch(url || 'http://srv/Items/' + id, { method: 'DELETE' });
        await wait(20);
    };
    const rows = () => [...list.children].map(r => r.getAttribute('data-id')[0]).join('');
    return Object.assign(s, { list, del, rows, count: () => appliedCount(w, 'deleted-rows') });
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
    for (const [name, around] of [['on its season\'s page', SEASON], ['among the others of its season on an episode\'s page', MORE]]) {
        const episode = await album(['deleted-rows'], { html: video('Episode'), around });
        await episode.del(ONE);
        check('deleted-rows: an episode ' + name + ' goes', episode.rows() === '' && episode.count() === 1, episode.rows());
    }
    const collection = await album(['deleted-rows'], { list: l => { l.notifyRefreshNeeded = () => {}; } });
    await collection.del(ONE);
    check('deleted-rows: a collection\'s list too: after a multi-select delete nothing draws it again', collection.rows() === '2');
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
    const versions = '<div class="mediaSourceIndicator">2</div>';
    await same('an episode with another version', { html: video('Episode', versions), around: SEASON });
    await same('...among the others of its season', { html: video('Episode', versions), around: MORE });
    await same('an episode on a person\'s page, which doesn\'t say it has one', { html: video('Episode'), around: PERSON });
    await same('an episode anywhere else', { html: video('Episode') });
    await same('a film, which may have one', { html: video('Movie'), around: `<div id="childrenCollapsible"><div>${LIST}</div></div>` });
    await same('a list React draws', { list: l => { delete l.refreshItems; } });
    await same('the play queue\'s rows', { html: `<div class="listItem" data-id="${ONE}" data-playlistitemid="q1"></div>` });
    await same('the TV layout', { layout: 'layout-tv' });
});
