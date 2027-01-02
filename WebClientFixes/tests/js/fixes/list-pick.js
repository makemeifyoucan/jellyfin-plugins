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
    check('list-pick: a list with the same song twice: the picked one starts', t.started.join() === 'a,a,c', t.started.join());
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

test('list-pick', async check => {
    // A list its page fetches anew at the pick (shortcuts.js v12.4 21-58: every row's place, then play's items): shown with the
    // rows `shown`, holding `now` by the pick of row n. How: clicked, or 'menu': its menu opened, then a choice there.
    const again = async (fixes, shown, now, n, how) => {
        const t = await listPage(fixes, []), { w, pm } = t, doc = w.document;
        doc.body.insertAdjacentHTML('beforeend', '<div class="itemsContainer">' + shown.map(id => '<div class="listItem itemAction" data-id="' + id + '"><button data-id="' + id + '"></button></div>').join('') +
            '</div><div class="dialogContainer"><button class="choice"></button></div><p></p>');
        const list = doc.querySelector('.itemsContainer'), row = list.children[n];
        if (how !== 'noFetch') { list.fetchData = () => {}; }
        const click = (el, type = 'click') => el.dispatchEvent(new w.MouseEvent(type, { bubbles: true }));
        click(row, how === 'menu' ? 'contextmenu' : 'click');
        if (how === 'menu') { click(doc.querySelector('.choice')); }
        if (how === 'elsewhere') { click(doc.querySelector('p')); }
        if (how === 'redrawn') { list.textContent = ''; }
        const options = { items: now.map(Id => ({ Id })), startIndex: how === 'another' ? n + 1 : n };
        await pm.play(options);
        return Object.assign(t, { at: pm.plays[0].startIndex, same: pm.plays[0] === options, options });
    };
    const ABC = ['a', 'b', 'c', 'd', 'e'], on = ['list-pick'];
    const off = await again([], ABC, ['a', 'c', 'd', 'e'], 2);
    check('list-pick: off: an item gone from a playlist elsewhere: the one after the picked one starts (the bug)', off.started[0] === 'd', off.started.join());
    for (const [what, now, n, starts, how] of [
        ['an item before it gone', ['a', 'c', 'd', 'e'], 2, 'c'], ['one added before it', ['x', 'a', 'b', 'c', 'd', 'e'], 2, 'c'], ['another moved to the start', ['e', 'a', 'b', 'c', 'd'], 2, 'c'],
        ['one added before the first', ['x', 'a', 'b', 'c', 'd', 'e'], 0, 'a'], ['the last one, one before it gone', ['b', 'c', 'd', 'e'], 4, 'e'],
        ['gone itself: the next one still there', ['a', 'b', 'e'], 2, 'e'], ['gone with all after it: the last', ['a', 'b'], 2, 'b'],
        ['from its menu', ['a', 'c', 'd', 'e'], 2, 'c', 'menu'], ['the page drawn anew since', ['a', 'c', 'd', 'e'], 2, 'c', 'redrawn']
    ]) {
        const t = await again(on, ABC, now, n, how);
        check('list-pick: a list changed since it was shown, ' + what + ': ' + starts + ' starts', t.started[0] === starts && appliedCount(t.w, 'list-pick') === 1 && !t.same && t.options.startIndex === n && !t.w.__webClientFixes.failed.length, t.started + ' ' + t.w.__webClientFixes.failed);
    }
    const copy = await again(on, ['a', 'b', 'c', 'b', 'd'], ['b', 'c', 'b', 'd'], 3);
    check('list-pick: ...the second copy of an item picked: that copy starts', copy.at === 2, String(copy.at));
    for (const [what, now, n, how] of [['the list as it was shown', ABC, 2], ['a click elsewhere since', ['a', 'c', 'd', 'e'], 2, 'elsewhere'], ['a play from another place', ['x', 'a', 'b', 'c', 'd', 'e'], 2, 'another'],
        ['a list its page doesn\'t fetch anew', ['a', 'c', 'd', 'e'], 2, 'noFetch']]) {
        const t = await again(on, ABC, now, n, how);
        check('list-pick: ' + what + ': play as it came', t.same && !appliedCount(t.w, 'list-pick'), t.started.join());
    }
});
