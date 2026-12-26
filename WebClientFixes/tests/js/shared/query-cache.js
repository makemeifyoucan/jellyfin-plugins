// ================================================================ shared: the query cache and React
'use strict';
const fs = require('fs');
const path = require('path');

// TanStack Query's query-core as jellyfin-web has it: 5.91.2 (jellyfin-web 12.4), or with master 5.104.5 (jellyfin-web
// master, whose QueryClient has query). One copy for each page w: in the browser it shares the page's clock, timers and
// window with this script, so its modules run with w's Date, timers and window (a browser's: gcTime counts, focus is
// watched); the objects it makes are this file's, as the keys and answers the tests hand it are. renamed: a TanStack
// whose methods the script doesn't know (defaultQueryOptions, and the observer's getOptimisticResult and getCurrentQuery,
// under other names: RENAMED).
const QUERY_CORE = {}, pageCores = new WeakMap(), coreDirs = ['@tanstack/query-core', 'query-core-master'].map(name => {
    try { return path.dirname(require.resolve(name)); } catch (e) { throw new Error(name + ' is missing: run npm ci at the repository root (node_modules predates package.json)'); }
});
const RENAMED = { defaultQueryOptions: 'optionsOf', getOptimisticResult: 'optimisticResult', getCurrentQuery: 'currentQuery' };
const RENAMED_NAMES = new RegExp('\\b(' + Object.keys(RENAMED).join('|') + ')\\b', 'g');
function queryCore(w, master, renamed) {
    const dir = coreDirs[master ? 1 : 0], copy = dir + (renamed ? ' renamed' : '');
    const cores = pageCores.get(w) || pageCores.set(w, {}).get(w);
    if (cores[copy]) { return cores[copy]; }
    const compiled = QUERY_CORE[copy] || (QUERY_CORE[copy] = {}), loaded = {};
    const source = file => { const text = fs.readFileSync(path.join(dir, file), 'utf8'); return renamed ? text.replace(RENAMED_NAMES, name => RENAMED[name]) : text; };
    const page = [w, w, w.Date, (fn, ms) => w.setTimeout(fn, ms), id => w.clearTimeout(id), (fn, ms) => w.setInterval(fn, ms), id => w.clearInterval(id)];
    const load = file => {
        if (!loaded[file]) {
            loaded[file] = { exports: {} };
            compiled[file] = compiled[file] || new Function('exports', 'require', 'module', 'window', 'globalThis', 'Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', source(file));
            compiled[file](loaded[file].exports, name => load(path.basename(name)), loaded[file], ...page);
        }
        return loaded[file].exports;
    };
    return (cores[copy] = load('index.cjs'));
}
// jellyfin-web's QueryClient (utils/query/queryClient.ts) on page w, mounted as its provider mounts it: queries kept a
// day (gcTime) and fresh a minute (staleTime), queries and mutations run with or without a connection, queries retried
// twice unless refused with a 401, which its QueryCache's onError answers with cancelQueries and setQueryData(key, null)
// (a throw there only warned of). fetched: the keys of the fetches answered (its QueryCache's onSuccess, which
// jellyfin-web's has none of); invalidations: what invalidateQueries was called with (by Jellyfin, or by a fix through
// the client's own). opts.master: master's query-core; opts.renamed: queryCore's renamed copy; opts.queries: more
// default query options; opts.unauthorized(client, key): what a Jellyfin with another onError does at a 401.
const coreOf = new WeakMap(); // a client's query-core
function jellyfinQueries(w, opts = {}) {
    const core = queryCore(w, opts.master, opts.renamed), { QueryCache, QueryClient } = core;
    const status = e => e && ((e.response && e.response.status) || e.status || e.statusCode), fetched = [];
    const queryCache = new QueryCache({
        onSuccess(data, { queryKey }) { fetched.push(queryKey); },
        onError(error, { queryKey }) {
            if (status(error) !== 401) { return; }
            if (opts.unauthorized) { opts.unauthorized(client, queryKey); return; }
            try {
                void client.cancelQueries({ queryKey });
                client.setQueryData(queryKey, null);
            } catch (e) {
                w.console.warn('[QueryCache] failed to remove unauthorized data', e);
            }
        }
    });
    const client = new QueryClient({
        queryCache,
        defaultOptions: {
            mutations: { networkMode: 'always' },
            queries: Object.assign({ gcTime: 86400000, networkMode: 'always', staleTime: 60000, retry: (n, e) => status(e) !== 401 && n < 2 }, opts.queries)
        }
    });
    client.mount();
    coreOf.set(client, core);
    const invalidations = [], invalidate = client.invalidateQueries;
    return Object.assign(client, { fetched, invalidations, invalidateQueries(filters) { invalidations.push(filters || {}); return invalidate.apply(this, arguments); } });
}
// A useQuery with these options mounting on client (useBaseQuery): its observer subscribed, which watches the query and
// fetches it if it has no answer or a stale one. Returns the unmount.
const mountQuery = (client, options) => new (coreOf.get(client).QueryObserver)(client, options).subscribe(() => {});
// The persister restoring saved queries ({ queryKey, state }) into client (PersistQueryClientProvider: hydrate). Each
// goes in as the persister saved it: with its key's hash, which hydrate looks the cache up by (without it a query
// already in the cache keeps its own state and the saved one is dropped), and with a whole state, the counts a test
// leaves out filled as dehydrate writes them for one answer (left out, they come back NaN after the next fetch).
const SAVED_STATE = { dataUpdateCount: 1, error: null, errorUpdateCount: 0, errorUpdatedAt: 0, fetchFailureCount: 0, fetchFailureReason: null, fetchMeta: null, fetchStatus: 'idle', isInvalidated: false };
// The client's cache refusing the lookups a fix's own invalidate makes (a predicate or an exact key; the fixes' other
// lookups take a key alone), so that invalidate throws.
function refuseInvalidate(client) {
    const cache = client.getQueryCache(), findAll = cache.findAll;
    cache.findAll = function (filters) {
        if (filters && (filters.predicate || filters.exact)) { throw new Error('no invalidate'); }
        return findAll.apply(this, arguments);
    };
}
function restoreQueries(client, saved) {
    const { hashKey, hydrate } = coreOf.get(client);
    hydrate(client, { queries: saved.map(d => Object.assign({ queryHash: hashKey(d.queryKey) }, d, { state: Object.assign({}, SAVED_STATE, d.state) })) });
}
// A component's useQuery on client (useBaseQuery), each render(options) a render of it: the first makes its observer
// (useState), each asks it for the result to show (getOptimisticResult, which builds that render's query); the effects
// after it subscribe (once: useSyncExternalStore) and move the observer onto that query (setOptions: observerRemoved
// from the one before, observerAdded, its fetch if stale and enabled); and the component renders again (rerender)
// when the observer's result is no longer the one it showed, which the observer tells only when a part of the result
// the component read changed (trackResult). The methods under whichever names the client's copy has.
function queryHook(client, rerender) {
    const core = coreOf.get(client);
    let observer = null, shown = null;
    const changed = () => { if (observer.getCurrentResult() !== shown) { rerender(); } };
    return {
        observer: () => observer,
        render(options) {
            const o = (client.defaultQueryOptions || client.optionsOf).call(client, options), first = !observer;
            o._optimisticResults = 'optimistic';
            observer = observer || new core.QueryObserver(client, o);
            const result = (observer.getOptimisticResult || observer.optimisticResult).call(observer, o);
            shown = observer.getCurrentResult();
            if (first) { observer.subscribe(core.notifyManager.batchCalls(changed)); observer.updateResult(); }
            observer.setOptions(o);
            return observer.trackResult(result);
        }
    };
}

// React 18's createRoot: the container gets __reactContainer$<random> pointing at the root fiber it was made with. A
// render builds the tree on that fiber's alternate and swaps it in as its FiberRoot's current (stateNode.current), so
// after the first render the container's own fiber is empty. The provider at the top of jellyfin-web's tree has the
// query client as its `client` prop. Rendering also changes the DOM.
function renderReact(w, client) {
    const root = w.document.getElementById('reactRoot');
    const fiberRoot = {};
    const made = { memoizedProps: null, child: null, stateNode: fiberRoot };
    fiberRoot.current = { memoizedProps: null, stateNode: fiberRoot, child: { memoizedProps: { children: {} }, child: { memoizedProps: { client, persistOptions: {} }, child: null } } };
    root['__reactContainer$' + 'k3x9'] = made;
    root.appendChild(w.document.createElement('div'));
}

module.exports = { coreOf, jellyfinQueries, mountQuery, refuseInvalidate, restoreQueries, queryHook, renderReact };
