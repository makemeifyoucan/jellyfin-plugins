// ================================================================ episode-poster (jellyfin-web #8784)
'use strict';
const { animateShown, appliedCount, appliedDetails, checks, checksOf, fixStyles, jellyfinQueries, modeOf, renderReact, setup, test, wait } = require('../shared');

// Episodes as the server gives them: what of their show's has a picture. e4's show has none; e5 has its season's alone;
// wide's has a backdrop alone; own has a picture itself. alt is an episode's other version, which a list of ids leaves out.
const POSTER = { SeriesId: 's1', SeriesPrimaryImageTag: 'tp', ParentPrimaryImageItemId: 'n1', ParentPrimaryImageTag: 'tn' };
const EPISODES = {
    e1: POSTER,
    e2: Object.assign({ ParentBackdropItemId: 's1', ParentBackdropImageTags: ['tb'] }, POSTER),
    e3: Object.assign({ SeriesThumbImageTag: 'tt', ParentBackdropItemId: 's1', ParentBackdropImageTags: ['tb'] }, POSTER),
    e4: { SeriesId: 's1', ParentBackdropImageTags: [] },
    e5: { SeriesId: 's1', ParentPrimaryImageItemId: 'n1', ParentPrimaryImageTag: 'tn' },
    wide: { SeriesId: 's1', ParentBackdropItemId: 's1', ParentBackdropImageTags: ['tb'] },
    alt: POSTER, own: Object.assign({ ImageTags: { Primary: 'x' } }, POSTER),
    e6: Object.assign({ ParentThumbItemId: 'p1', ParentThumbImageTag: 'tpt' }, POSTER)
};
// A page with cards as cardBuilder draws them: draw([id, o]...) puts each in and sends its icon and its padder the
// animationstart that the script's style rules would (jsdom runs no animations). An icon stands in the picture area
// where the card has no picture (o.src), in the padder where it has one. opts.hold: the server answers at release();
// opts.fails: no image
// loads ('image'), the first doesn't ('once'), or the request fails ('request').
// opts.row: what Jellyfin's Next Up answer, which it drew the cards from, said of episodes (id -> the item's fields); the
// server's answers now are EPISODES'. opts.older: yesterday's answer, still cached. opts.elsewhere: not the home page.
const cardsPage = async (fixes, opts = {}) => {
    const asked = [], loads = [];
    let release = () => {};
    const held = opts.hold ? new Promise(r => { release = r; }) : Promise.resolve();
    const s = await setup(fixes, {
        react: !!opts.row,
        before: w => {
            Object.assign(w.ApiClient, {
                getItems: (user, o) => {
                    asked.push(o.Ids);
                    return opts.fails === 'request' ? Promise.reject(new Error('offline')) :
                        held.then(() => ({ Items: o.Ids.split(',').filter(id => EPISODES[id] && id !== 'alt').map(id => Object.assign({ Id: id }, EPISODES[id])) }));
                },
                getItem: (user, id) => { asked.push(id); return EPISODES[id] ? held.then(() => Object.assign({ Id: id }, EPISODES[id])) : Promise.reject(new Error('404')); },
                getScaledImageUrl: (id, o) => 'http://srv/Items/' + id + '/Images/' + o.type + '?tag=' + o.tag + '&maxWidth=' + o.maxWidth
            });
            w.Image = class {
                set src(v) { this.url = v; loads.push(v); setTimeout(() => this[opts.fails === 'image' || (opts.fails === 'once' && loads.length === 1) ? 'onerror' : 'onload'](), 0); }
                get src() { return this.url; }
            };
        }
    });
    const { w, doc } = s;
    if (opts.row) {
        const client = jellyfinQueries(w);
        renderReact(w, client);
        await wait(20);
        const answer = row => ({ Items: Object.keys(row).map(id => Object.assign({ Id: id }, row[id])) });
        client.setQueryData(['User', 'user', 'NextUp', { nextUpDateCutoff: 'today' }], answer(opts.row));
        client.setQueryData(['User', 'user', 'NextUp', { nextUpDateCutoff: 'yesterday' }], answer(opts.older || {}), { updatedAt: Date.now() - 80000000 });
    }
    const grid = doc.body.appendChild(doc.createElement('main'));
    grid.className = opts.elsewhere ? '' : 'homeSectionsContainer';
    const draw = async (...cards) => {
        grid.innerHTML = cards.map(([id, o = {}]) => {
            const icon = '<span class="cardImageIcon material-icons tv"></span>';
            return `<div class="card ${o.shape || 'overflowBackdrop'}Card" data-id="${id}" data-type="${o.type || 'Episode'}"><div class="cardPadder">${o.src ? icon : ''}</div>` +
                `<a class="cardImageContainer${o.src ? ' lazy" data-src="' + o.src : ''}">${o.src ? '' : icon}</a></div>`;
        }).join('');
        doc.querySelectorAll('.cardImageIcon, .cardPadder').forEach(el => animateShown(w, el));
        await wait(20);
    };
    const again = async () => { doc.querySelectorAll('.cardImageIcon').forEach(el => animateShown(w, el)); await wait(20); }; // the page shown again
    const shown = () => [...doc.querySelectorAll('.cardImageContainer')].map(c => {
        const icon = c.querySelector('.cardImageIcon');
        const m = icon && icon.classList.contains('wcf-episode-picture') && /Items\/(\w+)\/Images\/(\w+)\?tag=(\w+)/.exec(icon.style.backgroundImage);
        return m ? m.slice(1).join(':') : (icon ? 'icon' : 'own');
    }).join();
    return Object.assign(s, { asked, loads, release: () => { release(); return wait(20); }, draw, again, shown, count: () => appliedCount(w, 'episode-poster') });
};
const POSTER_OF_SHOW = 'http://srv/Items/s1/Images/Primary?tag=tp', ITS_OWN = 'http://srv/Items/e1/Images/Primary?tag=x';

test('episode-poster', async check => {
    const p = await cardsPage(['episode-poster']);
    await p.draw(['e1'], ['e2'], ['e3'], ['e4'], ['e5'], ['e6'], ['e1', { src: ITS_OWN }]);
    check('episode-poster: the show\'s poster, but its backdrop or thumb first, the season\'s poster last; no picture: the icon stays', p.shown() === 's1:Primary:tp,s1:Backdrop:tb,s1:Thumb:tt,icon,n1:Primary:tn,p1:Thumb:tpt,own', p.shown());
    check('episode-poster: one request for the cards shown together, counted once, nothing told (fix mode)', p.asked.join('|') === 'e1,e2,e3,e4,e5,e6' && p.count() === 1 && !checks(p.posts).length &&
        appliedDetails(p.w, 'episode-poster')[0] === 'showed the show\'s picture on 5 episodes without one', p.asked.join('|') + ' ' + appliedDetails(p.w, 'episode-poster'));
    check('episode-poster: a card on a page hidden by then (no width, as in jsdom) still asks for a picture of some width', p.loads.every(u => /maxWidth=500$/.test(u)), p.loads[0]);
    await p.draw(['e1', { shape: 'overflowPortrait' }], ['e1', { type: 'Movie' }]);
    check('episode-poster: tall cards and other items left alone, nothing asked', p.shown() === 'icon,icon' && p.asked.length === 1);
    await p.draw(['e4']);
    check('episode-poster: a show without a picture: nothing counted', p.shown() === 'icon' && p.count() === 1);
    const many = await cardsPage(['episode-poster']);
    await many.draw(...Array.from({ length: 70 }, (x, i) => ['x' + i]));
    check('episode-poster: many cards: 50 episodes a request', many.asked.slice(0, 2).map(a => a.split(',').length).join() === '50,20', many.asked.map(a => a.split(',').length).join());
});
test('episode-poster', async check => {
    // Code review.
    const p = await cardsPage('f=&c=episode-poster', { row: EPISODES });
    await p.draw(['e1', { shape: 'chapterCard overflowBackdrop' }]);
    check('episode-poster: a scene\'s card on an episode\'s page (chaptercardbuilder.js) keeps its icon, and is no bug', p.shown() === 'icon' && !p.asked.length && !checks(p.posts).length, checksOf(p));
    await p.draw(['own']);
    check('episode-poster: an episode with a picture of its own, drawn as an icon for another reason: left alone, no bug', p.shown() === 'icon' && !checks(p.posts).length, checksOf(p));
    await p.draw(['alt'], ['e4'], ['gone']);
    check('episode-poster: an episode\'s other version, which the list leaves out, is asked for by itself; one the server hasn\'t stays', p.shown() === 's1:Primary:tp,icon,icon' && p.asked.slice(-3).join('|') === 'alt,e4,gone|alt|gone', p.shown() + ' ' + p.asked.join('|'));
    const count = p.count(), asked = p.asked.length;
    await p.draw(['e1']);
    await p.again();
    check('episode-poster: a page shown again: its filled cards aren\'t asked for or counted again', p.asked.length === asked + 1 && p.count() === count + 1, p.asked.length - asked + ' ' + (p.count() - count));
});
test('episode-poster', async check => {
    // React's cards show the icon for a moment before their picture (no API client in their first render).
    const p = await cardsPage('f=&c=episode-poster', { hold: true, row: EPISODES });
    await p.draw(['e1']);
    p.doc.querySelector('.cardImageContainer').innerHTML = '';
    await p.release();
    check('episode-poster: an icon gone by the server\'s answer: no bug, nothing counted', !checks(p.posts).length && p.count() === 0, checksOf(p));
    const lost = await cardsPage(['episode-poster']);
    lost.w.setTimeout(() => { lost.doc.querySelector('.cardImageContainer').innerHTML = ''; }, 0);
    await lost.draw(['e1']);
    check('episode-poster: ...or before it is asked: nothing asked, nothing fails', !lost.asked.length && !lost.w.__webClientFixes.failed.length && lost.count() === 0, lost.w.__webClientFixes.failed.join());
    const broken = await cardsPage(['episode-poster'], { fails: 'image' });
    await broken.draw(['e1']);
    await wait(2500);
    check('episode-poster: a picture that doesn\'t load is asked for once more, then the icon stays', broken.shown() === 'icon' && broken.loads.length === 2, broken.loads.join());
    const once = await cardsPage(['episode-poster'], { fails: 'once' });
    await once.draw(['e1']);
    const first = once.shown();
    await wait(1100);
    check('episode-poster: ...and shown when it loads the second time', first === 'icon' && once.shown() === 's1:Primary:tp', first + ' ' + once.shown());
    const offline = await cardsPage(['episode-poster'], { fails: 'request' });
    await offline.draw(['e1']);
    check('episode-poster: a request that fails leaves the icon, and nothing fails', offline.shown() === 'icon' && offline.count() === 0 && !offline.w.__webClientFixes.failed.length);
});
test('episode-poster', async check => {
    const off = await cardsPage(['letter-bar']);
    await off.draw(['e1']);
    check('episode-poster: off: the icon stays (the bug), nothing asked', off.shown() === 'icon' && !off.asked.length && !fixStyles(off.doc).join('').includes('episode'));
    const bug = await cardsPage('f=&c=episode-poster', { row: EPISODES });
    await bug.draw(['e1']);
    check('episode-poster check: an icon where the show has a picture is the bug, and repaired', checksOf(bug) === 'episode-poster:bug' && bug.shown() === 's1:Primary:tp' && bug.count() === 1, checksOf(bug));
    const clean = await cardsPage('f=&c=episode-poster');
    await clean.draw(['e1', { src: ITS_OWN }], ['e2', { src: 'http://srv/Items/s1/Images/Backdrop?tag=tb' }], ['e4'], ['e1', { shape: 'overflowPortrait', src: POSTER_OF_SHOW }]);
    check('episode-poster check: its own picture, a backdrop, a show without one and a tall card tell nothing', !checks(clean.posts).length, checksOf(clean));
    await clean.draw(['e1', { src: POSTER_OF_SHOW }]);
    check('episode-poster check: the show\'s poster on a wide card is a clean pass', checksOf(clean) === 'episode-poster:clean' && clean.count() === 0, checksOf(clean));
    const watch = await cardsPage('f=&w=episode-poster', { row: EPISODES });
    await watch.draw(['e4'], ['e1', { src: POSTER_OF_SHOW }]);
    check('episode-poster watch: nothing to tell', !watch.posts.length);
    await watch.draw(['e1']);
    check('episode-poster watch: the bug reported, the fix back on, the card repaired', checksOf(watch) === 'episode-poster:bug' && modeOf(watch.w, 'episode-poster') === 'fix' && watch.shown() === 's1:Primary:tp', checksOf(watch));
});
test('episode-poster', async check => {
    // Code review: the bug is Jellyfin having the poster and drawing the icon, not the show having a picture by now.
    const cases = [
        ['the show got its poster after Jellyfin\'s row was fetched', 'e1', { e1: { SeriesId: 's1' } }],
        ['a show with a backdrop alone, which the user\'s setting leaves out', 'wide', { wide: EPISODES.wide }],
        ['only yesterday\'s answer has the poster, gone since', 'wide', { wide: EPISODES.wide }, { older: { wide: POSTER } }],
        ['a card on another page, drawn from another answer', 'e1', { e1: POSTER }, { elsewhere: true }]
    ];
    for (const [name, id, row, opts] of cases) {
        const p = await cardsPage('f=&c=episode-poster', { row, ...opts }), w = await cardsPage('f=&w=episode-poster', { row, ...opts });
        await p.draw([id]);
        await w.draw([id]);
        check('episode-poster check: ' + name + ': filled, no word on the bug', p.shown() !== 'icon' && p.count() === 1 && !checks(p.posts).length, p.shown() + ' ' + checksOf(p));
        check('episode-poster watch: ' + name + ': Jellyfin\'s icon stays', w.shown() === 'icon' && w.count() === 0 && !checks(w.posts).length, w.shown() + ' ' + checksOf(w));
    }
    const season = await cardsPage('f=&w=episode-poster', { row: EPISODES });
    await season.draw(['e5']);
    check('episode-poster watch: a season\'s poster passed over is the bug too', checksOf(season) === 'episode-poster:bug' && season.shown() === 'n1:Primary:tn', checksOf(season));
});
