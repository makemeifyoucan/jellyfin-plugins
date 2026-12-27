// ================================================================ fixture: the library page
'use strict';
const { until, wait } = require('./run');
const { jellyfinEvents, setup } = require('./page');
const { coreOf, jellyfinQueries, queryHook, renderReact, restoreQueries } = require('./query-cache');

// jellyfin-web's query cache (jellyfinQueries) as the modern library page uses it, LibraryProvider's useQuery
// rendering on it (queryHook).
// The modern library page (12.x): LibraryProvider (useLibrary.tsx), mounted once for the modern app, with one query
// observer (useGetItemsViewByType) for the view shown and its settings in localStorage under '<view type> - <library
// id>' (usehooks-ts' useLocalStorage; 'movies - null' off the library pages; '<view type> - livetv' at an opts.hash
// with collectionType=livetv, Live TV from the menu). The page loads on the home screen (the
// view type undefined, the query disabled), or with opts.start ([id, type]) on that view (the observer mounting
// there: a reload). go(id, type): to a library's view (go(): the home screen). The first render after the key changed
// has the settings of the page before (useLocalStorage reads the new key's in an effect; opts.readsAtOnce: a Jellyfin
// that reads them in that render): it asks the cache for that query (getOptimisticResult) and useQuery's effect moves
// the observer onto it; then the saved settings (or the defaults) come and it renders again. sort(changes): the
// view's settings changed (the sort menu, the pager), saved and rendered. step(fn): fn, then a moment. Each step
// starts shows (what each render of a library view showed: the item ids, played ones marked *, or 'spinner') and
// fetches ('X SortName', 'X Random page 2', as asked) afresh. The server: the items a..f by name, f..a by date added,
// a new shuffle at each Random fetch. userData(list): a UserDataChanged message for u1, to this script's handlers
// (subscribed through apiClient.subscribe as it found the query cache) and then Jellyfin's QueryClientEventHandler,
// which marks ['User', id, 'Items'] stale (opts.skipRandom: a Jellyfin whose handler leaves Random views alone), as
// it does at REFRESH_NEEDED (refresh); handlers: those subscribed, in order. opts.jellyfinStatic: a Jellyfin whose
// library query has a staleTime 'static' of its own when sorted by Random. opts.saved: view settings saved before
// the page loaded. opts.late: the observer mounting before the script finds the query cache (React running its
// effects in the task that filled #reactRoot). restore(id, type, settings, ids, ago): an answer saved before the
// page loaded (ago ms before now), restored by the persister. cancelled(): the views whose fetch was cancelled (its
// signal aborted, as the last observer leaving a fetch aborts it). opts.renamed: a TanStack whose methods the script
// doesn't know (jellyfinQueries' renamed); jellyfins: the observer's and the cache's methods as TanStack has them.
const LIBRARY_ITEMS = ['a', 'b', 'c', 'd', 'e', 'f'];
const viewDefaults = () => ({ SortBy: ['SortName'], SortOrder: 'Ascending', StartIndex: 0, ViewMode: 'Grid' });
const byDate = Object.assign(viewDefaults(), { SortBy: ['DateCreated'] });
const viewKey = (id, type, settings, itemType = ['Movie']) => ['User', 'u1', 'Items', id, 'ViewByType', type, { itemType, libraryViewSettings: settings }];
// On page w, the query cache alone, holding an answer the library page shows: all's items from settings.StartIndex on,
// size of them, for the view key (viewKey). Returns { client, items }: items, the very list the page's buttons hand over.
const cachedView = async (w, key, all, size = 100) => {
    const client = jellyfinQueries(w), start = key[6].libraryViewSettings.StartIndex;
    if (!w.document.getElementById('reactRoot')) { w.document.body.appendChild(w.document.createElement('div')).id = 'reactRoot'; }
    renderReact(w, client);
    await until(() => w.__webClientFixes.found.queryClient, 1000);
    client.setQueryData(key, { Items: all.slice(start, start + size), TotalRecordCount: all.length });
    return { client, items: client.getQueryData(key).Items };
};
const playedC = [{ ItemId: 'c', Played: true, PlaybackPositionTicks: 0, IsFavorite: false, Key: 'c' }];
async function libraryPage(fixes, opts = {}) {
    let clock = 5000000, shuffles = 0;
    const handlers = [], shows = [], fetches = [], played = {};
    const s = await setup(fixes, {
        hash: opts.hash,
        react: true,
        before: win => {
            win.Date.now = () => clock;
            win.Events = jellyfinEvents();
            win.ApiClient.subscribe = (types, fn) => { if (types.includes('UserDataChanged')) { handlers.push(fn); } return () => {}; };
            Object.keys(opts.saved || {}).forEach(k => win.localStorage.setItem(k, JSON.stringify(opts.saved[k])));
        }
    });
    const w = s.w, client = jellyfinQueries(w, { renamed: opts.renamed }), core = coreOf.get(client), cancelled = [];
    const jellyfins = { getOptimisticResult: core.QueryObserver.prototype.getOptimisticResult, build: client.getQueryCache().build };
    const items = ids => ({ Items: ids.map(i => ({ Id: i, UserData: { ItemId: i, Played: !!played[i], IsFavorite: false } })), TotalRecordCount: 6 });
    const ask = (id, settings) => {
        const by = settings.SortBy.join(',');
        let ids = by === 'DateCreated' ? LIBRARY_ITEMS.slice().reverse() : LIBRARY_ITEMS.slice();
        if (by === 'Random') {
            const n = (shuffles++ % 5) + 1;
            ids = ids.slice(n).concat(ids.slice(0, n));
        }
        fetches.push(id + ' ' + by + (settings.StartIndex ? ' page ' + (settings.StartIndex / 100 + 1) : ''));
        const answer = items(ids);
        return new Promise(r => setTimeout(() => r(answer), 1));
    };
    const storeKey = (id, type) => (type || 'movies') + ' - ' + (/[?&]collectionType=livetv(&|$)/.test(w.location.hash) ? 'livetv' : id);
    const read = (id, type) => { const v = w.localStorage.getItem(storeKey(id, type)); return v ? JSON.parse(v) : viewDefaults(); };
    const page = { id: opts.start ? opts.start[0] : null, type: opts.start ? opts.start[1] : undefined };
    let settings = read(page.id, page.type), hook = null;
    const show = r => (r.data === undefined ? 'spinner' : r.data.Items.map(i => i.Id + (i.UserData && i.UserData.Played ? '*' : '')).join(''));
    const render = next => {
        settings = next || settings;
        const id = page.id, type = page.type, these = settings;
        const queryFn = ({ signal }) => {
            signal.addEventListener('abort', () => cancelled.push(id + ' ' + these.SortBy.join(',')));
            return ask(id, these);
        };
        const o = { queryKey: viewKey(id, type, these), queryFn, refetchOnWindowFocus: false, enabled: !!type };
        if (opts.jellyfinStatic && these.SortBy.includes('Random')) { o.staleTime = 'static'; }
        const result = hook.render(o);
        if (type) { shows.push(show(result)); }
    };
    const mount = () => {
        hook = queryHook(client, () => render());
        render(settings);
    };
    if (opts.late) {
        mount();
    }
    renderReact(w, client);
    await wait(20);
    const jellyfin = () => client.invalidateQueries(opts.skipRandom
        ? { queryKey: ['User', 'u1', 'Items'], predicate: q => !JSON.stringify(q.queryKey).includes('Random') } : { queryKey: ['User', 'u1', 'Items'] });
    handlers.push(jellyfin);
    w.Events.on(w.document, 'REFRESH_NEEDED', jellyfin);
    if (!opts.late) {
        mount();
    }
    await wait(20);
    const step = async fn => { shows.length = 0; fetches.length = 0; fn(); await wait(20); };
    return Object.assign(s, {
        client, shows, fetches, step, page, handlers, jellyfins, observer: () => hook.observer(),
        go: (id = null, type = undefined) => step(() => {
            const changed = storeKey(id, type) !== storeKey(page.id, page.type);
            page.id = id;
            page.type = type;
            if (changed && !opts.readsAtOnce) { render(settings); }
            render(read(id, type));
        }),
        sort: changes => step(() => {
            const next = Object.assign({}, settings, changes);
            w.localStorage.setItem(storeKey(page.id, page.type), JSON.stringify(next));
            render(next);
        }),
        userData: list => {
            list.forEach(u => { played[u.ItemId] = u.Played; });
            const msg = { MessageType: 'UserDataChanged', Data: { UserId: 'u1', UserDataList: list } };
            handlers.slice().forEach(h => h(msg));
        },
        refresh: () => w.Events.trigger(w.document, 'REFRESH_NEEDED'),
        restore: (id, type, these, ids, ago) => restoreQueries(client, [{ queryKey: viewKey(id, type, these), state: { data: items(ids), dataUpdatedAt: clock - ago, status: 'success', isInvalidated: false } }]),
        cached: (id, type, these) => client.getQueryCache().find({ queryKey: viewKey(id, type, these) }),
        randomQueries: id => client.getQueryCache().findAll({ queryKey: ['User', 'u1', 'Items', id] }).filter(q => q.queryKey[6] && q.queryKey[6].libraryViewSettings.SortBy.includes('Random')),
        cancelled: () => cancelled,
        last: () => shows[shows.length - 1],
        tick: ms => { clock += ms; }
    });
}
// A library sorted by date added, left for the home screen and entered again: the first render asks for its items
// by name (the home screen's settings), which it showed when first entered.
const backToSorted = async p => {
    await p.go('X', 'movies');
    await p.sort({ SortBy: ['DateCreated'] });
    await p.go();
    await p.go('X', 'movies');
};

module.exports = { LIBRARY_ITEMS, viewDefaults, byDate, viewKey, cachedView, playedC, libraryPage, backToSorted };
