// ================================================================ movie-posters (jellyfin-web #8485)
'use strict';
const {
    appliedCount, appliedDetails, backToSorted, checks, checksOf, fixStyles, jellyfinQueries, libraryPage, modeOf,
    queryHook, renderReact, setup, test, viewDefaults, wait
} = require('../shared');

// The modern layout's library page (ItemsView.tsx) with LibraryProvider's one observer (queryHook): go(id, type,
// image) renders the provider on a library's view, as a tab, a library or the view's settings change (view type
// 'movies': a movies library's Movies tab; image: the image type in its settings, none by default; go(): off the
// library pages). opts.view: its first render's view (the provider mounting; lib1's Movies tab by default);
// opts.noProvider: no LibraryProvider (Jellyfin's legacy app: the legacy and TV layouts). draw(shape, ratios) gives
// the provider those items as its query's answer (it renders them; o.noAnswer: it doesn't) and puts in the cards
// setCardData gave that shape (one per item, its id in data-id), sending each the animationstart the script's style
// animations would: jsdom runs no animations, so a card gets one where a rule of the script's with an animation
// matches it. card.scss's own sizes are on the page, so the padders' computed padding is the cascade's.
const moviesPage = async (fixes, opts = {}) => {
    const s = await setup(fixes, {
        hash: '#/movies?topParentId=lib1&collectionType=movies',
        before: win => {
            win.document.body.innerHTML = '<div id="reactRoot"></div><div class="itemsContainer vertical-wrap"></div>';
            const st = win.document.createElement('style');
            st.textContent = '.cardPadder-square { padding-bottom: 100%; } .cardPadder-portrait { padding-bottom: 150%; } .squareCard { width: 50%; } .portraitCard { width: 33.333333333333333%; }';
            win.document.head.appendChild(st);
            win.document.documentElement.classList.add('layout-desktop');
        }
    });
    const { w, doc } = s;
    const client = jellyfinQueries(w);
    renderReact(w, client);
    await wait(20);
    let view = opts.view || ['lib1', 'movies'], hook = null;
    const render = () => {
        const [id, type, image] = view;
        const settings = Object.assign(viewDefaults(), image ? { ImageType: image } : {});
        hook.render({ queryKey: ['User', 'u1', 'Items', id, 'ViewByType', type, { itemType: ['Movie'], libraryViewSettings: settings }], queryFn: () => new Promise(() => {}), enabled: !!type });
    };
    if (!opts.noProvider) {
        hook = queryHook(client, render);
        render();
    }
    const grid = doc.querySelector('.itemsContainer');
    const animate = card => {
        const rules = [...fixStyles(doc).join('\n').matchAll(/^([^{}\n]+) \{ animation: ([\w-]+) 1ms; \}$/gm)];
        const rule = rules.find(r => card.matches(r[1]));
        if (rule) {
            const e = new w.Event('animationstart', { bubbles: true });
            Object.defineProperty(e, 'animationName', { value: rule[2] });
            card.dispatchEvent(e);
        }
    };
    const draw = async (shape, ratios, o = {}) => {
        const items = ratios.map((r, i) => ({ Id: 'm' + (i + 1), Type: 'Movie', PrimaryImageAspectRatio: r || undefined }));
        if (hook && !o.noAnswer) {
            hook.observer().getCurrentQuery().setData({ Items: items, TotalRecordCount: items.length });
        }
        grid.innerHTML = items.map(it => '<div class="card ' + shape + 'Card card-hoverable card-withuserdata" data-id="' + it.Id + '" data-type="' + (o.type || 'Movie') + '">' +
            '<div class="cardBox cardBox-bottompadded"><div class="cardScalable"><div class="cardPadder cardPadder-' + shape + '"></div></div></div></div>').join('');
        grid.querySelectorAll('.card').forEach(animate);
        await wait(5);
    };
    const go = (id = null, type = undefined, image = undefined) => {
        view = [id, type, image];
        render();
    };
    const html = () => doc.documentElement.classList;
    const padding = () => w.getComputedStyle(grid.querySelector('.cardPadder')).paddingBottom;
    const count = () => appliedCount(w, 'movie-posters');
    return Object.assign(s, { client, grid, animate, draw, go, html, padding, count });
};
test('movie-posters', async check => {
    const m = await moviesPage(['movie-posters']);
    const st = fixStyles(m.doc).join('\n');
    const squares = '.wcf-movie-posters.wcf-movies-tab .card.squareCard[data-type="Movie"]';
    check('movie-posters: the rules: a poster\'s padder for square Movie cards on the tab, and under 31.25em a poster\'s width', st.includes(squares + ' .cardPadder-square { padding-bottom: 150%; }') &&
        st.includes('@media not all and (min-width: 31.25em) { ' + squares + ' { width: 33.333333333333333%; } }'), st);
    check('movie-posters: square Movie cards noticed through an animation of the tab\'s; poster cards only while checking', /\.wcf-movies-tab \.card\.squareCard\[data-type="Movie"\] \{ animation: wcf-movie-drawn 1ms; \}/.test(st) && !/portraitCard/.test(st), st);
    check('movie-posters: LibraryProvider on a movies library\'s Movies tab, no image type in its settings (Primary): both classes on <html>, as its observer is found', m.html().contains('wcf-movie-posters') && m.html().contains('wcf-movies-tab'), m.html().value);
    await m.draw('square', [1, 1, 0.667]);
    check('movie-posters: Jellyfin\'s square cards get a poster\'s padder', m.padding() === '150%', m.padding());
    check('movie-posters: counted once for the batch, nothing told (fix mode)', m.count() === 1 && appliedDetails(m.w, 'movie-posters')[0] === 'drew 3 movies on the Movies tab as posters, not squares' && !checks(m.posts).length, JSON.stringify(m.w.__webClientFixes.log));
    await m.draw('square', [1]);
    check('movie-posters: each batch counts (another page of the library)', m.count() === 2 && appliedDetails(m.w, 'movie-posters')[1] === 'drew 1 movie on the Movies tab as posters, not squares', appliedDetails(m.w, 'movie-posters').join('|'));
    await m.draw('portrait', [0.667, 0.667]);
    check('movie-posters: poster cards: nothing to do, nothing counted', m.padding() === '150%' && m.count() === 2);
    await m.draw('square', [1, 1], { type: 'BoxSet' });
    check('movie-posters: square cards of anything but movies are left alone', m.padding() === '100%' && m.count() === 2, m.padding());
});
test('movie-posters', async check => {
    // Moving around: LibraryProvider renders each page's view, and the class follows it before React draws the cards.
    const m = await moviesPage(['movie-posters'], { view: [null, undefined] });
    check('movie-posters: elsewhere (home): the tab class off', !m.html().contains('wcf-movies-tab') && m.html().contains('wcf-movie-posters'));
    m.go('lib1', 'movies');
    check('movie-posters: the provider rendering the Movies tab puts it on, before the cards are drawn', m.html().contains('wcf-movies-tab'));
    await m.draw('square', [1, 1]);
    check('movie-posters: ...and its square cards get posters', m.padding() === '150%' && m.count() === 1, m.padding());
    m.go('lib1', 'collections');
    check('movie-posters: another tab (Collections): off', !m.html().contains('wcf-movies-tab'));
    await m.draw('square', [1, 1]);
    check('movie-posters: ...its square movie cards left alone, not counted', m.padding() === '100%' && m.count() === 1, m.padding());
    m.go('lib1', 'movies');
    check('movie-posters: the Movies tab again: on', m.html().contains('wcf-movies-tab'));
    m.go('lib2', 'series');
    check('movie-posters: a shows library\'s page: off', !m.html().contains('wcf-movies-tab'));
    m.go('lib3', 'favorites');
    check('movie-posters: a movies library\'s Favorites tab: off', !m.html().contains('wcf-movies-tab'));
    m.go('lib1', 'movies', 'Disc');
    check('movie-posters: into a Movies tab, a first render with the settings of the page before (Disc): off, as ItemsView draws that render', !m.html().contains('wcf-movies-tab'));
    m.go('lib1', 'movies');
    check('movie-posters: ...then with its own (Primary): on', m.html().contains('wcf-movies-tab'));
});
test('movie-posters', async check => {
    // The image type in the view's settings: Auto only for Primary, or none in them.
    const m = await moviesPage(['movie-posters'], { view: ['lib1', 'movies', 'Disc'] });
    check('movie-posters: the Disc image type (squares on purpose): off', !m.html().contains('wcf-movies-tab'));
    await m.draw('square', [1, 1]);
    check('movie-posters: ...its squares left alone', m.padding() === '100%' && m.count() === 0, m.padding());
    m.go('lib1', 'movies', 'Primary');
    check('movie-posters: Primary chosen: on with the render that has it, before React draws it', m.html().contains('wcf-movies-tab'));
    m.go('lib1', 'movies', 'Thumb');
    check('movie-posters: Thumb: off', !m.html().contains('wcf-movies-tab'));
    m.go('lib1', 'movies');
    check('movie-posters: settings without an image type: on', m.html().contains('wcf-movies-tab'));
    const stillOn = ['Banner', 'Logo'].filter(t => { m.go('lib1', 'movies', t); return m.html().contains('wcf-movies-tab'); });
    check('movie-posters: Banner and Logo: off', !stillOn.length, stillOn.join());
});
test('movie-posters', async check => {
    // Jellyfin's legacy app (the legacy and TV layouts, whose Movies grid is always posters) has no LibraryProvider.
    const m = await moviesPage(['movie-posters'], { noProvider: true });
    check('movie-posters: no LibraryProvider (the legacy and TV layouts), even at #/movies: the tab class never on', !m.html().contains('wcf-movies-tab') && m.html().contains('wcf-movie-posters'));
    await m.draw('square', [1]);
    check('movie-posters: ...square cards there left alone', m.padding() === '100%' && m.count() === 0, m.padding());
});
test('movie-posters', async check => {
    // With library-flash on too, on the library page (libraryPage, in the shared helpers): one hook on
    // LibraryProvider's renders serves both.
    const p = await libraryPage(['library-flash', 'movie-posters']);
    await backToSorted(p);
    const tab = () => p.w.document.documentElement.classList.contains('wcf-movies-tab');
    check('movie-posters: with library-flash on too, both hear LibraryProvider\'s renders: the flash repaired, the Movies tab noted', p.shows.join() === 'spinner,fedcba' && appliedCount(p.w, 'library-flash') === 1 && tab(), p.shows.join());
    await p.go();
    check('movie-posters: ...and the class off on the home screen', !tab());
    p.w.close();
    // The provider on the Movies tab, its observer subscribed before the query cache was found: told as each fix
    // hooks it, the first or not.
    const late = await libraryPage(['library-flash', 'movie-posters'], { start: ['X', 'movies'], late: true });
    check('movie-posters: the provider on the Movies tab before the cache was found: the class on as it is found', late.w.document.documentElement.classList.contains('wcf-movies-tab'));
});
test('movie-posters', async check => {
    const m = await moviesPage(['letter-bar']);
    check('movie-posters: off: no rules, no classes', !fixStyles(m.doc).join('\n').includes('movie') && !m.html().contains('wcf-movies-tab') && !m.html().contains('wcf-movie-posters'));
    await m.draw('square', [1, 1]);
    check('movie-posters: off: Jellyfin\'s squares stay', m.padding() === '100%' && m.count() === 0);
});
test('movie-posters', async check => {
    // Checking. The bug: square cards (reported, and drawn as posters as always).
    const m = await moviesPage('f=&c=movie-posters');
    const st = fixStyles(m.doc).join('\n');
    check('movie-posters check: poster cards noticed too, under the same animation', /\.wcf-movies-tab \.card\.portraitCard\[data-type="Movie"\] \{ animation: wcf-movie-drawn 1ms; \}/.test(st) && st.match(/@keyframes/g).length === 1, st);
    await m.draw('square', [1, 1, 0.667]);
    check('movie-posters check: square cards are the bug, and repaired', checksOf(m) === 'movie-posters:bug' && m.padding() === '150%' && m.count() === 1, checksOf(m));
});
test('movie-posters', async check => {
    // Checking, Jellyfin drawing posters: a clean pass only where its Auto shape (setCardData, from the median of the
    // items' ratios as getPrimaryImageAspectRatio snaps it) would have made squares.
    const cases = [
        ['median 1 (two square pictures, one poster)', [1, 1, 0.667], true],
        ['no ratios at all (Auto falls back to squares)', [0, 0], true],
        ['median 0.82, over 0.8', [0.82], true],
        ['median 1.16, between the square and 4:3 snaps', [1.16], true],
        ['an even count: the middle two averaged, 0.83', [0.667, 1], true],
        ['median 2:3 (ordinary posters)', [0.667, 0.667, 1], false],
        ['median 0.81, snapped to 2:3', [0.81], false],
        ['median 1.2, snapped to 4:3 (backdrops)', [1.2], false]
    ];
    const runs = await Promise.all(cases.map(() => moviesPage('f=&c=movie-posters')));
    await Promise.all(runs.map((m, i) => m.draw('portrait', cases[i][1])));
    const wrong = cases.filter((c, i) => checksOf(runs[i]) !== (c[2] ? 'movie-posters:clean' : '') || runs[i].count() !== 0).map(c => c[0]);
    check('movie-posters check: poster cards: a clean pass exactly where Auto gives squares', !wrong.length, wrong.join(' | '));
    const other = await moviesPage('f=&c=movie-posters');
    await other.draw('portrait', [1, 1], { noAnswer: true });
    check('movie-posters check: poster cards that aren\'t the items LibraryProvider rendered: nothing told', !checks(other.posts).length);
});
test('movie-posters', async check => {
    // Checking, with a legacy page viewContainer keeps hidden (a collection's movies) in the document: its Movie
    // cards tell nothing (code review).
    const m = await moviesPage('f=&c=movie-posters');
    m.doc.body.insertAdjacentHTML('beforeend', '<div class="page hide"><div class="card portraitCard" data-id="x9" data-type="Movie"></div><div class="card squareCard" data-id="x8" data-type="Movie"></div></div>');
    await m.draw('portrait', [1, 1]);
    check('movie-posters check: a hidden page\'s Movie cards left out: Jellyfin\'s posters a clean pass, its squares no bug', checksOf(m) === 'movie-posters:clean' && m.count() === 0, checksOf(m));
});
test('movie-posters', async check => {
    const m = await moviesPage('f=&w=movie-posters');
    check('movie-posters watch: the tab watched, the rule off', m.html().contains('wcf-movies-tab') && !m.html().contains('wcf-movie-posters') && !/portraitCard/.test(fixStyles(m.doc).join('\n')));
    await m.draw('portrait', [0.667]);
    check('movie-posters watch: poster cards tell nothing', !m.posts.length);
    await m.draw('square', [1, 1]);
    check('movie-posters watch: square cards: the bug reported, the rule on from then, counted', checksOf(m) === 'movie-posters:bug' && modeOf(m.w, 'movie-posters') === 'fix' &&
        m.html().contains('wcf-movie-posters') && m.padding() === '150%' && m.count() === 1, checksOf(m));
});
