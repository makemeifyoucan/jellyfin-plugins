// ================================================================ filtered-play (#8505, #8834, #6955)
'use strict';
const { THEME_PLAY, appliedCount, fakePm, jellyfinEvents, setup, test, wait } = require('../shared');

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
    const s = await setup(opts.fixes || ['filtered-play'], { events: ev });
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
    check('...no more than 6 asked for at once, and none once the queue is full', Math.max(...t.asked.map(a => a.atOnce)) === 6 && t.asked.length === 30);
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
    u.pm.play({ items: [film('f')] });
    await dropped;
    check('...and no more shows are asked for', u.asked.length === 6 && u.pm.plays.length === 1, u.asked.length);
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
