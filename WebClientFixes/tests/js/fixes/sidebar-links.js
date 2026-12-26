// ================================================================ sidebar-links
'use strict';
const {
    appliedCount, jellyfinQueries, queryHook, renderReact, restoreQueries, setup, test, wait
} = require('../shared');

// The dashboard's menu: PluginDrawerSection's list of plugin pages, read through useConfigurationPages (its query
// answered by server.pages) and drawn as React draws keyed children (reconcileChildrenArray): in step while the keys
// match, then by a map holding one child a key; a child the map lost stays in the page. opts.saved: the list
// the persister restores; opts.late: the client found after the menu is up.
const pluginPage = (plugin, name) => ({ Name: name, DisplayName: name, EnableInMainMenu: true, PluginId: plugin });
const ONE = [pluginPage('p1', 'One')], FOUR = ['F1', 'F2', 'F3', 'F4'].map(n => pluginPage('p4', n)), LAST = [pluginPage('p9', 'Last')];
const MENU_KEY = ['ConfigurationPages', true];
async function sidebar(fixes, pages, opts = {}) {
    const s = await setup(fixes, { react: true }), d = s.w.document, client = jellyfinQueries(s.w), server = { pages };
    if (opts.break) { opts.break(client); }
    if (opts.saved) { restoreQueries(client, [{ queryKey: MENU_KEY, state: { data: opts.saved, dataUpdatedAt: Date.now() - 70000, status: 'success' } }]); }
    if (!opts.late) { renderReact(s.w, client); await wait(0); }
    let hook, list, drawn, shown;
    const draw = data => {
        const items = (Array.isArray(data) ? data : []).map(p => ({ key: p.PluginId, name: p.Name }));
        let i = 0;
        while (i < items.length && i < drawn.length && items[i].key === drawn[i].key) { drawn[i].el.textContent = items[i].name; items[i].el = drawn[i].el; i++; }
        const rest = drawn.slice(i);
        if (i === items.length) {
            rest.forEach(c => c.el.remove());
        } else {
            const map = new Map(rest.map(c => [c.key, c]));
            items.slice(i).forEach(item => {
                const same = map.get(item.key);
                map.delete(item.key);
                item.el = same ? same.el : d.createElement('a');
                item.el.textContent = item.name;
                list.appendChild(item.el);
            });
            map.forEach(c => c.el.remove());
        }
        drawn = items;
    };
    const render = () => {
        const result = hook.render({ queryKey: MENU_KEY, queryFn: () => Promise.resolve(JSON.parse(JSON.stringify(server.pages))) });
        shown = result.data;
        draw(shown);
    };
    const open = async () => {
        hook = queryHook(client, () => render());
        list = d.createElement('ul');
        list.setAttribute('aria-labelledby', 'plugins-subheader');
        drawn = [];
        render();
        d.body.appendChild(list);
        await wait(20);
    };
    await open();
    if (opts.late) { renderReact(s.w, client); await wait(0); }
    return {
        s, client, open, close() { list.remove(); },
        data: () => shown, links: () => [...list.children].map(a => a.textContent).join(' '), count: () => appliedCount(s.w, 'sidebar-links'),
        async change(next) { server.pages = next; await client.invalidateQueries({ queryKey: ['ConfigurationPages'] }); await wait(20); }
    };
}
test('sidebar-links', async check => {
    const off = await sidebar([], [...ONE, ...FOUR, ...LAST]);
    await off.change([...FOUR, ...LAST]);
    check('sidebar-links: off: a plugin before a four-page one uninstalled: three of its links twice (as seen live)', off.links() === 'F1 F2 F3 F1 F2 F3 F4 Last', off.links());
    const on = await sidebar(['sidebar-links'], [...ONE, ...FOUR, ...LAST]);
    check('sidebar-links: the menu as the server lists it', on.links() === 'One F1 F2 F3 F4 Last' && !on.count(), on.links());
    await on.change([...FOUR, ...LAST]);
    check('sidebar-links: a plugin before a four-page one uninstalled: each link once, counted once', on.links() === 'F1 F2 F3 F4 Last' && on.count() === 1, on.links() + ' ' + on.count());
    await on.change([...ONE, ...FOUR, ...LAST]);
    check('sidebar-links: ...and installed again: each link once', on.links() === 'One F1 F2 F3 F4 Last' && on.count() === 2, on.links() + ' ' + on.count());
    await on.change([...ONE, ...LAST]);
    check('sidebar-links: the four-page plugin itself uninstalled: none of its links stay', on.links() === 'One Last' && on.count() === 3, on.links() + ' ' + on.count());
});
test('sidebar-links', async check => {
    const on = await sidebar(['sidebar-links'], [...ONE, ...FOUR, ...LAST]);
    check('sidebar-links: each page gets an id of its own, the rest of it kept', on.data().map(p => p.PluginId).join() === 'p1/One/1,p4/F1/1,p4/F2/1,p4/F3/1,p4/F4/1,p9/Last/1' && on.data()[1].DisplayName === 'F1' && on.data()[1].EnableInMainMenu === true, JSON.stringify(on.data()));
    check('sidebar-links: the cached answer stays as it came', on.client.getQueryData(MENU_KEY).map(p => p.PluginId).join() === 'p1,p4,p4,p4,p4,p9');
    const details = queryHook(on.client, () => {}), read = () => details.render({ queryKey: ['ConfigurationPages', undefined], queryFn: () => Promise.resolve(FOUR) }).data;
    read();
    await wait(20);
    check('sidebar-links: the plugin\'s own page (the whole list, matched by PluginId) reads it as it came', read().every(p => p.PluginId === 'p4'), JSON.stringify(read()));
    await on.change([...ONE, ...FOUR]);
    check('sidebar-links: a plugin after it uninstalled: right without the fix, so not counted', on.links() === 'One F1 F2 F3 F4' && !on.count(), on.links() + ' ' + on.count());
    await on.change([...ONE, ...FOUR]);
    check('sidebar-links: the same list again: not counted', on.links() === 'One F1 F2 F3 F4' && !on.count());
    on.close();
    await on.change([...FOUR]);
    await on.open();
    check('sidebar-links: a list that changed with the menu away: the menu right, not counted', on.links() === 'F1 F2 F3 F4' && !on.count(), on.links() + ' ' + on.count());
});
test('sidebar-links', async check => {
    const on = await sidebar(['sidebar-links'], [...FOUR, ...LAST], { saved: [...ONE, ...FOUR, ...LAST] });
    check('sidebar-links: a list saved before the fix, then the server\'s: each link once', on.links() === 'F1 F2 F3 F4 Last', on.links());
    const single = await sidebar(['sidebar-links'], [...ONE, pluginPage('p2', 'Two'), ...LAST]);
    await single.change([pluginPage('p2', 'Two'), ...LAST]);
    check('sidebar-links: plugins of one page each: right without the fix, so not counted', single.links() === 'Two Last' && !single.count(), single.links());
});
test('sidebar-links', async check => {
    // Jellyfin 12.4 loads both copies after an older version is installed over a newer one, and lists each page twice.
    const twice = await sidebar(['sidebar-links'], [...ONE, ...FOUR, ...FOUR, ...LAST]);
    check('sidebar-links: two copies of a plugin loaded: an id for each listing of a page', new Set(twice.data().map(p => p.PluginId)).size === 10, twice.data().map(p => p.PluginId).join());
    await twice.change([...FOUR, ...FOUR, ...LAST]);
    check('sidebar-links: ...a plugin before them uninstalled: the links as the server lists them', twice.links() === 'F1 F2 F3 F4 F1 F2 F3 F4 Last', twice.links());
});
test('sidebar-links', async check => {
    const late = await sidebar(['sidebar-links'], [...ONE, ...FOUR], { late: true });
    await late.change([...ONE, ...FOUR]);
    check('sidebar-links: the menu up before the cache is found: left as Jellyfin has it (new ids then would repeat its links)', late.links() === 'One F1 F2 F3 F4' && late.data()[1].PluginId === 'p4', late.links());
    const odd = await sidebar(['sidebar-links'], '<!DOCTYPE html>');
    check('sidebar-links: an answer that isn\'t a list: as it came', odd.data() === '<!DOCTYPE html>' && !odd.s.w.__webClientFixes.failed.length);
    const bad = await sidebar(['sidebar-links'], [...ONE, ...FOUR]), look = bad.s.w.document.querySelector;
    bad.s.w.document.querySelector = () => { throw new Error('no look'); };
    await bad.change([...FOUR]);
    bad.s.w.document.querySelector = look;
    check('sidebar-links: the fix failing as the menu reads the list: the list as it came, no error for the menu, the failure listed', bad.data().length === 4 && bad.data()[0].PluginId === 'p4' && bad.s.w.__webClientFixes.failed.join() === 'could not hook the dashboard\'s menu: no look', bad.s.w.__webClientFixes.failed.join());
    const none = await sidebar(['sidebar-links'], [...ONE, ...FOUR], { break: client => { client.setQueryDefaults = undefined; } });
    check('sidebar-links: a query client without setQueryDefaults: as Jellyfin has it, nothing failed', none.data()[1].PluginId === 'p4' && !none.s.w.__webClientFixes.failed.length);
});
