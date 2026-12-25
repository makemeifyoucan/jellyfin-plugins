// ================================================================ dashboard-pages (#8190)
'use strict';
const { appliedCount, logDetail, setup, test, throws, wait } = require('../shared');

// A browser XMLHttpRequest (responseText a getter on the prototype), read the way axios reads it
// (silentJSONParsing: text that isn't JSON comes back as text), and the dashboard menu's pagesInfo?.map(...).
const fakeXhr = win => {
    class XMLHttpRequest {
        open(method, url) { this._method = method; this._url = url; this.readyState = 1; }
        send() { this.readyState = 4; }
        get responseText() { return this._text; }
    }
    win.XMLHttpRequest = XMLHttpRequest;
};
const request = (w, url, status, text) => {
    const xhr = new w.XMLHttpRequest();
    xhr.open('GET', url, true);
    xhr._text = text;
    xhr.status = status;
    xhr.send();
    let data = xhr.responseText;
    try { data = JSON.parse(data); } catch (e) { /* axios: silent, data stays text */ }
    return data;
};
const drawer = data => { try { return { pages: data?.map(p => '/' + p.Name) }; } catch (e) { return { error: e.message }; } };
const PAGES = 'http://srv/jf/web/ConfigurationPages?enableInMainMenu=true';
test('dashboard-pages', async check => {
    const s = await setup(['dashboard-pages'], { before: fakeXhr });
    check('dashboard: a proxy\'s web page for the plugin page list: an empty list, no crash', JSON.stringify(drawer(request(s.w, PAGES, 200, '<!DOCTYPE html><html>...</html>'))) === '{"pages":[]}');
    check('dashboard: ...counted, saying what came', appliedCount(s.w, 'dashboard-pages') === 1 && /a web page \(a reverse proxy/.test(logDetail(s.w, 0)), JSON.stringify(s.w.__webClientFixes.log));
    check('dashboard: an empty answer: an empty list too', JSON.stringify(drawer(request(s.w, PAGES, 200, ''))) === '{"pages":[]}' && /an empty answer/.test(logDetail(s.w, 1)));
    check('dashboard: a real list passes untouched', JSON.stringify(drawer(request(s.w, PAGES, 200, '[{"Name":"DogEar"}]'))) === '{"pages":["/DogEar"]}' && appliedCount(s.w, 'dashboard-pages') === 2);
    check('dashboard: other requests untouched', request(s.w, 'http://srv/jf/web/index.html', 200, '<html>') === '<html>');
    check('dashboard: errors untouched (Jellyfin shows its own error)', request(s.w, PAGES, 500, 'oops') === 'oops');
});
test('dashboard-pages', async check => {
    // The fix failing as jellyfin-web reads the answer (here its status can't be read): the text as it came, nothing
    // thrown into the SDK, the failure listed.
    const s = await setup(['dashboard-pages'], { before: fakeXhr });
    const xhr = new s.w.XMLHttpRequest();
    xhr.open('GET', PAGES, true);
    xhr._text = '<!DOCTYPE html>';
    Object.defineProperty(xhr, 'status', { get() { throw new Error('no status'); } });
    xhr.send();
    let text = null;
    const threw = throws(() => { text = xhr.responseText; });
    const failed = s.w.__webClientFixes.failed;
    check('dashboard: the fix failing as the answer is read: the text as it came, nothing thrown, the failure listed', !threw && text === '<!DOCTYPE html>' && failed.includes('could not hook responseText: no status'), threw + ' ' + text + ' ' + failed.join(' | '));
});
test('dashboard-pages', async check => {
    const s = await setup([], { before: fakeXhr });
    check('dashboard: switched off: the crash Jellyfin has', /map is not a function/.test(drawer(request(s.w, PAGES, 200, '<!DOCTYPE html>')).error || ''));
});
// A small IndexedDB (async, like the real one) holding idb-keyval's store, as jellyfin-web's query persister uses it.
const fakeIdb = (saved) => {
    const dbs = {};
    if (saved !== undefined) { dbs['keyval-store'] = { keyval: new Map([['jellyfin-query-cache', saved]]) }; }
    // Its callbacks are tasks, as in a real IndexedDB. idle() gives the script 50 ms to start (or not start) reading
    // the store, then waits for every callback, however busy the other blocks keep the event loop.
    let pending = 0;
    const later = fn => { pending++; setTimeout(() => { pending--; fn(); }, 0); };
    const api = {
        dbs, opens: 0,
        async idle() { await wait(50); for (let i = 0; i < 300 && pending; i++) { await wait(10); } },
        open(name) {
            api.opens++;
            const req = {};
            later(() => {
                const fresh = !dbs[name];
                if (fresh) { dbs[name] = {}; }
                const stores = dbs[name];
                req.result = {
                    createObjectStore(n) { stores[n] = new Map(); },
                    close() { req.closed = true; },
                    transaction(n) {
                        if (!stores[n]) { throw new Error('NotFoundError'); }
                        const tx = { pending: 0 };
                        const done = () => later(() => { if (!tx.pending && tx.oncomplete) { tx.oncomplete(); } });
                        tx.objectStore = () => ({
                            get(key) { const r = {}; tx.pending++; later(() => { r.result = stores[n].get(key); tx.pending--; if (r.onsuccess) { r.onsuccess(); } done(); }); return r; },
                            put(value, key) { stores[n].set(key, JSON.parse(JSON.stringify(value))); }
                        });
                        done();
                        return tx;
                    }
                };
                if (fresh && req.onupgradeneeded) { req.onupgradeneeded(); }
                if (req.onsuccess) { req.onsuccess(); }
            });
            return req;
        }
    };
    return api;
};
test('dashboard-pages', async check => {
    const saved = { timestamp: 1, buster: '12.4', clientState: { mutations: [], queries: [
        { queryKey: ['ConfigurationPages', true], state: { data: '' } },
        { queryKey: ['Plugins'], state: { data: [{ Name: 'DogEar' }] } },
        { queryKey: ['ConfigurationPages', null], state: { data: [{ Name: 'DogEar' }] } }
    ] } };
    const idb = fakeIdb(saved);
    const s = await setup(['dashboard-pages'], { before: win => { win.indexedDB = idb; } });
    await idb.idle();
    const kept = idb.dbs['keyval-store'].keyval.get('jellyfin-query-cache').clientState.queries;
    check('dashboard: a saved plugin page list that isn\'t a list is dropped before jellyfin-web restores it', kept.length === 2 && !kept.some(q => q.state.data === ''), JSON.stringify(kept));
    check('dashboard: ...the rest of the saved data kept, and counted', kept[0].queryKey[0] === 'Plugins' && Array.isArray(kept[1].state.data) && appliedCount(s.w, 'dashboard-pages') === 1);
});
test('dashboard-pages', async check => {
    const idb = fakeIdb(undefined);
    const s = await setup(['dashboard-pages'], { before: win => { win.indexedDB = idb; } });
    await idb.idle();
    check('dashboard: nothing saved yet: the store set up as idb-keyval would, nothing else', idb.dbs['keyval-store'] && idb.dbs['keyval-store'].keyval instanceof Map && idb.dbs['keyval-store'].keyval.size === 0 && !appliedCount(s.w, 'dashboard-pages'));
});
test('dashboard-pages', async check => {
    const saved = { clientState: { queries: [{ queryKey: ['ConfigurationPages', true], state: { data: '' } }] } };
    const idb = fakeIdb(saved);
    const s = await setup([], { before: win => { win.indexedDB = idb; } });
    await idb.idle();
    check('dashboard: switched off: the saved data left alone', idb.dbs['keyval-store'].keyval.get('jellyfin-query-cache').clientState.queries.length === 1);
});
// The saved cache is looked through once a week (localStorage wcf-pages-scan: when), and at the first page load
// after one with the fix off: only an answer read while it was off can have gone into the cache unguarded.
const DAY = 86400000, badSave = () => ({ clientState: { queries: [{ queryKey: ['ConfigurationPages', true], state: { data: '' } }] } });
test('dashboard-pages', async check => {
    const idb = fakeIdb(badSave());
    const s = await setup(['dashboard-pages'], { before: win => { win.indexedDB = idb; win.localStorage.setItem('wcf-pages-scan', String(Date.now() - DAY)); } });
    await idb.idle();
    check('0.15 dashboard: looked through a day ago, the fix on since: the saved cache isn\'t opened at start-up', idb.opens === 0 && !appliedCount(s.w, 'dashboard-pages'));
});
test('dashboard-pages', async check => {
    const idb = fakeIdb({ clientState: { queries: [] } });
    const before = Date.now();
    const s = await setup(['dashboard-pages'], { before: win => { win.indexedDB = idb; } });
    await idb.idle();
    const at = Number(s.w.localStorage.getItem('wcf-pages-scan'));
    check('0.15 dashboard: never looked through on this device: looked through, and the time noted', idb.opens === 1 && at >= before && at <= Date.now(), String(at));
});
test('dashboard-pages', async check => {
    const idb = fakeIdb(badSave());
    const s = await setup(['dashboard-pages'], { before: win => { win.indexedDB = idb; win.localStorage.setItem('wcf-pages-scan', String(Date.now() - 8 * DAY)); } });
    await idb.idle();
    check('0.15 dashboard: looked through over a week ago: looked through again', idb.opens === 1 && idb.dbs['keyval-store'].keyval.get('jellyfin-query-cache').clientState.queries.length === 0 && Date.now() - Number(s.w.localStorage.getItem('wcf-pages-scan')) < 5000);
});
test('dashboard-pages', async check => {
    const s = await setup(['wake-audio'], { before: win => { win.localStorage.setItem('wcf-pages-scan', String(Date.now() - DAY)); } });
    check('0.15 dashboard: a page load with the fix off forgets the last look (the next one with it on looks again)', s.w.localStorage.getItem('wcf-pages-scan') === null);
});
test('dashboard-pages', async check => {
    const idb = fakeIdb(badSave());
    const s = await setup(['dashboard-pages'], { before: win => { win.indexedDB = idb; Object.defineProperty(win, 'localStorage', { get() { throw new Error('SecurityError'); }, configurable: true }); } });
    await idb.idle();
    check('0.15 dashboard: storage blocked: looked through at every page load, and the bad list dropped', idb.opens === 1 && appliedCount(s.w, 'dashboard-pages') === 1);
});
