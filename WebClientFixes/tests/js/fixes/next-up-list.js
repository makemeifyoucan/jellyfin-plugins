// ================================================================ next-up-list (jellyfin-web #8844)
'use strict';
const { appliedCount, checksOf, modeOf, setup, test, viewEvent, wait } = require('../shared');

const HASH = '#/list?type=nextup&serverId=s';
// Jellyfin's page of the full Next Up list (list.js 12.4: getItems 255-267, ItemsView 448-517 and play 747-768) over a
// server with `shows` shows in Next Up (TVSeriesManager.GetResult). limit: the page size; fixed: as 12.5 asks.
// open(): the page shown anew, as a list of its own; back(list): one kept, shown again. A list: shown (the items),
// paging (its text), press(button), refresh() (as after a video), played (what Play all played). asked: every address.
async function nextUp(fixes, { shows = 5, limit = 2, fixed, hash = HASH } = {}) {
    const asked = [], server = { hold: null, down: false, shows };
    // jellyfin-apiclient 1.11.0: getNextUpEpisodes (1653), and fetchWithFailover (273), which sends a request that got no
    // answer once more, with the address it had, when the server is back (server.back(), after server.lose()).
    class Client {
        getNextUpEpisodes(options) {
            const url = 'http://srv/Shows/NextUp?' + Object.keys(options).filter(k => ![null, undefined, ''].includes(options[k])).map(k => k + '=' + options[k]).join('&');
            return this.send(url).catch(e => server.lost ? server.lost.then(() => this.send(url)) : Promise.reject(e)).then(r => r.json());
        }
        send(url) { return s.w.fetch(url); }
    }
    server.lose = () => {
        server.down = true;
        server.lost = new Promise(resolve => {
            server.back = async () => {
                server.down = false;
                resolve();
                await wait(20);
                server.lost = null;
            };
        });
    };
    const s = await setup(fixes, {
        hash,
        before: w => {
            w.ApiClient = Object.assign(new Client(), w.ApiClient);
            w.fetch = async url => {
                asked.push(String(url));
                const q = new URL(url).searchParams, all = Array.from({ length: server.shows }, (_, i) => i + 1), from = +q.get('StartIndex') || 0;
                await server.hold;
                if (server.down) { throw new TypeError('Failed to fetch'); }
                return { status: 200, json: async () => ({ Items: all.slice(from, q.get('Limit') ? from + +q.get('Limit') : undefined), StartIndex: from, TotalRecordCount: q.get('EnableTotalRecordCount') === 'false' ? 0 : server.shows }) };
            };
        }
    });
    const { w, doc } = s;
    const ask = (start, count) => {
        const own = fixed ? { StartIndex: start } : { EnableTotalRecordCount: false };
        return w.ApiClient.getNextUpEpisodes(Object.assign({ Limit: count || undefined, Fields: 'DateCreated', UserId: 'u' }, own, { SortBy: 'SortName' }));
    };
    const open = async () => {
        const page = doc.createElement('div'), list = { page, played: null };
        let start = 0, loading = false;
        page.className = 'page';
        page.innerHTML = '<div class="paging"></div><button class="btnPlay"><span></span></button>';
        doc.body.appendChild(page);
        const move = to => () => {
            if (!loading && limit > 0) {
                start = to();
                list.refresh();
            }
        };
        list.refresh = () => {
            loading = true;
            return ask(start, limit).then(r => {
                const total = r.TotalRecordCount, end = limit ? Math.min(r.StartIndex + limit, total) : total;
                list.shown = r.Items.join();
                list.paging = `${total ? r.StartIndex + 1 : 0}-${end} of ${total}`;
                page.querySelector('.paging').innerHTML = limit && limit < total ? `<button class="btnPreviousPage" ${r.StartIndex ? '' : 'disabled'}><span></span></button><button class="btnNextPage" ${end >= total ? 'disabled' : ''}><span></span></button>` : '';
                page.querySelectorAll('.btnNextPage').forEach(b => b.addEventListener('click', move(() => start + limit)));
                page.querySelectorAll('.btnPreviousPage').forEach(b => b.addEventListener('click', move(() => Math.max(0, start - limit))));
            }).catch(() => {}).finally(() => { loading = false; });
        };
        page.querySelector('.btnPlay').addEventListener('click', () => ask(0, 300).then(r => { list.played = r.Items.join(); }).catch(() => {}));
        list.press = async name => {
            const button = page.querySelector('.' + name);
            if (button && !button.disabled) { button.firstChild.dispatchEvent(new w.MouseEvent('click', { bubbles: true })); }
            await wait(20);
            return !!button && !button.disabled;
        };
        viewEvent(page, 'viewbeforeshow');
        viewEvent(page, 'viewshow');
        await list.refresh();
        return list;
    };
    const back = list => { ['viewbeforeshow', 'viewshow'].forEach(name => viewEvent(list.page, name)); return list; };
    return Object.assign(s, { asked, server, ask, open, back, count: () => appliedCount(w, 'next-up-list') });
}
test('next-up-list', async check => {
    const off = await (await nextUp([])).open();
    check('next-up-list: off: the first page alone, "0-0 of 0", no next button (the bug)', off.shown === '1,2' && off.paging === '0-0 of 0' && !await off.press('btnNextPage'), off.paging);
    const s = await nextUp(['next-up-list']), list = await s.open();
    check('next-up-list: the first page says how many there are', list.shown === '1,2' && list.paging === '1-2 of 5' && s.count() === 1, list.paging);
    await list.press('btnNextPage');
    check('next-up-list: Next: the second page', list.shown === '3,4' && list.paging === '3-4 of 5', list.shown + ' ' + list.paging);
    await list.press('btnNextPage');
    check('next-up-list: ...and the last, with no page after it', list.shown === '5' && list.paging === '5-5 of 5' && !await list.press('btnNextPage'), list.shown + ' ' + list.paging);
    await list.press('btnPreviousPage');
    check('next-up-list: Previous: back a page', list.shown === '3,4', list.shown);
    await list.refresh();
    check('next-up-list: fetched again on its own (a video ended): the same page', list.shown === '3,4' && list.paging === '3-4 of 5', list.shown);
    await list.press('btnPlay');
    await list.refresh();
    check('next-up-list: Play all plays from the first, and leaves the page where it was', list.played === '1,2,3,4,5' && list.shown === '3,4', list.played + ' ' + list.shown);
});
test('next-up-list', async check => {
    const s = await nextUp(['next-up-list']), first = await s.open();
    await first.press('btnNextPage');
    const second = await s.open();
    check('next-up-list: opened anew: from the first page', second.shown === '1,2', second.shown);
    s.back(first);
    await first.refresh();
    check('next-up-list: Back to the list kept: its own page', first.shown === '3,4', first.shown);
    let release;
    s.server.hold = new Promise(r => { release = r; });
    await first.press('btnNextPage');
    await first.press('btnNextPage');
    release();
    s.server.hold = null;
    await wait(20);
    check('next-up-list: Next pressed again while the page loads: one page on, as Jellyfin takes it', first.shown === '5' && first.paging === '5-5 of 5', first.shown);
    await first.press('btnPreviousPage');
    s.server.down = true;
    await first.press('btnPreviousPage');
    s.server.down = false;
    await first.refresh();
    check('next-up-list: a page that never came (a lost connection): the list fetched again keeps to the page shown', first.shown === '3,4' && first.paging === '3-4 of 5', first.shown);
    await first.press('btnPreviousPage');
    check('next-up-list: ...and the button pressed again goes there', first.shown === '1,2', first.shown);
    await first.press('btnNextPage');
    s.server.lose();
    await first.press('btnPlay');
    await s.server.back();
    check('next-up-list: Play all sent again by the API client after a lost connection: still from the first', first.played === '1,2,3,4,5', first.played);
    await first.press('btnPreviousPage');
    s.server.lose();
    await first.press('btnNextPage');
    s.w.location.hash = '#/details?id=1';
    const details = s.doc.createElement('div');
    s.doc.body.appendChild(details);
    viewEvent(details, 'viewbeforeshow');
    await s.server.back();
    check('next-up-list: a page sent for again once the next page is there: that page, for Back', first.shown === '3,4' && first.paging === '3-4 of 5', first.shown + ' ' + first.paging);
    s.w.location.hash = HASH;
    s.back(first);
    s.w.location.hash = '#/details?id=1';
    await first.refresh();
    check('next-up-list: fetched again as a link is followed, the next page still loading: the page shown, for Back', first.shown === '3,4' && first.paging === '3-4 of 5', first.shown + ' ' + first.paging);
    const count = s.count();
    viewEvent(details, 'viewbeforeshow');
    await s.ask(0, 2);
    check('next-up-list: ...and once that page is there, left alone', s.count() === count);
    const big = await nextUp(['next-up-list'], { shows: 700, limit: 300 }), third = await big.open();
    await third.press('btnNextPage');
    big.server.lose();
    await third.press('btnPlay');
    await big.server.back();
    check('next-up-list: ...with as many a page as Play all asks for too', third.played.split(',')[0] === '1' && third.shown.split(',')[0] === '301', third.played.slice(0, 9));
    const one = await (await nextUp(['next-up-list'], { shows: 2 })).open();
    check('next-up-list: all on one page: counted right, no buttons', one.paging === '1-2 of 2' && !one.page.querySelector('.btnNextPage'), one.paging);
    const whole = await (await nextUp(['next-up-list'], { limit: 0 })).open();
    check('next-up-list: no page size: the whole list, counted right', whole.shown === '1,2,3,4,5' && whole.paging === '1-5 of 5', whole.paging);
});
test('next-up-list', async check => {
    // back-place puts a list back on a later page: Next pressed on its one button as often as it takes, then one call.
    const s = await nextUp(['next-up-list'], { shows: 9 }), list = await s.open(), next = list.page.querySelector('.btnNextPage');
    next.parentNode.replaceChild(next.cloneNode(true), next); // without Jellyfin's own hearing of it
    for (let i = 0; i < 3; i++) { list.page.querySelector('.btnNextPage').click(); }
    const answer = await s.ask(6, 2);
    check('next-up-list: Next pressed three times for one call: three pages on', answer.StartIndex === 6, answer.StartIndex);
});
test('next-up-list', async check => {
    const s = await nextUp(['next-up-list']), list = await s.open();
    // A refresh due as the button is pressed: its timer, older, runs ahead of any the press sets.
    const pressAsRefreshed = async name => {
        const pressed = list.press(name);
        list.refresh();
        await pressed;
    };
    await pressAsRefreshed('btnNextPage');
    check('next-up-list: the list fetched again by itself just as Next is pressed: one page on', list.shown === '3,4', list.shown);
    await pressAsRefreshed('btnPlay');
    check('next-up-list: ...as Play all is pressed: the page shown', list.shown === '3,4' && list.played === '1,2,3,4,5', list.shown);
    await list.press('btnNextPage');
    s.server.shows = 4;
    await list.refresh();
    check('next-up-list: the last page gone (its show watched): the page before it', list.shown === '3,4' && list.paging === '3-4 of 4', list.shown + ' ' + list.paging);
    await list.press('btnPreviousPage');
    check('next-up-list: ...and Previous goes back from there', list.shown === '1,2', list.shown);
    await list.press('btnNextPage');
    s.server.shows = 0;
    await list.refresh();
    check('next-up-list: every show gone: an empty list, asked for no more than twice', list.shown === '' && list.paging === '0-0 of 0' && s.asked.slice(-2).map(u => +/StartIndex=(\d+)/.exec(u)[1]).join() === '2,0', s.asked.slice(-2).join());
});
test('next-up-list', async check => {
    // The last page's show watched, its list fetched again: answers held one by one (hold), let go by number (go).
    const shrunk = async () => {
        const s = await nextUp(['next-up-list']), list = await s.open(), held = [], real = s.w.fetch;
        await list.press('btnNextPage');
        await list.press('btnNextPage');
        s.server.shows = 4;
        s.w.fetch = url => new Promise((resolve, reject) => { held.push(ok => (ok ? real(url).then(resolve) : reject(new TypeError('Failed to fetch')))); });
        return { s, list, held, go: async (n, ok = true) => { held[n](ok); await wait(20); }, free: () => { s.w.fetch = real; } };
    };
    const lost = await shrunk();
    lost.list.refresh();
    await lost.go(0);
    await lost.go(1, false);
    lost.free();
    await lost.list.press('btnPreviousPage');
    check('next-up-list: the last page gone, the page before it lost with the connection: Previous still goes one page back', lost.list.shown === '3,4', lost.list.shown);
    const press = await shrunk();
    press.free();
    await press.list.press('btnPreviousPage');
    const { s: gone, list: back } = press, sends = gone.w.fetch;
    gone.w.fetch = url => (/StartIndex=4/.test(url) ? sends(url) : Promise.reject(new TypeError('Failed to fetch')));
    back.page.querySelector('.btnNextPage').disabled = false; // drawn while there were five
    await back.press('btnNextPage');
    press.free();
    await back.press('btnPreviousPage');
    check('next-up-list: ...as Next was pressed for it: Previous goes back from the page still shown', back.shown === '1,2', back.shown);
    const twice = await shrunk();
    twice.list.refresh();
    twice.list.refresh();
    await twice.go(0);
    await twice.go(2);
    await twice.list.press('btnPreviousPage');
    await twice.go(3);
    await twice.go(1);
    await twice.go(4);
    twice.free();
    const shown = twice.list.shown;
    await twice.list.press('btnNextPage');
    check('next-up-list: ...a second fetch answered after a press since: the page pressed for stays', shown === '1,2' && twice.list.shown === '3,4', shown + ' ' + twice.list.shown);
});
test('next-up-list', async check => {
    for (const hash of ['#/tv?topParentId=1', '#/list?type=Series&serverId=s', '#/home']) {
        const s = await nextUp(['next-up-list'], { hash });
        await s.ask(0, 2);
        check('next-up-list: a Next Up asked for elsewhere is left alone: ' + hash, /EnableTotalRecordCount=false/.test(s.asked[0]) && !/StartIndex/.test(s.asked[0]) && s.count() === 0, s.asked[0]);
    }
    const next = await nextUp(['next-up-list']), list = await next.open(), other = Object.create(Object.getPrototypeOf(next.w.ApiClient));
    next.w.ApiClient = other;
    await list.press('btnNextPage');
    check('next-up-list: another server\'s API client, made later, is repaired too', list.shown === '3,4' && list.paging === '3-4 of 5', list.shown);
});
test('next-up-list', async check => {
    const bug = await nextUp('f=&c=next-up-list'), list = await bug.open();
    check('next-up-list check: no start and no total: told "bug", and repaired', checksOf(bug) === 'next-up-list:bug' && list.paging === '1-2 of 5', checksOf(bug));
    const fixed = await nextUp('f=&c=next-up-list', { fixed: true }), there = await fixed.open();
    await there.press('btnNextPage');
    check('next-up-list check: Jellyfin sends both: told "fixed", the fix stands down', checksOf(fixed) === 'next-up-list:fixed' && modeOf(fixed.w, 'next-up-list') === 'off' && there.shown === '3,4' && fixed.count() === 0, checksOf(fixed));
    const on = await nextUp(['next-up-list'], { fixed: true }), theirs = await on.open();
    await theirs.press('btnNextPage');
    check('next-up-list: a Jellyfin that sends both is left alone', theirs.shown === '3,4' && on.count() === 0 && on.asked.every(u => u.match(/StartIndex/g).length === 1), theirs.shown);
    const watch = await nextUp('f=&w=next-up-list'), back = await watch.open();
    check('next-up-list watch: the bug brings the fix back at once', checksOf(watch) === 'next-up-list:bug' && modeOf(watch.w, 'next-up-list') === 'fix' && back.paging === '1-2 of 5', checksOf(watch));
    const quiet = await nextUp('f=&w=next-up-list', { fixed: true });
    await quiet.open();
    check('next-up-list watch: a fixed Jellyfin: nothing told, nothing done', checksOf(quiet) === '' && modeOf(quiet.w, 'next-up-list') === 'watch' && quiet.count() === 0, checksOf(quiet));
});
