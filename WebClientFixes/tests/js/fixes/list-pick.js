// ================================================================ list-pick (#8419, #5374)
'use strict';
const { appliedCount, fakePm, jellyfinEvents, setup, test, wait } = require('../shared');

// jellyfin-web's play of a list's ids (v12.4 playbackmanager.js 134-158 and 2115-2161, getItems.ts): 300 items at most
// asked for, 40 ids a request, through the page's ApiClient; the items the server has, put in the ids' order; the one
// at startIndex started (past the last: play throws). server: the ids it has; wait(n): the wait of request n.
const listPage = async (fixes, server, opts = {}) => {
    const ev = jellyfinEvents(), started = [], requests = [];
    const s = await setup(fixes, { events: ev });
    const { w } = s;
    const has = new Set(server);
    const getItems = w.ApiClient.getItems = async (userId, query) => {
        const ids = query.Ids.split(','), n = requests.push(ids);
        await wait(opts.wait ? opts.wait(n) : 1);
        if (opts.fails) { throw new Error('offline'); }
        return { Items: [...new Set(ids)].filter(id => has.has(id)).reverse().map(Id => ({ Id: opts.dashes ? Id + '-' : Id })) };
    };
    const pm = fakePm(Object.assign({
        async play(o) {
            this.plays.push(o);
            let items = o.items;
            if (!items) {
                const ids = o.ids.slice(0, 300), asks = [];
                for (let i = 0; i < ids.length; i += 40) {
                    asks.push(w.ApiClient.getItems('user', { Ids: ids.slice(i, i + 40).join(',') }));
                }
                items = [].concat(...(await Promise.all(asks)).map(r => r.Items));
                items.sort((a, b) => o.ids.indexOf(a.Id) - o.ids.indexOf(b.Id));
            }
            const start = o.startIndex || 0;
            for (let i = 0; i < start; i++) {
                if (!items[i]) { throw new TypeError('Cannot read properties of undefined (reading \'length\')'); }
            }
            const at = items[start] ? start : 0;
            started.push(items[at].Id);
            return { items, at };
        }
    }, opts.pm));
    w.Events.on(pm, 'playbackstart', () => {});
    const pick = (ids, startIndex) => pm.play({ ids, serverId: 'srv', startIndex }).catch(e => String(e));
    return Object.assign(s, { pm, pick, started, requests, untouched: () => w.ApiClient.getItems === getItems });
};
const listIds = n => Array.from({ length: n }, (_, i) => 's' + (i + 1));
test('list-pick', async check => {
    const ids = listIds(10), t = await listPage(['list-pick'], ids.filter(id => !['s2', 's4', 's9'].includes(id))), { w, started } = t;
    await t.pick(ids, 5);
    check('list-pick: two rows before the picked one gone from the server: the picked one starts', started[0] === 's6', started.join());
    check('list-pick: ...counted once, and ApiClient left as it was', appliedCount(w, 'list-pick') === 1 && t.untouched(), String(appliedCount(w, 'list-pick')));
    check('list-pick: ...with no request but play\'s own', t.requests.length === 1, String(t.requests.length));
    await t.pick(ids, 3);
    check('list-pick: the picked row itself gone: the next one still there starts', started[1] === 's5', started.join());
    await t.pick(ids.slice(0, 9), 8);
    check('list-pick: ...and with none after it, the last one there', started[2] === 's8', started.join());
    const before = appliedCount(w, 'list-pick');
    await t.pick(ids, 0);
    await t.pick(ids.slice(4), 2);
    check('list-pick: nothing gone before the pick: as Jellyfin has it, not counted', started.slice(3).join() === 's1,s7' && appliedCount(w, 'list-pick') === before, started.join());
});
test('list-pick', async check => {
    // More than one request (40 ids each), the first answered last.
    const ids = listIds(120), t = await listPage(['list-pick'], ids.filter(id => !['s3', 's50', 's110'].includes(id)), { wait: n => 40 - n * 10 });
    await t.pick(ids, 99);
    check('list-pick: gone rows in several requests, answered in any order: the picked one starts', t.started[0] === 's100' && t.requests.length === 3, t.started + ' ' + t.requests.length);
});
test('list-pick', async check => {
    const ids = listIds(1000), t = await listPage(['list-pick'], ids), { pm, started } = t;
    await t.pick(ids, 700);
    check('list-pick: a pick past the 300th starts', started[0] === 's701', started.join());
    const asked = pm.plays[0].ids;
    check('list-pick: ...with 50 before it and the rest after, 300 asked for as Jellyfin does', asked.length === 300 && asked[0] === 's651' && asked[299] === 's950', asked[0] + ' ' + asked.length);
    await t.pick(ids, 995);
    check('list-pick: near the end: the last 300', started[1] === 's996' && pm.plays[1].ids[0] === 's701' && pm.plays[1].ids.length === 300, started.join());
    await t.pick(ids, 120);
    await t.pick(ids, 299);
    check('list-pick: a pick up to the 300th: the first 300, whichever is picked, as Jellyfin has it (so Repeat is kept: repeat-mode)', started.slice(2).join() === 's121,s300' &&
        pm.plays.slice(2).every(o => o.ids.slice(0, 300).join() === ids.slice(0, 300).join()), started.join());
    check('list-pick: the page\'s own list is left as it was', ids.length === 1000 && ids[0] === 's1');
});
test('list-pick', async check => {
    const ids = listIds(400), t = await listPage(['list-pick'], ids.filter(id => id !== 's320'));
    await t.pick(ids, 349);
    check('list-pick: past the 300th and a row gone before it: the picked one starts', t.started[0] === 's350', t.started.join());
    const edge = await listPage(['list-pick'], ids.filter(id => id !== 's300'));
    await edge.pick(ids, 299);
    check('list-pick: the 300th picked and gone, the last asked for: the one before it starts', edge.started[0] === 's299', edge.started.join());
});
test('list-pick', async check => {
    // The same song twice in a list (a playlist another device plays here): the server answers it once.
    const t = await listPage(['list-pick'], ['a', 'b', 'c']);
    await t.pick(['a', 'b', 'c', 'a'], 3);
    await t.pick(['a', 'b', 'a', 'c'], 2);
    await t.pick(['a', 'b', 'a', 'c'], 3);
    await t.pick(['x', 'a', 'x', 'c'], 2);
    check('list-pick: a list with the same song twice: the picked one starts, or, gone itself, the next after it', t.started.join() === 'a,a,c,c', t.started.join());
});
test('list-pick', async check => {
    const ids = listIds(10), t = await listPage(['list-pick'], ids.slice(1)), { pm } = t;
    const items = ids.map(Id => ({ Id })), options = { items, startIndex: 3 };
    await pm.play(options);
    pm.syncPlayEnabled = true;
    await t.pick(ids, 5);
    check('list-pick: a list played as items with no row clicked, and a SyncPlay group: left alone', pm.plays[0] === options && t.started[0] === 's4' && t.started[1] === 's7', t.started.join());
    pm.syncPlayEnabled = false;
    pm.getCurrentPlayer = () => ({ isLocalPlayer: false });
    const long = listIds(400);
    await t.pick(long, 350);
    check('list-pick: another device\'s player gets the list as it is', pm.plays[2].ids === long && pm.plays[2].startIndex === 350);
    check('list-pick: ...none of them counted', !appliedCount(t.w, 'list-pick'));
});
test('list-pick', async check => {
    const ids = listIds(10);
    const failing = await listPage(['list-pick'], ids, { fails: true });
    const said = await failing.pick(ids, 5);
    check('list-pick: the server out of reach: play fails as it does without the fix', /offline/.test(said) && failing.untouched(), said);
    const other = await listPage(['list-pick'], ids.slice(1), { dashes: true });
    await other.pick(ids, 5);
    check('list-pick: ids the server writes another way: the place is left as it was', other.pm.plays[0].startIndex === 5 && !appliedCount(other.w, 'list-pick'));
    const bare = await listPage(['list-pick'], ids);
    delete bare.w.ApiClient.getItems;
    const answer = await bare.pick(ids, 5);
    check('list-pick: an ApiClient without getItems: play runs all the same', bare.pm.plays.length === 1, answer);
    const off = await listPage([], ids.slice(1));
    await off.pick(ids, 5);
    check('list-pick: off: the item after the picked one starts (the bug the fix is for)', off.started[0] === 's7' && !off.pm.play.__wcfListPick, off.started.join());
});

// A list its page fetches anew at the pick, shown with the rows `shown` (jellyfin-web v12.4 shortcuts.js 20-58: the row's
// place, then the list's fetchData, then play's items). fetched: a list's answers to come, each [ids, its wait].
const shownList = async (fixes, shown, ...fetched) => {
    const t = await listPage(fixes, []), { w, pm } = t, doc = w.document;
    doc.body.insertAdjacentHTML('beforeend', '<div class="itemsContainer">' + shown.map(id => '<div class="listItem itemAction" data-id="' + id + '"><button data-id="' + id + '"></button></div>').join('') +
        '</div><div class="dialogContainer"><button class="choice"></button></div><p></p>');
    const list = doc.querySelector('.itemsContainer');
    list.fetchData = async () => { const [ids, ms] = fetched.shift(); await wait(ms || 1); return { Items: ids.map(Id => ({ Id })) }; };
    const click = (el, type = 'click') => el.dispatchEvent(new w.MouseEvent(type, { bubbles: true }));
    const from = async (row, queue) => {
        const startIndex = [...row.parentNode.querySelectorAll('.listItem[data-id]')].indexOf(row), result = await list.fetchData(queue ? { StartIndex: startIndex } : {});
        if (!queue) { await pm.play(t.options = { items: result.Items, startIndex }); }
    };
    return Object.assign(t, {
        list, click, from, elsewhere: () => click(doc.querySelector('p')),
        clicked: n => { click(list.children[n]); return from(list.children[n]); },
        menu: n => { click(list.children[n], 'contextmenu'); click(doc.querySelector('.choice')); return from(list.children[n]); },
        asItCame: () => pm.plays.at(-1) === t.options && !appliedCount(w, 'list-pick')
    });
};
const ABC = ['a', 'b', 'c', 'd', 'e'];
test('list-pick', async check => {
    const off = await shownList([], ABC, [['a', 'c', 'd', 'e']]);
    await off.clicked(2);
    check('list-pick: off: an item gone from a playlist elsewhere: the one after the picked one starts (the bug)', off.started[0] === 'd', off.started.join());
    for (const [what, now, n, starts, how = 'clicked'] of [
        ['an item before it gone', ['a', 'c', 'd', 'e'], 2, 'c'], ['one added before it', ['x', 'a', 'b', 'c', 'd', 'e'], 2, 'c'], ['another moved to the start', ['e', 'a', 'b', 'c', 'd'], 2, 'c'],
        ['one added before the first', ['x', 'a', 'b', 'c', 'd', 'e'], 0, 'a'], ['the last one, one before it gone', ['b', 'c', 'd', 'e'], 4, 'e'],
        ['gone itself: the next one still there', ['a', 'b', 'e'], 2, 'e'], ['gone with all after it: the last', ['a', 'b'], 2, 'b'], ['from its menu', ['a', 'c', 'd', 'e'], 2, 'c', 'menu']
    ]) {
        const t = await shownList(['list-pick'], ABC, [now]);
        await t[how](n);
        check('list-pick: a list changed since it was shown, ' + what + ': ' + starts + ' starts', t.started[0] === starts && appliedCount(t.w, 'list-pick') === 1 && t.options.startIndex === n && !t.w.__webClientFixes.failed.length, t.started + ' ' + t.w.__webClientFixes.failed);
    }
    const copy = await shownList(['list-pick'], ['a', 'b', 'c', 'b', 'd'], [['b', 'c', 'b', 'd']]);
    await copy.clicked(3);
    check('list-pick: ...the second copy of an item picked: that copy starts', copy.pm.plays[0].startIndex === 2, String(copy.pm.plays[0].startIndex));
    const same = await shownList(['list-pick'], ABC, [ABC]);
    await same.clicked(2);
    check('list-pick: the list as it was shown: play as it came', same.asItCame(), same.started.join());
});
test('list-pick', async check => {
    // On a slow connection: what happens while the list is fetched for the pick.
    const gone = ['a', 'c', 'd', 'e'], t = await shownList(['list-pick'], ABC, [gone, 60], [gone, 120]), first = t.clicked(2);
    await wait(20);
    await Promise.all([first, t.clicked(3)]);
    check('list-pick: two rows picked while their lists load: each pick plays its own', t.started.join() === 'c,d', t.started.join());
    const away = await shownList(['list-pick'], ABC, [gone, 60]), pick = away.clicked(2);
    away.elsewhere();
    away.list.textContent = ''; // and the page draws it anew
    await pick;
    check('list-pick: a click elsewhere, and the list drawn anew, while it loads: the picked one starts', away.started[0] === 'c', away.started.join());
    const again = await shownList(['list-pick'], ABC, [ABC], [gone], [gone]);
    await again.clicked(2);
    await again.from(again.list.children[2], true); // Queue all from here
    const { Items } = await again.list.fetchData(); // the page's own refresh
    await again.pm.play(again.options = { items: Items, startIndex: 2 });
    check('list-pick: items fetched for anything but a pick: play as it came', again.asItCame(), again.started.join());
    for (const change of [pm => { pm.syncPlayEnabled = true; }, pm => { pm.getCurrentPlayer = () => ({ isLocalPlayer: false }); }]) {
        const far = await shownList(['list-pick'], ABC, [gone]);
        change(far.pm);
        await far.clicked(2);
        check('list-pick: for a SyncPlay group, or another device\'s player: play as it came', far.asItCame(), far.started.join());
    }
    check('list-pick: the list\'s fetchData is stepped into once, however many clicks', again.list.fetchData.__wcfChain.links === 1, String(again.list.fetchData.__wcfChain.links));
});
