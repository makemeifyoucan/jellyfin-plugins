// ================================================================ playlist-twice (#8957)
'use strict';
const { appliedCount, checksOf, modeOf, nextTwices, quiet, setup, test, wait } = require('../shared');

// A playlist's rows as the server gives them (PlaylistsController.cs v12.4 559): each entry's PlaylistItemId is its
// item's id, so the two copies of song2 carry one. nextTwices' page, playing them from the first (opts.copies:
// a Jellyfin whose queue takes copies with an id for each, as its pull request 8987 has it).
const rows = t => { const [a, b, c] = t.songs(3); return [a, b, Object.assign({}, b), c].map(i => Object.assign(i, { PlaylistItemId: i.Id })); };
const twice = async (fixes, opts = {}) => {
    const copies = pm => {
        const queue = pm._playQueueManager, setPlaylist = queue.setPlaylist;
        let n = 0;
        queue.setPlaylist = function (items) { return setPlaylist.call(this, items.map(i => Object.assign({}, i, { PlaylistItemId: 'own' + n++ }))); };
    };
    const t = await nextTwices(fixes, { made: opts.copies ? copies : undefined });
    await t.playing((opts.items || rows)(t));
    t.ids = () => t.pm._playQueueManager.getPlaylist().map(i => i.PlaylistItemId);
    t.apart = () => new Set(t.ids()).size === t.ids().length;
    t.info = t.detail;
    t.detail = () => t.info() + '; ids ' + t.ids().join() + '; playlist-twice ' + appliedCount(t.w, 'playlist-twice');
    return t;
};
const through = async t => { const places = [t.place()]; for (let i = 0; i < 4; i++) { t.next(); await t.settle(); places.push(t.place()); } return places.join(); };

test('playlist-twice', async check => {
    const off = await twice('');
    check('playlist-twice: off: after the second copy comes the second copy again (the bug)', await through(off) === '0,1,1,1,1' && !off.apart(), off.detail());
    const on = await twice('f=playlist-twice');
    check('playlist-twice: each copy has its own id, the first its own still', on.apart() && on.ids()[0] === 'song1' && on.ids()[1] === 'song2' && on.ids()[3] === 'song3' && appliedCount(on.w, 'playlist-twice') === 1, on.detail());
    check('playlist-twice: each entry plays once, in order, then Next has nothing more', await through(on) === '0,1,2,3,3' && on.loads() === 'song1,song2,song2,song3' && quiet(on), on.detail());
    const ends = await twice('f=playlist-twice');
    ends.next(); await ends.settle(); await ends.ends(); await ends.settle();
    check('playlist-twice: the first copy ending by itself goes on to the second, and that one to the song after', ends.place() === 2, ends.detail());
    await ends.ends(); await ends.settle();
    check('playlist-twice: ...and on', ends.place() === 3 && ends.loads() === 'song1,song2,song2,song3' && quiet(ends), ends.detail());
});

test('playlist-twice', async check => {
    // Items put in the queue later: Add to queue and Play next.
    const t = await twice('f=playlist-twice', { items: x => rows(x).slice(0, 2) }), queue = t.pm._playQueueManager;
    queue.queue(rows(t).slice(1, 2));
    check('playlist-twice: an item queued that the queue holds gets its own id, the one held keeps its', t.apart() && t.ids().slice(0, 2).join() === 'song1,song2' && appliedCount(t.w, 'playlist-twice') === 1, t.detail());
    queue.queueNext(rows(t).slice(0, 1));
    check('playlist-twice: one played next, a copy of the one playing: the one playing keeps its id and its place', t.apart() && t.ids()[0] === 'song1' && t.place() === 0 && t.ids().length === 4 && appliedCount(t.w, 'playlist-twice') === 2, t.detail());
    check('playlist-twice: ...and the queue plays through', await through(t) === '0,1,2,3,3' && t.loads() === 'song1,song1,song2,song2' && quiet(t), t.detail());
    const later = await twice('f=playlist-twice', { items: x => rows(x).filter((r, i) => i !== 2) });
    later.pm._playQueueManager.queueNext(rows(later).slice(3));
    check('playlist-twice: one played next, a copy of a later entry: the entry already queued keeps its id', later.apart() && later.ids()[0] === 'song1' && later.ids()[3] === 'song3' && quiet(later), later.detail());
    const plain = await twice('f=playlist-twice', { items: x => x.songs(3) });
    plain.pm._playQueueManager.queue(plain.songs(3).slice(0, 1));
    check('playlist-twice: items without an id from the server get Jellyfin\'s own: left alone', plain.apart() && !appliedCount(plain.w, 'playlist-twice') && plain.ids().every(id => /^playlistItem/.test(id)) && quiet(plain), plain.detail());
    const [same] = rows(plain);
    plain.pm._playQueueManager.setPlaylist([same, same]);
    check('playlist-twice: one object put in twice is left alone: it can hold one id only', plain.ids().join() === 'song1,song1' && !appliedCount(plain.w, 'playlist-twice') && quiet(plain), plain.detail());
    const second = await twice('f=playlist-twice', { items: x => x.songs(1) });
    second.pm.play({ items: rows(second), startIndex: 2 });
    await second.settle();
    check('playlist-twice: started from the second copy, it plays from there', second.place() === 2 && second.apart(), second.detail());
    second.next(); await second.settle();
    check('playlist-twice: ...on to the song after it', second.place() === 3 && second.loads() === 'song1,song2,song3' && quiet(second), second.detail());
    // Jellyfin keeps the order Shuffle goes back to over a new play (playqueuemanager.js v12.4 30-43 clears neither).
    const again = await twice('f=playlist-twice'), before = again.ids().join();
    again.pm.play({ items: rows(again), startIndex: 2 });
    await again.settle();
    check('playlist-twice: the same playlist played again gives each entry the id it had, so Shuffle turned off finds the place', again.apart() && again.ids().join() === before && again.place() === 2, before + ' / ' + again.detail());
    again.pm._playQueueManager.queue(rows(again).slice(1, 2));
    check('playlist-twice: ...a third copy gets an id no other has', again.apart() && again.ids().length === 5, again.detail());
    const once = await twice('f=playlist-twice', { items: x => rows(x).filter((r, i) => i !== 2) });
    check('playlist-twice: a playlist without a repeat keeps the server\'s ids', once.ids().join() === 'song1,song2,song3' && !appliedCount(once.w, 'playlist-twice'), once.detail());
});

test('playlist-twice', async check => {
    const c = await twice('f=&c=playlist-twice');
    await wait(20);
    check('playlist-twice check: entries sharing an id are the bug, and set apart', checksOf(c) === 'playlist-twice:bug' && c.apart(), c.detail());
    const clean = await twice('f=&c=playlist-twice', { copies: true });
    await wait(20);
    check('playlist-twice check: a queue that gives each copy an id: a clean pass, nothing changed', checksOf(clean) === 'playlist-twice:clean' && clean.ids().join() === 'own0,own1,own2,own3' && !appliedCount(clean.w, 'playlist-twice'), clean.detail());
    const none = await twice('f=&c=playlist-twice', { items: x => x.songs(3) });
    await wait(20);
    check('playlist-twice check: items that repeat no id tell nothing', !checksOf(none), none.detail());
    const w = await twice('f=&w=playlist-twice');
    await wait(20);
    check('playlist-twice watch: the bug reported, and the fix back on: set apart', checksOf(w) === 'playlist-twice:bug' && modeOf(w.w, 'playlist-twice') === 'fix' && w.apart() && appliedCount(w.w, 'playlist-twice') === 1, w.detail());
    const still = await twice('f=&w=playlist-twice', { items: x => x.songs(3) });
    await wait(20);
    check('playlist-twice watch: nothing repeated: nothing reported, still watching', !checksOf(still) && modeOf(still.w, 'playlist-twice') === 'watch', still.detail());
});

// The playlist's own Play: play's request for what is in it (playbackmanager.js v12.4 1856-1860 and 146-157; more: what
// else its query has), on a server whose playlist p1 holds `holds`. Its two addresses: Items?ParentId= gives each item once
// (opts.fixed: each copy), Playlists/p1/Items each copy (opts.refuses: nothing). asked: what was asked for.
const ownPlay = async (fixes, holds, more, opts = {}) => {
    const asked = [], items = ids => ids.map(Id => ({ Id, PlaylistItemId: Id }));
    const t = await setup(fixes, { before: win => {
        Object.setPrototypeOf(win.ApiClient, {
            getItems: async (user, query) => { asked.push('items'); return { Items: items(opts.fixed ? holds : [...new Set(holds)]).slice(0, query.Limit) }; },
            getUrl: (path, query) => path + '?' + new URLSearchParams(query),
            getJSON: async url => { asked.push(url); if (opts.refuses) { throw new Error('403'); } return { Items: items(holds).slice(0, +/Limit=(\d+)/.exec(url)[1]), TotalRecordCount: holds.length }; }
        });
    } });
    const w = t.w, query = Object.assign({ ParentId: 'p1', SortBy: undefined, Limit: 300, Fields: ['Chapters', 'MediaSources', 'Trickplay'], ExcludeLocationTypes: 'Virtual', EnableTotalRecordCount: false, CollapseBoxSetItems: false }, more);
    const got = (await w.ApiClient.getItems('user1', query)).Items.map(i => i.Id);
    return Object.assign(t, { asked, got, detail: () => got.slice(0, 8).join() + ' (' + got.length + '); asked ' + asked.join(' ') + '; checks ' + checksOf(t) + '; failed ' + w.__webClientFixes.failed });
};
const HELD = ['a', 'b', 'b', 'c', 'a'], sorted = list => list.slice().sort().join();

test('playlist-twice', async check => {
    const off = await ownPlay('', HELD);
    check('playlist-twice: off: the playlist\'s Play has each item once (the bug)', off.got.join() === 'a,b,c', off.detail());
    const on = await ownPlay('f=playlist-twice', HELD);
    check('playlist-twice: its Play has every copy, in order, from one request with what play asks for', on.got.join() === 'a,b,b,c,a' && on.asked.length === 1 &&
        on.asked[0] === 'http://srv/Playlists/p1/Items?UserId=user1&Fields=Chapters%2CMediaSources%2CTrickplay&Limit=300' && quiet(on), on.detail());
    const mixed = await ownPlay('f=playlist-twice', Array.from({ length: 60 }, (x, i) => 's' + (i >> 1)), { SortBy: 'Random' });
    check('playlist-twice: Shuffle has every copy, in another order', mixed.got.length === 60 && mixed.got.join() !== sorted(mixed.got) && mixed.got.slice(0, 6).join() !== 's0,s0,s1,s1,s2,s2' && quiet(mixed), mixed.detail());
    const plain = await ownPlay('f=playlist-twice', ['a', 'b']);
    check('playlist-twice: a playlist with no item twice plays as it is', plain.got.join() === 'a,b', plain.detail());
    const long = Array.from({ length: 400 }, (x, i) => 's' + (i >> 1));
    const inOrder = await ownPlay('f=playlist-twice', long), random = await ownPlay('f=playlist-twice', long, { SortBy: 'Random' });
    check('playlist-twice: 300 at most, as play asks for', inOrder.got.length === 300 && quiet(inOrder), inOrder.detail());
    check('playlist-twice: Shuffle of a longer one is the server\'s own pick from all of it', random.asked.length === 2 && random.asked[1] === 'items' && random.got.length === 200, random.detail());
    const refused = await ownPlay('f=playlist-twice', HELD, {}, { refuses: true });
    check('playlist-twice: refused there, it plays as Jellyfin has it', refused.got.join() === 'a,b,c' && quiet(refused), refused.detail());
    for (const more of [{ Filters: 'IsNotFolder' }, { Recursive: true }, { CollapseBoxSetItems: undefined }, { ParentId: undefined, Ids: 'a,b' }, { IncludeItemTypes: 'Audio' }]) {
        const other = await ownPlay('f=playlist-twice', HELD, more);
        check('playlist-twice: another request goes as it is: ' + JSON.stringify(more), other.asked.join() === 'items' && quiet(other), other.detail());
    }
});

test('playlist-twice', async check => {
    const c = await ownPlay('f=&c=playlist-twice', HELD), fixed = await ownPlay('f=&c=playlist-twice', HELD, {}, { fixed: true }), none = await ownPlay('f=&c=playlist-twice', ['a', 'b']);
    check('playlist-twice check: Play leaving copies out is the bug, and mended', checksOf(c) === 'playlist-twice:bug' && c.got.join() === HELD.join(), c.detail());
    check('playlist-twice check: a server that gives them all is a clean pass, its answer used', checksOf(fixed) === 'playlist-twice:clean' && fixed.got.join() === HELD.join(), fixed.detail());
    check('playlist-twice check: a playlist with no item twice tells nothing', !checksOf(none) && none.got.join() === 'a,b', none.detail());
    const refused = await ownPlay('f=&c=playlist-twice', HELD, {}, { refuses: true });
    check('playlist-twice check: refused the playlist\'s rows, nothing is told', !checksOf(refused) && refused.got.join() === 'a,b,c' && quiet(refused), refused.detail());
    const w = await ownPlay('f=&w=playlist-twice', HELD);
    check('playlist-twice watch: Play leaving copies out brings the fix back on, for that play too', checksOf(w) === 'playlist-twice:bug' && modeOf(w.w, 'playlist-twice') === 'fix' && w.got.join() === HELD.join(), w.detail());
});
