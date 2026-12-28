// ================================================================ filtered-play (#8505, #8834, #6955)
'use strict';
const { THEME_PLAY, appliedCount, cachedView, fakePm, jellyfinEvents, setup, test, viewDefaults, viewKey, wait } = require('../shared');

const show = Id => ({ Id, Type: 'Series', IsFolder: true });
const album = Id => ({ Id, Type: 'MusicAlbum', IsFolder: true });
const film = Id => ({ Id, Type: 'Movie', MediaType: 'Video', IsFolder: false });
const inside = (Id, n) => Array.from({ length: n }, (_, i) => ({ Id: Id + '-' + (i + 1), of: Id }));
const ids = play => play.items.map(i => i.Id).join();
// The buttons' calls with a filter on (ShuffleButton.tsx v12.4 46-53, PlayAllButton.tsx 54-63).
const shuffle = (items, extra) => Object.assign({ items, autoplay: true, queryOptions: { ParentId: 'lib', genres: ['Drama'], SortBy: ['Random'] } }, extra);
const playAll = items => ({ items, autoplay: true, queryOptions: { ParentId: 'lib', genres: ['Drama'], SortBy: ['SortName'], SortOrder: ['Ascending'] } });

// A library page: contents, what the server has in each item; opts.watched, how many of a show's first episodes are
// watched. Its playbackManager answers as jellyfin-web's (playbackmanager.js v12.4): an item played by itself
// (translateItemsForPlayback, 1852-2053), a show's 100 first episodes at most, starting at an unwatched one, or a
// folder's 300; a query (getItemsForPlayback, 134-159), its Limit.
const filteredPage = async (contents, opts = {}) => {
    const ev = jellyfinEvents(), asked = [], spinner = [];
    const s = await setup(opts.fixes || ['filtered-play'], { events: ev, react: !!opts.byIds });
    s.w.Dashboard = Object.assign(s.w.Dashboard || {}, { showLoadingMsg: () => spinner.push(1), hideLoadingMsg: () => spinner.pop() });
    let open = 0;
    const answer = async (id, how, filters) => {
        asked.push({ id, how, filters, atOnce: ++open });
        await wait(opts.wait || 1);
        open--;
        if (!contents[id]) { throw new Error('404'); }
        return contents[id];
    };
    const unwatched = (all, filters) => all.filter(i => !/IsUnplayed/.test(filters) || !(i.UserData && i.UserData.Played));
    const pm = fakePm(Object.assign({
        async translateItemsForPlayback([item], options) {
            const all = await answer(item.Id, item.Type, options.queryOptions && options.queryOptions.Filters);
            if (item.Type === 'Series') {
                options.startIndex = (opts.watched || {})[item.Id] || 0;
                return all.slice(0, 100);
            }
            return unwatched(all, (options.queryOptions || {}).Filters).slice(0, 300);
        },
        async getItemsForPlayback(serverId, query) {
            if (query.Ids) { return opts.byIds(query.Ids.split(',')); }
            const found = unwatched(await answer(query.ParentId, query, query.Filters), query.Filters);
            return { Items: (query.SortBy === 'Random' ? found.slice().reverse() : found).slice(0, query.Limit) };
        }
    }, opts.pm));
    s.w.Events.on(pm, 'playbackstart', () => {});
    return Object.assign(s, { pm, asked, spinner });
};

test('filtered-play', async check => {
    const shown = ['a', 'b', 'c'].map(show), t = await filteredPage({ a: inside('a', 20), b: inside('b', 20), c: inside('c', 20) });
    await t.pm.play(shuffle(shown));
    const played = t.pm.plays[0], of = played.items.map(i => i.of);
    check('filtered play: Shuffle queues the episodes of every show shown', t.pm.plays.length === 1 && played.items.length === 60 && new Set(ids(played).split(',')).size === 60);
    check('...mixed, not one show after another', of.filter((x, i) => x !== of[i - 1]).length > 10, of.join(''));
    check('...from the first, with no filters left for play to put on them, the call\'s other options kept', !('startIndex' in played) && !played.queryOptions && played.autoplay === true);
    check('...each show\'s episodes asked for at random, without the library\'s filters', t.asked.length === 3 && t.asked.every(a => a.how.SortBy === 'Random' && a.how.Recursive && !a.how.genres), JSON.stringify(t.asked));
    check('...the page\'s own items as they were', shown.map(i => i.Id + i.Type).join() === 'aSeries,bSeries,cSeries');
    check('...counted, with the spinner shown while it asks', appliedCount(t.w, 'filtered-play') === 1 && t.spinner.length === 1);
});
test('filtered-play', async check => {
    const t = await filteredPage({ a: inside('a', 4), b: inside('b', 3), m: inside('m', 2) }, { watched: { a: 2 } });
    await t.pm.play(playAll([show('a'), film('f'), show('b'), album('m')]));
    check('filtered play: Play All plays them in the order shown, a show from its next unwatched episode, a film as itself', ids(t.pm.plays[0]) === 'a-3,a-4,f,b-1,b-2,b-3,m-1,m-2', ids(t.pm.plays[0]));
    check('...each asked for as played by itself', t.asked.map(a => a.how).join() === 'Series,Series,MusicAlbum', JSON.stringify(t.asked));
    const s = await filteredPage({ a: inside('a', 150), b: inside('b', 3) });
    await s.pm.play(playAll([show('a'), show('b')]));
    const w = await filteredPage({ a: inside('a', 150), b: inside('b', 3) }, { watched: { a: 5 } });
    await w.pm.play(playAll([show('a'), show('b')]));
    check('...one with watched episodes before its unwatched ones too', w.pm.plays[0].items.length === 95, w.pm.plays[0].items.length);
    check('filtered play: Play All ends at a show cut at 100 episodes, rather than skip the rest of it', s.pm.plays[0].items.length === 100 && s.pm.plays[0].items.every(i => i.of === 'a'));
});
test('filtered-play', async check => {
    const many = {}, shown = [];
    for (let i = 0; i < 100; i++) { many['m' + i] = inside('m' + i, 15); shown.push(album('m' + i)); }
    const t = await filteredPage(many);
    await t.pm.play(shuffle(shown));
    const from = new Set(t.pm.plays[0].items.map(i => i.of));
    check('filtered play: Shuffle of 100 albums: 300 songs, of 30 of them picked at random', t.pm.plays[0].items.length === 300 && from.size === 30 && [...from].some(id => +id.slice(1) >= 30), from.size + ' of ' + t.asked.length);
    check('...no more than 4 asked for at once, and none once the queue is full', Math.max(...t.asked.map(a => a.atOnce)) === 4 && t.asked.length === 32, t.asked.length);
    await t.pm.play(playAll(shown));
    check('filtered play: Play All of them: the first 300 songs, in order', t.pm.plays[1].items.length === 300 && t.pm.plays[1].items[0].Id === 'm0-1' && t.pm.plays[1].items[299].Id === 'm19-15');
});
test('filtered-play', async check => {
    // A list page's Play and Shuffle (All shows in Favourites: legacy list.js v12.4 762-768, 793-799).
    const t = await filteredPage({ a: inside('a', 3), b: inside('b', 2) });
    await t.pm.play({ items: [show('b'), show('a')], autoplay: true });
    check('filtered play: a list page\'s Play: every show, in the order handed over', ids(t.pm.plays[0]) === 'b-1,b-2,a-1,a-2,a-3', ids(t.pm.plays[0]));
    const seasons = { items: ['s1', 's2'].map(Id => ({ Id, Type: 'Season', IsFolder: true })) }, from = { items: [show('a'), show('b')], startIndex: 1 };
    t.pm.play(seasons);
    t.pm.play(from);
    check('...but seasons, and a list played from an item in it, as Jellyfin has them', t.pm.plays[1] === seasons && t.pm.plays[2] === from);
});
test('filtered-play', async check => {
    // Favourite artists: one with a folder of its own, one known from its songs' tags alone (IsFolder false).
    const artists = [{ Id: 'b', Type: 'MusicArtist', IsFolder: false }, { Id: 'a', Type: 'MusicArtist', IsFolder: true }];
    const t = await filteredPage({ a: inside('a', 2), b: inside('b', 2) });
    await t.pm.play({ items: artists });
    await t.pm.play({ items: [artists[0], artists[0]] });
    check('filtered play: artists, with a folder or without, all play', ids(t.pm.plays[0]) === 'b-1,b-2,a-1,a-2', ids(t.pm.plays[0]));
    check('...with none that has a folder too', ids(t.pm.plays[1]) === 'b-1,b-2', JSON.stringify(t.pm.plays[1]));
});
test('filtered-play', async check => {
    const t = await filteredPage({ set: [film('x'), film('y')] });
    await t.pm.play({ items: [film('x'), { Id: 'set', Type: 'BoxSet', IsFolder: true }, film('y'), film('z')] });
    check('filtered play: a film shown both by itself and in its collection is queued once', ids(t.pm.plays[0]) === 'x,y,z', ids(t.pm.plays[0]));
});
test('filtered-play', async check => {
    // The Unplayed filter, on the shows or albums, is on what is in them too.
    const watched = i => Object.assign(i, { UserData: { Played: true } });
    const half = inside('m', 4).map((i, n) => Object.assign(i, { UserData: { Played: n % 2 === 0 } })), unplayed = call => { call.queryOptions.filters = ['IsUnplayed']; return call; };
    const t = await filteredPage({ m: half, long: inside('long', 700).map((i, n) => n < 400 ? watched(i) : i), seen: inside('seen', 150).map((i, n) => n < 110 ? watched(i) : i), some: inside('some', 4).map((i, n) => n > 1 ? watched(i) : i), third: inside('third', 150).map((i, n) => n !== 2 ? watched(i) : i) });
    await t.pm.play(unplayed(playAll([album('m')])));
    check('filtered play: with Unplayed on, Play All leaves out the songs played already', ids(t.pm.plays[0]) === 'm-2,m-4', ids(t.pm.plays[0]));
    await t.pm.play(unplayed(shuffle([album('m')])));
    check('...and Shuffle asks for the others alone', t.asked[1].how.Filters === 'IsNotFolder,IsUnplayed');
    await t.pm.play(unplayed(playAll([album('long')])));
    check('...an album or folder of more than 300 too: the server leaves them out', t.pm.plays[2].items.length === 300 && t.pm.plays[2].items[0].Id === 'long-401');
    await t.pm.play(unplayed(playAll([show('some'), show('seen'), album('m')])));
    check('...a show\'s watched episodes too, the unwatched ones past its first 100 found', ids(t.pm.plays[3]) === ['some-1', 'some-2'].concat(inside('seen', 150).slice(110).map(i => i.Id), 'm-2', 'm-4').join(), ids(t.pm.plays[3]));
    await t.pm.play(unplayed(playAll([show('third'), album('m')])));
    check('...and a long show with one left unwatched doesn\'t end the queue', ids(t.pm.plays[4]) === 'third-3,m-2,m-4', ids(t.pm.plays[4]));
    // Next up at its first episode, a watched special among the 100 from it on, an unwatched one before the rest.
    const sp = inside('sp', 150).map((i, n) => n === 5 ? watched(Object.assign(i, { ParentIndexNumber: 0 })) : i);
    const u = await filteredPage({ sp });
    await u.pm.play(unplayed(playAll([show('sp')])));
    check('...a long show with a watched special still plays from its next episode', u.pm.plays[0].items.length === 99 && u.pm.plays[0].items[0].Id === 'sp-1' && u.asked.length === 1, u.pm.plays[0].items.length + ' ' + u.asked.length);
    const v = await filteredPage({ late: inside('late', 150).map((i, n) => n === 0 ? Object.assign(i, { ParentIndexNumber: 0 }) : n < 120 ? watched(i) : i) });
    await v.pm.play(unplayed(playAll([show('late')])));
    check('...and one asked for its unwatched ones plays its specials last', v.pm.plays[0].items.length === 31 && v.pm.plays[0].items[0].Id === 'late-121' && v.pm.plays[0].items[30].Id === 'late-1', ids(v.pm.plays[0]).slice(0, 40));
    t.asked.length = 0;
    await t.pm.play(shuffle([album('m')]));
    check('...where any other filter leaves them all in', t.pm.plays[5].items.length === 4 && t.asked[0].how.Filters === 'IsNotFolder');
});
test('filtered-play', async check => {
    const s = await filteredPage({ a: inside('a', 3) }, { wait: 20 }), call = shuffle([show('a')]), moved = s.pm.play(call);
    s.pm.getCurrentPlayer = () => ({ isLocalPlayer: false });
    await moved;
    check('filtered play: another device picked meanwhile gets the call as Jellyfin has it', s.pm.plays.length === 1 && s.pm.plays[0] === call);
    check('...and the spinner isn\'t left on', !s.spinner.length);
    const r = await filteredPage({ a: inside('a', 3) }, { wait: 20 }), dropped = r.pm.play(shuffle([show('a')]));
    r.pm.getCurrentPlayer = () => ({ isLocalPlayer: false });
    r.pm.play({ items: [film('f')] });
    await dropped;
    check('...nor when something was played on that device meanwhile', r.pm.plays.length === 1 && !r.spinner.length);
    const q = await filteredPage({ a: inside('a', 3) });
    await q.pm.play(shuffle([show('a')], { fullscreen: false }));
    check('filtered play: no spinner for a play that isn\'t full screen, as Jellyfin shows none', q.pm.plays.length === 1 && !q.spinner.length);
});
test('filtered-play', async check => {
    const t = await filteredPage({ b: inside('b', 3) });
    await t.pm.play(playAll([album('gone'), album('b')]));
    check('filtered play: an album the server no longer has is passed over', ids(t.pm.plays[0]) === 'b-1,b-2,b-3');
    const call = playAll([album('gone')]);
    await t.pm.play(call);
    check('filtered play: nothing found: play as Jellyfin has it', t.pm.plays[1] === call && appliedCount(t.w, 'filtered-play') === 1);
});
test('filtered-play', async check => {
    const t = await filteredPage({ a: inside('a', 3) }, { wait: 20 });
    const slow = t.pm.play(shuffle([show('a')]));
    t.pm.play(Object.assign({ items: [film('t')] }, THEME_PLAY)); // a page's theme video
    await slow;
    check('filtered play: a page\'s theme media started meanwhile doesn\'t end it', t.pm.plays.length === 2 && t.pm.plays[1].items.length === 3);
    const late = t.pm.play(shuffle([show('a')]));
    t.pm.play({ items: [film('f')] });
    await late;
    const many = Object.fromEntries(Array.from({ length: 20 }, (_, i) => ['s' + i, inside('s' + i, 3)])), u = await filteredPage(many, { wait: 20 });
    const dropped = u.pm.play(playAll(Object.keys(many).map(show)));
    await wait(1);
    u.pm.play({ items: [film('f')] });
    await dropped;
    check('...and no more shows are asked for', u.asked.length === 4 && u.pm.plays.length === 1, u.asked.length);
    check('filtered play: a film picked while the episodes are asked for stays the one that plays', t.pm.plays.length === 3 && ids(t.pm.plays[2]) === 'f');
});
test('filtered-play', async check => {
    const t = await filteredPage({ a: inside('a', 3), p: inside('p', 3) });
    const films = shuffle([film('f'), film('g')]), one = { items: [show('a')], queryOptions: { SortBy: 'SortName', SortOrder: 'Ascending' } };
    const photos = shuffle([{ Id: 'p', Type: 'PhotoAlbum', IsFolder: true }]), mixed = shuffle([show('a'), { Id: 'q', Type: 'Photo', MediaType: 'Photo' }]);
    for (const [what, call] of [['films (shuffle-order\'s)', films], ['a show\'s own Play', one], ['photo albums', photos], ['photos among folders', mixed],
        ['no query', { items: [show('a')] }], ['ids', { ids: ['a'], queryOptions: { ParentId: 'lib' } }]]) {
        t.pm.play(call);
        check('filtered play: left alone, ' + what, t.pm.plays[t.pm.plays.length - 1] === call && !t.asked.length);
    }
    for (const [what, pm] of [['another device\'s player', { getCurrentPlayer: () => ({ isLocalPlayer: false }) }], ['a SyncPlay group', { syncPlayEnabled: true }], ['a playbackManager without the function', { translateItemsForPlayback: undefined }]]) {
        const s = await filteredPage({ a: inside('a', 3) }, { pm }), call = shuffle([show('a')]);
        s.pm.play(call);
        check('filtered play: left alone, ' + what, s.pm.plays[0] === call);
    }
});
test('filtered-play', async check => {
    const t = await filteredPage({ a: inside('a', 30) }, { fixes: ['shuffle-order', 'filtered-play'] });
    await t.pm.play(shuffle([show('a')]));
    check('filtered play with shuffle-order: one play, shuffled once', t.pm.plays.length === 1 && appliedCount(t.w, 'filtered-play') === 1 && appliedCount(t.w, 'shuffle-order') === 0);
});

// A library page of the library all (its items in the view's order), with the query cache its buttons' list comes from
// (useGetItemsViewByType): opts.start and opts.size, the page shown; opts.settings and opts.type, the view's;
// opts.query, the button's filters. Its items lack chapters; the server's answers asked for them have them, after
// opts.wait ms, or are opts.answer(query)'s. A Random answer is another mix each time (here: from the last).
// press(button): the button's call. asks: what was asked of the library, as ApiClient.getUrl writes it in the address
// (strings, nothing null, undefined or empty).
const detailed = i => Object.assign({}, i, { Chapters: [{}, {}] });
const numbered = (n, make = film, name = 'f') => Array.from({ length: n }, (_, i) => make(name + (i + 1)));
const libraryView = async (all, opts = {}) => {
    const asks = [];
    const answer = (items, limit) => ({ Items: items.slice(0, limit).map(detailed) });
    const s = await filteredPage(opts.contents || {}, Object.assign({}, opts, { byIds: list => answer(all.filter(i => list.includes(i.Id))) }));
    s.w.ApiClient.getItems = async (user, asking) => {
        const query = {};
        Object.keys(asking).filter(k => ![null, undefined, ''].includes(asking[k])).forEach(k => { query[k] = String(asking[k]); });
        asks.push(Object.assign({ at: user ? 'Users/' + user + '/Items' : 'Items' }, query));
        await wait(opts.wait || 1);
        if (opts.answer) { return opts.answer(query); }
        const kinds = query.IncludeItemTypes.split(',');
        return answer(query.SortBy === 'Random' ? all.filter(i => kinds.includes(i.Type)).reverse() : all.slice(query.StartIndex), query.Limit);
    };
    const settings = Object.assign(viewDefaults(), { StartIndex: opts.start || 0 }, opts.settings);
    const { client, items } = await cachedView(s.w, viewKey('lib', opts.type || 'movies', settings, opts.itemType), all, opts.size);
    client.setQueryData(viewKey('lib', 'movies', Object.assign({}, settings, { StartIndex: 700 })), { Items: numbered(3, film, 'other'), TotalRecordCount: 703 });
    const q = Object.assign({ ParentId: 'lib' }, opts.query || { genres: ['Drama'] });
    const press = button => s.pm.play({
        items, autoplay: true,
        queryOptions: Object.assign({}, q, button === 'Shuffle' ? { SortBy: ['Random'] } : { SortBy: settings.SortBy, SortOrder: [settings.SortOrder] })
    });
    return Object.assign(s, { asks, items, press, last: () => s.pm.plays[s.pm.plays.length - 1] });
};
const everyId = all => all.map(i => i.Id).join();
const sorted = all => all.map(i => i.Id).sort().join();

test('filtered-play', async check => {
    const all = numbered(254), t = await libraryView(all);
    await t.press('Shuffle');
    const played = t.last();
    check('filtered play: Shuffle of films with a filter on queues them all, not the 100 of the page', sorted(played.items) === sorted(all), played.items.length);
    check('...with their chapters', played.items.every(i => i.Chapters));
    check('...one request, for at most 300 in a random order', t.asks.length === 1 && t.asks[0].SortBy === 'Random' && t.asks[0].Limit === '300' && t.asks[0].StartIndex === '0' && !('SortOrder' in t.asks[0]), JSON.stringify(t.asks));
    check('...the call\'s query kept, for shuffle-order to judge', played.queryOptions && played.queryOptions.SortBy[0] === 'Random' && played.autoplay === true);
    check('...counted, the spinner shown while it asks', appliedCount(t.w, 'filtered-play') === 1 && t.spinner.length === 1);
    await t.press('Play All');
    check('filtered play: Play All of films queues them all in the view\'s order, chapters too', ids(t.last()) === everyId(all) && t.last().items.every(i => i.Chapters), t.last().items.length);
    const long = numbered(700), u = await libraryView(long);
    await u.press('Shuffle');
    check('filtered play: ...300 at most, of the whole library', u.last().items.length === 300 && u.last().items.some(i => +i.Id.slice(1) > 400));
});
test('filtered-play', async check => {
    // What the page asked with (useFetchItems.ts v12.4 330-353), the server's own separators (ItemsController.cs 222-224).
    const query = { genres: ['Action, Comedy', 'Noir'], tags: ['a, b', 'c'], officialRatings: ['PG', 'R'], years: [2001, 2020], filters: ['IsFavorite', 'IsUnplayed'], isHd: false, is4K: undefined, seriesStatus: null, audioLanguages: ['fre', 'ger'] };
    const t = await libraryView(numbered(120), { query, settings: { SortBy: ['DateCreated', 'SortName'], SortOrder: 'Descending', Alphabet: 'F' }, itemType: ['Movie', 'Video'] });
    await t.press('Play All');
    const asked = t.asks[0];
    check('filtered play: genres, tags and ratings go to the server with pipes, the other filters with commas',
        asked && asked.genres === 'Action, Comedy|Noir' && asked.tags === 'a, b|c' && asked.officialRatings === 'PG|R' && asked.years === '2001,2020' && asked.filters === 'IsFavorite,IsUnplayed' && asked.isHd === 'false', JSON.stringify(asked));
    check('...none for a filter that is off', asked && !['is4K', 'seriesStatus', 'studioIds'].some(k => k in asked));
    check('...the view\'s order, kinds and letter', asked && asked.SortBy === 'DateCreated,SortName' && asked.SortOrder === 'Descending' && asked.IncludeItemTypes === 'Movie,Video' && asked.NameStartsWith === 'F' && !('NameLessThan' in asked) && asked.Recursive === 'true' && asked.ParentId === 'lib', JSON.stringify(asked));
    check('...at the page\'s own address, the one that knows the language filters, for this user', asked && asked.at === 'Items' && asked.userId === 'user' && asked.audioLanguages === 'fre,ger', JSON.stringify(asked));
    check('...with nothing the page didn\'t ask with: missing episodes and grouped films stay as the page has them', asked && !('ExcludeLocationTypes' in asked) && !('CollapseBoxSetItems' in asked));
    const u = await libraryView(numbered(120), { settings: { SortBy: ['SortName'], Alphabet: '#' }, type: 'folders', query: { ParentId: undefined } });
    await u.press('Shuffle');
    check('...the letter # as the page asks for it, and a folder view\'s own items alone, the library named by the view', u.asks.length === 1 && u.asks[0].NameLessThan === 'A' && !('NameStartsWith' in u.asks[0]) && u.asks[0].Recursive === 'false' && u.asks[0].ParentId === 'lib', JSON.stringify(u.asks));
});
test('filtered-play', async check => {
    const all = numbered(450), t = await libraryView(all, { start: 100 });
    await t.press('Play All');
    check('filtered play: Play All on page 2 plays from that page on, through the later ones', ids(t.last()) === everyId(all.slice(100, 400)), t.last().items.length + ' from ' + t.last().items[0].Id);
    await t.press('Shuffle');
    check('...and Shuffle there from every page', t.last().items.some(i => i.Id === 'f1') || t.last().items.some(i => +i.Id.slice(1) > 200), t.last().items.length);
    // Five films of the first page watched since page 2 was shown, with Unplayed on.
    const u = await libraryView(all, { start: 100, answer: query => ({ Items: all.slice(+query.StartIndex + 5, +query.StartIndex + 305).map(detailed) }) });
    await u.press('Play All');
    check('filtered play: an answer that doesn\'t begin where the page does isn\'t played: the page is', ids(u.last()) === everyId(all.slice(100, 200)) && !appliedCount(u.w, 'filtered-play'));
});
test('filtered-play', async check => {
    // A view by Random: each answer is another mix, so there is no next page. The page first, as shown, then others.
    const all = numbered(250), t = await libraryView(all, { start: 100, settings: { SortBy: ['Random'] } });
    await t.press('Play All');
    const played = t.last();
    check('filtered play: Play All of a view by Random plays the page as shown, then others, each once', ids(played).startsWith(everyId(all.slice(100, 200)) + ',') && sorted(played.items) === sorted(all), played.items.length);
    check('...all with their chapters', played.items.every(i => i.Chapters));
    const long = await libraryView(numbered(900), { settings: { SortBy: ['Random'] } });
    await long.press('Play All');
    check('...where the others don\'t hold the page\'s too', long.last().items.length === 300 && long.last().items.every(i => i.Chapters), long.last().items.filter(i => i.Chapters).length);
});
test('filtered-play', async check => {
    // A page size over 300, or none (the user's setting): no item shown is lost.
    const all = numbered(520), t = await libraryView(all, { size: 520 });
    await t.press('Play All');
    check('filtered play: a page of more than 300 is queued whole, in order', ids(t.last()) === everyId(all), t.last().items.length);
    await t.press('Shuffle');
    check('...and shuffled whole', sorted(t.last().items) === sorted(all), t.last().items.length);
    check('...300 asked for all the same', t.asks.every(a => a.Limit === '300'));
});
test('filtered-play', async check => {
    // Shows and albums: from every page too, each opened as one shown is.
    const all = numbered(130, album, 'm'), contents = Object.fromEntries(all.map(i => [i.Id, inside(i.Id, 2)]));
    const t = await libraryView(all, { contents, type: 'albums', itemType: ['MusicAlbum'] });
    await t.press('Play All');
    check('filtered play: Play All of albums goes on past the page', ids(t.last()) === all.map(i => i.Id + '-1,' + i.Id + '-2').join() && !t.last().queryOptions, t.last().items.length);
    await t.press('Shuffle');
    check('...and Shuffle mixes the songs of every page', t.last().items.length === 260 && t.last().items.some(i => i.of === 'm130'), t.last().items.length);
    const few = await libraryView(all, { contents, type: 'albums', itemType: ['MusicAlbum'], size: 130 });
    await few.press('Play All');
    check('...where the page has them all, only their songs are asked for', few.last().items.length === 260 && !few.asks.length);
    // Films on the page, a show past it: play would look at the first item alone.
    const mixed = numbered(100).concat(show('s')), u = await libraryView(mixed, { contents: { s: inside('s', 3) }, type: 'mixed', itemType: ['Movie', 'Series'] });
    await u.press('Play All');
    check('filtered play: a show on a later page of films is opened too', ids(u.last()) === everyId(mixed.slice(0, 100)) + ',s-1,s-2,s-3', ids(u.last()).slice(-30));
    // Films grouped into collections, one of them on a later page.
    const set = { Id: 'set', Type: 'BoxSet', IsFolder: true }, grouped = await libraryView(numbered(100).concat(set, film('z')), { contents: { set: inside('set', 2) } });
    await grouped.press('Play All');
    check('filtered play: a collection of films on a later page is opened', ids(grouped.last()) === everyId(numbered(100)) + ',set-1,set-2,z', ids(grouped.last()).slice(-30));
    // For Shuffle the server doesn't group them, so that the filters are on the films: a collection is opened whole.
    const french = { Id: 'fr', Type: 'Movie', MediaType: 'Video' }, group = query => ({ Items: [query.CollapseBoxSetItems === 'false' ? french : set] });
    const some = await libraryView(numbered(101), { answer: group, query: { audioLanguages: ['fre'] } });
    await some.press('Shuffle');
    check('...but Shuffle asks for the films themselves, which the filters are on', ids(some.last()) === 'fr', ids(some.last()));
    const letter = await libraryView(numbered(101), { answer: group, contents: { set: inside('set', 2) }, settings: { Alphabet: 'J' } });
    await letter.press('Shuffle');
    check('...unless a letter is picked, which is the collection\'s own', sorted(letter.last().items) === 'set-1,set-2', ids(letter.last()));
    const far = await libraryView(numbered(101), { answer: group, settings: { Alphabet: 'J' }, pm: { getCurrentPlayer: () => ({ isLocalPlayer: false }) } });
    await far.press('Shuffle');
    check('...and another device, which can\'t be sent a collection, gets films then too', ids(far.last()) === 'fr', ids(far.last()));
    const lone = await libraryView([set], { answer: group, contents: { set: inside('set', 2) }, query: { audioLanguages: ['fre'] } });
    await lone.press('Shuffle');
    check('...where a page shows nothing but collections too', ids(lone.last()) === 'fr', ids(lone.last()));
    const whole = await libraryView(numbered(400).concat(set), { contents: { set: inside('set', 2) }, size: 500 });
    await whole.press('Shuffle');
    check('...and past the 300 of a page of more', whole.last().items.length === 400 && !whole.last().items.some(i => i.of === 'set'), whole.last().items.length);
    // Episodes with Unaired on: most have no file yet.
    const unaired = numbered(120, Id => ({ Id, Type: 'Episode', MediaType: 'Video', LocationType: Id === 'f7' ? 'FileSystem' : 'Virtual' })), soon = await libraryView(unaired, { type: 'episodes', itemType: ['Episode'], query: { isUnaired: true } });
    await soon.press('Shuffle');
    check('filtered play: Shuffle leaves out episodes with no file', ids(soon.last()) === 'f7', soon.last().items.length);
    const half = numbered(520, Id => ({ Id, Type: 'Episode', MediaType: 'Video', LocationType: +Id.slice(1) % 2 ? 'FileSystem' : 'Virtual' })), filed = half.filter(i => i.LocationType !== 'Virtual');
    const unpaged = await libraryView(half, { type: 'episodes', itemType: ['Episode'], query: { isUnaired: true }, size: 520 });
    await unpaged.press('Play All');
    check('...Play All too, in the page\'s order, where the page is of more than 300', ids(unpaged.last()) === everyId(filed), unpaged.last().items.length + ' ' + ids(unpaged.last()).slice(0, 40));
    await unpaged.press('Shuffle');
    check('...and Shuffle there', sorted(unpaged.last().items) === sorted(filed), unpaged.last().items.length);
    // The page's first episode with no file: Play All's answer, which leaves it out, begins after it.
    const unfiled = n => i => +i.Id.slice(1) > n && +i.Id.slice(1) % 2, aired = n => numbered(250, Id => ({ Id, Type: 'Episode', MediaType: 'Video', LocationType: unfiled(n)({ Id }) ? 'FileSystem' : 'Virtual' }));
    for (const [what, n] of [['the first episode', 2], ['every episode', 100]]) {
        const list = aired(n), t = await libraryView(list, { type: 'episodes', itemType: ['Episode'], query: { isUnaired: true } });
        await t.press('Play All');
        check('...Play All from every page too, where ' + what + ' of the page has none', ids(t.last()) === everyId(list.filter(unfiled(n))), t.last().items.length + ' ' + ids(t.last()).slice(0, 40));
        const r = await libraryView(list, { type: 'episodes', itemType: ['Episode'], query: { isUnaired: true }, settings: { SortBy: ['Random'] } });
        await r.press('Play All');
        check('...and in a view by Random', sorted(r.last().items) === sorted(list.filter(unfiled(n))) && r.last().items.every(i => i.Chapters), r.last().items.length + ' ' + ids(r.last()).slice(0, 40));
    }
    const photo = Id => ({ Id, Type: 'Photo', MediaType: 'Photo' }), photos = await libraryView(numbered(100).concat(photo('p'), film('z')), { type: 'folders' });
    await photos.press('Play All');
    check('filtered play: photos on a later page are left out', ids(photos.last()) === everyId(numbered(100)) + ',z', ids(photos.last()).slice(-20));
    const many = await libraryView(numbered(100).concat(numbered(2000, photo, 'p')), { type: 'folders', itemType: ['Folder', 'Photo', 'PhotoAlbum', 'Movie'] });
    await many.press('Shuffle');
    check('...and take no place in Shuffle\'s 300', sorted(many.last().items) === sorted(numbered(100)), many.last().items.length);
});
test('filtered-play', async check => {
    const all = numbered(150);
    for (const [what, answer] of [['fails', () => { throw new Error('offline'); }], ['is empty', () => ({ Items: [] })]]) {
        const t = await libraryView(all, { answer });
        await t.press('Play All');
        check('filtered play: an answer that ' + what + ': the page shown plays, as Jellyfin has it', t.pm.plays.length === 1 && t.last().items === t.items && !appliedCount(t.w, 'filtered-play'));
    }
    const contents = { m1: inside('m1', 2) }, a = await libraryView([album('m1')], { contents, answer: () => { throw new Error('offline'); } });
    await a.press('Play All');
    check('...albums shown still opened', ids(a.last()) === 'm1-1,m1-2');
    const late = await libraryView(all, { wait: 30 }), dropped = late.press('Shuffle');
    late.pm.play({ items: [film('other')] });
    await dropped;
    check('filtered play: a film picked while the library is asked stays the one that plays', late.pm.plays.length === 1 && ids(late.last()) === 'other');
});
test('filtered-play', async check => {
    // Another device's player is handed ids in an address: as many as the page has.
    const remote = { getCurrentPlayer: () => ({ isLocalPlayer: false }) }, all = numbered(250), t = await libraryView(all, { pm: remote });
    await t.press('Shuffle');
    check('filtered play: Shuffle on another device picks from every page, as many as the page has', t.last().items.length === 100 && t.last().items.some(i => +i.Id.slice(1) > 100) && t.asks[0].Limit === '100', t.last().items.length);
    check('...no spinner left on', !t.spinner.length);
    await t.press('Play All');
    check('...Play All there as Jellyfin has it, nothing asked', t.last().items === t.items && t.asks.length === 1);
    const shows = await libraryView(numbered(120, show, 's'), { pm: remote, type: 'series' });
    await shows.press('Shuffle');
    check('...and shows', shows.last().items === shows.items && !shows.asks.length);
    const late = await libraryView(numbered(100).concat(numbered(60, show, 's')), { pm: remote, type: 'mixed', itemType: ['Movie', 'Series'] });
    await late.press('Shuffle');
    check('...and films with shows on later pages', late.last().items === late.items);
    const sync = await libraryView(all, { pm: { syncPlayEnabled: true } });
    await sync.press('Shuffle');
    check('filtered play: a SyncPlay group\'s play is left alone', sync.last().items === sync.items && !sync.asks.length);
    const moved = await libraryView(all, { wait: 30 }), going = moved.press('Shuffle');
    moved.pm.getCurrentPlayer = remote.getCurrentPlayer;
    await going;
    check('filtered play: another device picked while the library is asked gets the page', moved.last().items === moved.items && !moved.spinner.length);
});
test('filtered-play', async check => {
    const all = numbered(150), t = await libraryView(all, { fixes: ['shuffle-order', 'filtered-play'] });
    await t.press('Shuffle');
    check('filtered play with shuffle-order: films from every page, one play, both counted', t.pm.plays.length === 1 && t.last().items.length === 150 && appliedCount(t.w, 'filtered-play') === 1 && appliedCount(t.w, 'shuffle-order') === 1);
    // The same films handed over by something else than the library page (a copy of its list, a search): as they are.
    const call = { items: t.items.slice(), queryOptions: { ParentId: 'lib', SortBy: ['SortName'], SortOrder: ['Ascending'] } };
    await t.pm.play(call);
    check('filtered play: a list that isn\'t a library page\'s own is left alone', t.last() === call && t.asks.length === 1);
});
