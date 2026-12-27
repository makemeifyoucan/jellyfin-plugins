// ================================================================ back-place (jellyfin-android #2157)
'use strict';
const { appliedCount, appliedDetails, cases, checks, checksOf, modeOf, setup, sleep, test } = require('../shared');

// A window with what jsdom lacks: the Navigation API (an entry a page, each with its key), layout (a page as tall as
// it is given, 800 px of it in view, shown unless hidden) with its scrolling (clamped, its event sent after), and
// ResizeObserver (a page's own box never grows with what it holds, viewContainer.scss 1-8 and site.scss 88-90 v12.4:
// only its children's do). Jellyfin's part is libraryMenu.js's: every page shown that isn't restored goes to the top.
async function placePage(fixes, opts = {}) {
    const p = { y: 0, sizes: [], heard: 0, writes: [] };
    const entries = [{ key: 'k0', url: 'http://srv/web/index.html#/home' }];
    let at = 0, keys = 0, heard = [];
    const pageOf = () => [...p.doc.querySelectorAll('.page')].filter(el => el.getClientRects().length).pop();
    const send = (type, init) => heard.slice().forEach(fn => fn(Object.assign({ type: 'navigate', navigationType: type }, init)));
    const { w, doc, posts } = await setup(fixes, {
        before(win) {
            Object.defineProperty(win, 'scrollY', { get: () => p.y });
            win.innerWidth = 400;
            win.innerHeight = 800;
            Object.defineProperty(win.document.documentElement, 'scrollHeight', { get: () => { const page = pageOf(); return page ? page.__h : 800; } });
            win.scrollTo = (a, b) => {
                const page = pageOf(), to = Math.max(0, Math.min(typeof a === 'object' ? a.top : b, (page ? page.__h : 800) - 800));
                if (typeof a === 'object') { p.writes.push(a.behavior); }
                if (to !== p.y) { p.y = to; win.setTimeout(() => win.dispatchEvent(new win.Event('scroll')), 0); }
            };
            win.Element.prototype.getClientRects = function () { return this.isConnected && !this.closest('.hide') ? [{}] : []; };
            win.ResizeObserver = class { constructor(fn) { this.fn = fn; } observe(el) { p.sizes.push({ fn: this.fn, el, of: this }); } disconnect() { p.sizes = p.sizes.filter(s => s.of !== this); } };
            [win, win.document].forEach(o => ['addEventListener', 'removeEventListener'].forEach((name, i) => {
                const own = o[name];
                o[name] = function (type) { if (/^(pageshow|pointerdown|wheel|keydown|resize)$/.test(type)) { p.heard += i ? -1 : 1; } return own.apply(this, arguments); };
            }));
            if (!opts.noApi) { win.navigation = { get currentEntry() { return entries[at]; }, addEventListener(type, fn) { if (type === 'navigate') { heard.push(fn); } } }; }
            if (opts.tv) { win.document.documentElement.className = 'layout-tv'; }
        }
    });
    Object.assign(p, { w, doc, posts, listening: p.heard });
    const go = () => w.history.replaceState(null, '', entries[at].url);
    // Jellyfin's older pages have a container of their own (viewContainer.js 10-14).
    const old = ['itemDetailPage', 'listPage', 'lyricPage'], kept = doc.createElement('div');
    kept.className = 'mainAnimatedPages';
    doc.body.appendChild(kept);
    p.page = (id, h, html) => {
        const el = doc.createElement('div');
        el.id = id; el.className = 'page'; el.__h = h; el.innerHTML = html || '<div></div>';
        return (old.includes(id) ? kept : doc.body).appendChild(el);
    };
    p.grow = (el, h) => { el.__h = h; p.sizes.filter(s => s.el.parentNode === el).forEach(s => s.fn()); };
    p.scroll = async y => { w.scrollTo(0, y); await sleep(5); };
    p.push = hash => {
        const url = 'http://srv/web/index.html' + hash;
        send('push', { destination: { url, key: '' } });
        entries.splice(++at, entries.length, { key: 'k' + ++keys, url });
        go();
    };
    p.replace = () => send('replace', { destination: { url: entries[at].url, key: '' } });
    p.back = (by = -1) => { send('traverse', { destination: entries[at + by] }); at += by; go(); };
    p.show = (el, isRestored) => { el.dispatchEvent(new w.CustomEvent('pageshow', { bubbles: true, detail: { isRestored } })); if (!isRestored) { w.scrollTo(0, 0); } };
    // Another page in place of the one shown, which goes; put shows it too.
    p.swap = el => doc.querySelectorAll('.page').forEach(o => { if (o !== el) { o.remove(); } });
    p.put = (id, h, html) => { const el = p.page(id, h, html); p.swap(el); p.show(el); };
    p.open = async (hash, id, h, html) => { p.push(hash); p.put(id, h, html); await sleep(5); };
    // Home left at y, an item opened; then Back, Home built again: empty, then whole after 200 ms (or at once).
    p.leave = async (y = 694, html) => { const el = p.page('indexPage', 2000, html); p.show(el, false); await p.scroll(y); await p.open('#/details?id=a', 'itemDetailPage', 900); };
    p.home = async (h = 2000, o = {}) => {
        p.back();
        const spinner = o.spin && spinning(p);
        const el = p.page('indexPage', o.whole ? h : 800, o.html);
        p.swap(el);
        p.show(el, !!o.restored);
        if (o.y !== undefined) { p.y = o.y; }
        await sleep(200);
        p.before = p.y; // before it is whole
        p.anchor = doc.documentElement.style.overflowAnchor;
        if (!o.whole) { p.grow(el, h); }
        if (spinner) { spinner.classList.remove('mdlSpinnerActive'); }
        return el;
    };
    return p;
}
const paging = later => `<div class="paging"><button class="btnPreviousPage"${later ? '' : ' disabled'}></button></div>`;
const spinning = p => { const s = p.doc.createElement('div'); s.className = 'docspinner mdlSpinnerActive'; return p.doc.body.appendChild(s); };
const tabs = open => [0, 1].map(i => `<div class="pageTabContent${i === open ? ' is-active' : ''}" data-index="${i}"></div>`).join('');

test('back-place', async check => {
    const [on, off] = await Promise.all([placePage(['back-place']), placePage([])]);
    const html = on.doc.documentElement;
    html.style.overflowAnchor = 'auto';
    await Promise.all([on, off].map(async p => {
        await p.leave();
        await p.home();
        await sleep(50);
    }));
    const anchors = [on.anchor, html.style.overflowAnchor];
    check('back-place: Home built again after Back: at the top while it is too short, back where it was left in the frame after it is tall enough, told once, nothing reported',
        on.before === 0 && on.y === 694 && appliedDetails(on.w, 'back-place').join() === '/home: 0 to 694 px' && !checks(on.posts).length, `${on.before} ${on.y} ${appliedDetails(on.w, 'back-place')}`);
    check('back-place: scrolled at once, not smoothly', on.writes.length > 0 && on.writes.every(b => b === 'instant'), on.writes.join());
    await sleep(900);
    anchors.push(html.style.overflowAnchor);
    await sleep(200);
    anchors.push(html.style.overflowAnchor);
    check('back-place: the browser\'s scroll anchoring off from that scroll until the page has been still for a second, then as it was', anchors.join() === 'auto,none,none,auto', anchors.join());
    check('back-place: ...and nothing listened to any longer but the scrolling and the navigations', on.heard === on.listening && !on.sizes.length, `${on.heard} ${on.listening}`);
    check('back-place: off: Home stays at the top (the bug the fix is for)', off.y === 0);
    await on.scroll(300);
    await sleep(3000);
    check('back-place: once a visit: scrolled away after it, the page stays there', on.y === 300 && appliedCount(on.w, 'back-place') === 1, on.y);
    const tapped = await placePage(['back-place']);
    await tapped.leave();
    await tapped.home();
    await sleep(50);
    const held = tapped.doc.documentElement.style.overflowAnchor;
    tapped.w.dispatchEvent(new tapped.w.Event('pointerdown'));
    check('back-place: a tap before the page is still: the anchoring back on at once, nothing listened to', held === 'none' && !tapped.doc.documentElement.style.overflowAnchor && tapped.heard === tapped.listening && !tapped.sizes.length,
        `${held} ${tapped.doc.documentElement.style.overflowAnchor} ${tapped.heard}`);
    const moved = await placePage(['back-place']);
    await moved.leave();
    await moved.scroll(50);
    await moved.home();
    await sleep(50);
    await moved.scroll(900); // with no touch, wheel or key: a screen reader
    moved.push('#/details?id=b');
    moved.put('itemDetailPage', 900);
    await sleep(5);
    await moved.home();
    await sleep(50);
    check('back-place: scrolled on before the page is still, then left: that place is kept', moved.y === 900, moved.y);
    const redrawn = await placePage(['back-place']); // drawn shorter again after the early scroll: the browser clamps it
    await redrawn.leave();
    const again = await redrawn.home();
    await sleep(50);
    const cut = [];
    for (const h of [800, 1200]) {
        redrawn.grow(again, h);
        await redrawn.scroll(h - 800);
        await sleep(50);
        cut.push(redrawn.y);
        redrawn.grow(again, 2000);
        await sleep(50);
        cut.push(redrawn.y);
    }
    await sleep(1200);
    check('back-place: shorter again after the early scroll, then whole: put back again, told once, the anchoring as it was in the end',
        cut.join() === '0,694,400,694' && appliedCount(redrawn.w, 'back-place') === 1 && !redrawn.doc.documentElement.style.overflowAnchor, `${cut} ${appliedCount(redrawn.w, 'back-place')}`);
    await redrawn.open('#/details?id=b', 'itemDetailPage', 900);
    await redrawn.home();
    await sleep(50);
    check('back-place: ...and its place isn\'t lost', redrawn.y === 694, redrawn.y);
    // Shorter for a moment, its scroll event a frame after: whole again by then, or the early scroll's own event not
    // come yet, or shorter in two steps; a smooth scroll begun meanwhile. clamp: the browser's part.
    const clamp = (p, el, h) => { el.__h = h; p.y = Math.min(p.y, h - 800); p.sizes.filter(s => s.el.parentNode === el).forEach(s => s.fn()); };
    const scrolled = p => p.w.dispatchEvent(new p.w.Event('scroll'));
    await cases(check, async play => ({ p: await placePage(['back-place']), play }), async r => {
        await r.p.leave();
        await r.play(r.p, () => r.p.home());
        await sleep(100);
        r.soon = r.p.y;
        await sleep(1200);
        await r.p.open('#/details?id=b', 'itemDetailPage', 900);
        await r.p.home();
        await sleep(50);
    }, [
        ['back-place: shorter, and whole again before its scroll event: put back, its place kept', [async (p, home) => {
            const el = await home(); await sleep(50); clamp(p, el, 800); p.grow(el, 2000); scrolled(p);
        }], r => r.soon === 694 && r.p.y === 694],
        ['back-place: shorter right after the early scroll, before its own event: the same', [async (p, home) => {
            const el = await home(), to = p.w.scrollTo;
            await new Promise(done => { p.w.scrollTo = a => { to(a); if (p.writes.length % 3 === 0) { p.w.scrollTo = to; done(); } }; });
            clamp(p, el, 800); scrolled(p); await sleep(30); p.grow(el, 2000);
        }], r => r.soon === 694 && r.p.y === 694],
        ['back-place: shorter in two steps: the same', [async (p, home) => {
            const el = await home(); await sleep(50);
            for (const h of [1200, 1000]) { clamp(p, el, h); scrolled(p); await sleep(30); }
            p.grow(el, 2000);
        }], r => r.soon === 694 && r.p.y === 694],
        ['back-place: shorter, and again just before the frame that tries it: the same', [async (p, home) => {
            const el = await home(); await sleep(50); clamp(p, el, 1200); el.__h = 1000; p.y = 200; await sleep(30); p.grow(el, 2000);
        }], r => r.soon === 694 && r.p.y === 694],
        ['back-place: shorter, then scrolled up with no touch, wheel or key: left there, that place kept', [async (p, home) => {
            const el = await home(); await sleep(50); clamp(p, el, 1200); scrolled(p); await sleep(30); await p.scroll(100); p.grow(el, 2000);
        }], r => r.soon === 100 && r.p.y === 100],
        ['back-place: shorter, then scrolled to the top the same way: left there', [async (p, home) => {
            const el = await home(); await sleep(50); clamp(p, el, 1200); scrolled(p); await p.scroll(0); p.grow(el, 2000);
        }], r => r.soon === 0 && r.p.y === 0],
        ['back-place: a smooth scroll begun after the early scroll isn\'t stopped, and its place is kept', [async (p, home) => {
            await home(); await sleep(50); p.writes.length = 0; p.y = 720; scrolled(p); p.stops = p.writes.length; p.y = 900; scrolled(p);
        }], r => r.p.stops === 0 && r.soon === 900 && r.p.y === 900]
    ], r => `${r.soon} ${r.p.y} ${r.p.stops}`);
    const read = await placePage(['back-place']);
    await read.leave();
    await read.home();
    await sleep(50);
    await read.scroll(100);
    check('back-place: scrolled with no touch, wheel or key after the early scroll: the restore over, the anchoring back on at once', !read.doc.documentElement.style.overflowAnchor && read.heard === read.listening && read.y === 100, read.y);
    const tried = await placePage(['back-place']); // a tap between a trial scroll and its scroll event
    await tried.leave();
    await tried.scroll(100);
    await tried.open('#/details?id=b', 'itemDetailPage', 900);
    tried.back();
    tried.put('itemDetailPage', 800);
    await sleep(50);
    const to = tried.w.scrollTo;
    let trials = 0;
    tried.w.scrollTo = (...a) => { to(...a); if (typeof a[0] === 'object' && ++trials === 2) { tried.w.dispatchEvent(new tried.w.Event('pointerdown')); } };
    tried.grow(tried.doc.querySelector('.page'), 850);
    await sleep(50);
    tried.w.scrollTo = to;
    await tried.home();
    tried.back(1);
    tried.put('itemDetailPage', 900);
    await sleep(50);
    check('back-place: a tap on Back just after a trial scroll loses no place', trials === 2 && tried.y === 100, `${trials} ${tried.y}`);
    const many = await placePage(['back-place']);
    let frames = 0;
    const frame = many.w.requestAnimationFrame;
    many.w.requestAnimationFrame = fn => { frames++; return frame.call(many.w, fn); };
    await many.leave();
    const el = await many.home(900);
    await sleep(50);
    const before = frames;
    for (let i = 0; i < 5; i++) { el.appendChild(many.doc.createElement('div')); many.grow(el, 910 + i); }
    await sleep(5);
    check('back-place: many changes before a frame: one try in it', frames - before === 1, frames - before);
    await sleep(1200); // every restore over before the windows close
});
test('back-place', async check => {
    const p = await placePage(['back-place']);
    await p.leave();
    await p.home(2000, { whole: true });
    check('back-place: a page whole in its first frame: put back in it', p.y === 694 && appliedCount(p.w, 'back-place') === 1, p.y);
    const near = await placePage(['back-place']);
    await near.leave();
    await near.home(2000, { whole: true, restored: true, y: 680 });
    await sleep(1500);
    check('back-place: a page the browser put back by itself: left as it is', near.y === 680 && appliedCount(near.w, 'back-place') === 0 && near.heard === near.listening, near.y);
    const short = await placePage(['back-place']);
    await short.leave();
    await short.home(1200);
    await sleep(900);
    const before = short.y;
    await sleep(300);
    check('back-place: a page shorter than it was: as far down as it goes, once still', before === 0 && short.y === 400 && appliedDetails(short.w, 'back-place').join() === '/home: 0 to 400 px', `${before} ${short.y}`);
});
test('back-place', async check => {
    const p = await placePage(['back-place']);
    await p.leave();
    const el = await p.home(1200);
    for (let i = 1; i <= 4; i++) { await sleep(700); p.grow(el, 1200 + i * 50); }
    const growing = p.y;
    await sleep(700);
    el.appendChild(p.doc.createElement('div'));
    await sleep(700);
    const swapped = p.y;
    await sleep(400);
    check('back-place: a page that stays too short: every change (a height, a child added) starts the second again', growing === 0 && swapped === 0 && p.y === 600, `${growing} ${swapped} ${p.y}`);
    const part = await placePage(['back-place']); // tall enough to scroll in its first frame, not to its place
    await part.leave();
    const half = await part.home(1200, { whole: true });
    const first = part.y;
    part.grow(half, 2000);
    await sleep(50);
    check('back-place: not all there in its first frame: left at the top until it is', first === 0 && part.y === 694, `${first} ${part.y}`);
    const cards = await placePage(['back-place']);
    await cards.leave();
    const home = await cards.home(2000, { html: '<div class="card"></div>' });
    for (let i = 0; i < 4; i++) { await sleep(300); home.firstChild.classList.toggle('lazy'); }
    check('back-place: a card\'s class changing as its picture loads doesn\'t', cards.y === 694, cards.y);
});
test('back-place', async check => {
    // What a page has to be before its place is put back: each kept from it, then given it.
    await cases(check, async (before, after, o = {}) => ({ p: await placePage(['back-place']), before, after, o }), async r => {
        await r.p.leave(694, r.o.html);
        r.el = await r.p.home(2000, { html: r.o.again || r.o.html });
        r.x = r.before(r.p, r.el);
        await sleep(2500);
        r.held = r.p.y;
        r.after(r.p, r.el, r.x);
        await sleep(1200);
    }, [
        ['back-place: Jellyfin\'s spinner showing: not until it hides', [p => spinning(p), (p, el, s) => s.classList.remove('mdlSpinnerActive')], r => r.held === 0 && r.p.y === 694],
        ['back-place: another width (the phone turned): not until it is back', [p => { p.w.innerWidth = 800; p.w.dispatchEvent(new p.w.Event('resize')); }, p => { p.w.innerWidth = 400; p.w.dispatchEvent(new p.w.Event('resize')); }], r => r.held === 0 && r.p.y === 694],
        ['back-place: the page hidden: not until it is shown', [(p, el) => { el.classList.add('hide'); return p.page('other', 2000); }, (p, el, other) => { other.remove(); el.classList.remove('hide'); }], r => r.held === 0 && r.p.y === 694],
        ['back-place: another tab open than it was left on: not until that one opens', [() => {}, (p, el) => { el.children[0].classList.remove('is-active'); el.children[1].classList.add('is-active'); }, { html: tabs(1), again: tabs(0) }], r => r.held === 0 && r.p.y === 694],
        ['back-place: on the tab it was left on: at once', [() => {}, () => {}, { html: tabs(1) }], r => r.held === 694]
    ], r => `${r.held} ${r.p.y}`);
    const p = await placePage(['back-place']); // Home's tabs stay in the header on a library page, which has none
    p.doc.body.insertAdjacentHTML('beforeend', '<div class="skinHeader"><button class="emby-tab-button emby-tab-button-active" data-index="1"></button></div>');
    await p.leave();
    p.doc.querySelector('.emby-tab-button').setAttribute('data-index', '0');
    await p.home();
    await sleep(1100);
    check('back-place: the header\'s tabs aren\'t the page\'s', p.y === 694, p.y);
    const clamped = await placePage(['back-place']); // a switch to a shorter tab moves the page: the place is that tab's
    const home = clamped.page('indexPage', 2000, tabs(0));
    clamped.show(home, false);
    await clamped.scroll(694);
    home.children[0].classList.remove('is-active');
    home.children[1].classList.add('is-active');
    home.__h = 1100;
    await clamped.scroll(300);
    await clamped.open('#/details?id=a', 'itemDetailPage', 900);
    await clamped.home(2000, { html: tabs(1) });
    await sleep(1100);
    check('back-place: a switch to a shorter tab: that tab\'s place', clamped.y === 300, clamped.y);
});
test('back-place', async check => {
    // Whatever ends a restore, half a second into it, the page too short for its place yet: no jump after it, nothing
    // listened to. The first row, nothing.
    const event = type => p => p.doc.dispatchEvent(new p.w.Event(type, { bubbles: true }));
    const hide = p => { Object.defineProperty(p.doc, 'hidden', { value: true, configurable: true }); event('visibilitychange')(p); };
    await cases(check, async end => ({ p: await placePage(['back-place']), end }), async r => {
        await r.p.leave();
        await r.p.home(1200);
        await sleep(500);
        r.end(r.p);
        r.over = r.p.heard === r.p.listening;
        await sleep(3000);
    }, [
        ['back-place: nothing done meanwhile: as far down as it goes', () => {}, r => !r.over && r.p.y === 400],
        ...['pointerdown', 'wheel', 'keydown'].map(type => [`back-place: ${type}: given up`, event(type), r => r.over && r.p.y === 0]),
        ['back-place: the page hidden (another app): given up', hide, r => r.over && r.p.y === 0],
        ['back-place: a dialog opened (the same address pushed): given up', p => p.push('#/home'), r => r.over && r.p.y === 0],
        ['back-place: the entry replaced: given up', p => p.replace(), r => r.over && r.p.y === 0],
        ['back-place: a move of the mouse, a press released: not', p => ['pointermove', 'pointerup', 'keyup'].forEach(t => event(t)(p)), r => !r.over && r.p.y === 400]
    ].map(([name, end, ok]) => [name, [end], ok]), r => `${r.over} ${r.p.y}`);
    const slow = await placePage(['back-place']);
    await slow.leave();
    const home = await slow.home(800);
    for (let i = 0; i < 13; i++) { await sleep(730); home.appendChild(slow.doc.createElement('div')); }
    const before = slow.heard > slow.listening;
    await sleep(600);
    slow.grow(home, 2000);
    await sleep(3000);
    check('back-place: still loading ten seconds after Back: given up', before && slow.y === 0 && slow.heard === slow.listening, `${before} ${slow.y}`);
});
test('back-place', async check => {
    // Which navigations put a place back, and which places are kept.
    await cases(check, async (play, opts) => ({ p: await placePage(['back-place'], opts), play }), async r => {
        await r.play(r.p);
        await sleep(1500);
    }, [
        ['back-place: left 20 px down: not worth it', [async p => { await p.leave(20); await p.home(); }], r => r.p.y === 0 && r.p.heard === r.p.listening],
        ['back-place: left 21 px down: put back', [async p => { await p.leave(21); await p.home(); }], r => r.p.y === 21],
        ['back-place: the TV layout: left alone', [async p => { await p.leave(); await p.home(); }, { tv: true }], r => r.p.y === 0 && r.p.heard === r.p.listening],
        ['back-place: the TV layout picked after a place was kept: left alone', [async p => { await p.leave(); p.doc.documentElement.className = 'layout-tv'; await p.home(); }], r => r.p.y === 0 && r.p.heard === r.p.listening],
        ['back-place: a browser without the Navigation API: nothing', [async p => { await p.leave(); await p.home(); }, { noApi: true }], r => r.p.y === 0 && !r.p.w.__webClientFixes.failed.length],
        ['back-place: Home opened anew (a push): at its top', [async p => { await p.leave(); await p.open('#/home', 'indexPage', 2000); }], r => r.p.y === 0],
        ['back-place: a dialog closed (Back at the same address): left where it is', [async p => { const el = p.page('indexPage', 2000); p.show(el, false); await p.scroll(694); p.push('#/home'); await p.scroll(100); p.back(); }], r => r.p.y === 100 && r.p.heard === r.p.listening],
        ['back-place: Forward too', [async p => { await p.leave(); await p.scroll(90); await p.home(2000, { whole: true }); p.back(1); p.put('itemDetailPage', 900); }], r => r.p.y === 90],
        ['back-place: a page shown late, at another address: not taken for it', [async p => { await p.leave(); p.back(); p.w.history.replaceState(null, '', '#/details?id=b'); p.put('itemDetailPage', 2000); }], r => r.p.y === 0],
        ['back-place: a second page shown there, the first one gone: not taken for it', [async p => { await p.leave(); (await p.home(800)).classList.add('hide'); p.show(p.page('other', 2000)); await sleep(10000); }], r => r.p.y === 0],
        ['back-place: a second Back before the page loads loses no place', [async p => {
            await p.leave();
            await p.scroll(100);
            await p.open('#/details?id=b', 'itemDetailPage', 900);
            await p.scroll(50);
            p.back();
            p.put('itemDetailPage', 800); // at the top, still empty
            await sleep(100);
            await p.home(2000, { whole: true });
            p.back(1);
            p.put('itemDetailPage', 900);
        }], r => r.p.y === 100],
        ['back-place: given up at a tap on a card: left at the top, so back at the top', [async p => { await p.leave(); await p.home(); p.w.dispatchEvent(new p.w.Event('pointerdown')); await p.open('#/details?id=b', 'itemDetailPage', 900); await p.home(); }], r => r.p.y === 0],
        ['back-place: a tap on Back before the page loads loses no place', [async p => { await p.leave(); await p.scroll(100); await p.open('#/details?id=b', 'itemDetailPage', 900); p.back(); p.put('itemDetailPage', 800); p.w.dispatchEvent(new p.w.Event('pointerdown')); await p.home(); p.back(1); p.put('itemDetailPage', 900); }], r => r.p.y === 100],
        ['back-place: another tab opened, the page not moved: that tab\'s place', [async p => {
            const el = p.page('indexPage', 2000, tabs(0)); p.show(el, false); await p.scroll(694);
            el.children[0].classList.remove('is-active'); el.children[1].classList.add('is-active');
            await p.open('#/details?id=a', 'itemDetailPage', 900);
            await p.home(2000, { html: tabs(1) });
        }], r => r.p.y === 694],
        ['back-place: a link followed before the page opened shows: the place of the page still up isn\'t its own', [async p => {
            p.show(p.page('indexPage', 2000), false); await p.scroll(694); p.push('#/details?id=b');
            await p.open('#/details?id=c', 'itemDetailPage', 900);
            p.back(); p.put('itemDetailPage', 2000);
        }], r => r.p.y === 0],
        ['back-place: a link tapped before the page gone back to shows: its place stays', [async p => {
            await p.leave(); await p.scroll(50); p.back(); p.w.dispatchEvent(new p.w.Event('pointerdown'));
            await p.open('#/details?id=b', 'itemDetailPage', 900);
            await p.home();
        }], r => r.p.y === 694],
        ['back-place: Lyrics, showing another song since: left alone', [async p => {
            await p.open('#/lyrics', 'lyricPage', 2000); await p.scroll(694);
            await p.open('#/details?id=a', 'itemDetailPage', 900);
            p.back(); p.put('lyricPage', 2000);
        }], r => r.p.y === 0 && r.p.heard === r.p.listening],
        ['back-place: the page still up scrolled before the one gone back to shows: that one\'s place stays', [async p => {
            await p.leave(); await p.scroll(50); p.back(); p.w.dispatchEvent(new p.w.Event('pointerdown')); await p.scroll(90);
            await p.open('#/details?id=b', 'itemDetailPage', 900);
            await p.home();
        }], r => r.p.y === 694],
        ['back-place: another item\'s page still up scrolled before this one\'s shows: not its place', [async p => {
            await p.open('#/details?id=a', 'itemDetailPage', 2000); p.push('#/details?id=b'); await p.scroll(694);
            await p.open('#/details?id=c', 'itemDetailPage', 900);
            p.back(); p.put('itemDetailPage', 2000);
        }], r => r.p.y === 0],
        ['back-place: Favorites opened from Home, Home not left: its own place', [async p => {
            p.show(p.page('indexPage', 2000), false); await p.scroll(300); p.push('#/home?tab=1'); await p.scroll(694);
            await p.open('#/details?id=a', 'itemDetailPage', 900);
            await p.home();
        }], r => r.p.y === 694],
        ['back-place: a tab of the dashboard\'s user page, which is in the path, the page not left: its place', [async p => {
            await p.open('#/dashboard/users/u1/profile', 'usersEditPage', 2000); p.push('#/dashboard/users/u1/access'); await p.scroll(694);
            await p.open('#/dashboard/logs', 'logsPage', 900);
            p.back(); p.put('usersEditPage', 2000);
        }], r => r.p.y === 694],
        ['back-place: scrolled after Back with no touch, wheel or key (a screen reader, a fling): left there', [async p => { await p.leave(); await p.home(); await p.scroll(1100); }], r => r.p.y === 1100 && r.p.heard === r.p.listening],
        ['back-place: a list left on its second page, built again on its first: left at the top', [async p => {
            await p.open('#/list?genreId=g', 'listPage', 2000, paging(true)); await p.scroll(694);
            await p.open('#/details?id=a', 'itemDetailPage', 900);
            p.back(); p.put('listPage', 2000, paging(false));
        }], r => r.p.y === 0],
        ['back-place: a list left on its first page: put back', [async p => {
            await p.open('#/list?genreId=g', 'listPage', 2000, paging(false)); await p.scroll(694);
            await p.open('#/details?id=a', 'itemDetailPage', 900);
            p.back(); p.put('listPage', 2000, paging(false));
        }], r => r.p.y === 694],
        ['back-place: a section put in, that grows by itself later: put back', [async p => {
            await p.leave(); const el = await p.home(1200); await sleep(100);
            const s = el.appendChild(p.doc.createElement('div')); await sleep(700); p.early = p.y; el.__h = 2000; p.sizes.filter(o => o.el === s).forEach(o => o.fn()); await sleep(50);
            p.soon = p.y;
        }], r => r.p.early === 0 && r.p.soon === 694],
        ['back-place: every page covered (DogEar\'s screens), scrolled to the top, then left: the place stays', [async p => {
            const el = p.page('indexPage', 2000); p.show(el, false); await p.scroll(694);
            el.classList.add('hide'); p.y = 0; p.w.dispatchEvent(new p.w.Event('scroll')); await sleep(5);
            await p.open('#/details?id=a', 'itemDetailPage', 900);
            await p.home();
        }], r => r.p.y === 694],
        ['back-place: fifty places kept: the fifty-first page back, forgotten', [async p => { await p.leave(); for (let i = 0; i < 49; i++) { await p.open('#/details?id=' + i, 'itemDetailPage', 900); await p.scroll(50); } p.back(-49); await p.home(); }], r => r.p.y === 0],
        ['back-place: ...the fiftieth, kept', [async p => { await p.leave(); for (let i = 0; i < 48; i++) { await p.open('#/details?id=' + i, 'itemDetailPage', 900); await p.scroll(50); } p.back(-48); await p.home(); }], r => r.p.y === 694],
        ['back-place: ...and the one forgotten is the one scrolled longest ago', [async p => { await p.leave(); await p.scroll(50); await p.home(2000, { whole: true }); for (let i = 0; i < 49; i++) { await p.open('#/details?id=' + i, 'itemDetailPage', 900); await p.scroll(50); } p.back(-48); await p.home(); }], r => r.p.y === 694]
    ], r => `${r.p.y} ${r.p.w.__webClientFixes.failed}`);
});
test('back-place', async check => {
    // Checking and watching: what each says, and where it leaves the page. at: put there by a Jellyfin that does.
    const run = async r => { await r.p.leave(r.o.left); await r.p.home(r.o.h, r.o); if (r.o.at !== undefined) { r.p.y = r.o.at; } await sleep(1500); };
    const make = async (query, o = {}) => ({ p: await placePage(query), o });
    const said = (r, what, y, mode) => checksOf(r.p) === what && r.p.y === y && modeOf(r.p.w, 'back-place') === mode;
    const c = 'f=&c=back-place', w = 'f=&w=back-place';
    const early = await Promise.all([c, w].map(async query => { const p = await placePage(query); await p.leave(); await p.home(); await sleep(700); return p; }));
    check('back-place check, watch: tall enough, not still yet: not scrolled, nothing said (a Jellyfin that puts the place back may do so later)',
        early.every(p => p.y === 0 && !checksOf(p) && !p.doc.documentElement.style.overflowAnchor), early.map(p => `${p.y} ${checksOf(p)}`).join());
    await cases(check, make, run, [
        ['back-place check: whole and at its place in its first frame, Jellyfin\'s spinner still up: nothing said', [c, { whole: true, y: 694, spin: true }], r => said(r, '', 694, 'check')],
        ['back-place check: 12.4: the bug, and put back', [c], r => said(r, 'back-place:bug', 694, 'check') && appliedCount(r.p.w, 'back-place') === 1],
        ['back-place check: at its place by itself, once still: a clean pass', [c, { at: 690 }], r => said(r, 'back-place:clean', 690, 'check') && appliedCount(r.p.w, 'back-place') === 0],
        ['back-place check: whole in its first frame: put back, nothing said', [c, { whole: true }], r => said(r, '', 694, 'check')],
        ['back-place check: a page Jellyfin kept: put back, nothing said', [c, { restored: true }], r => said(r, '', 694, 'check')],
        ['back-place check: too short for its place: nothing said', [c, { h: 1200 }], r => said(r, '', 400, 'check')],
        ['back-place check: below its place: nothing said', [c, { at: 900 }], r => said(r, '', 900, 'check')],
        ['back-place watch: 12.4: the bug, the fix back on, and put back', [w], r => said(r, 'back-place:bug', 694, 'fix')],
        ['back-place watch: at its place by itself: nothing said', [w, { at: 690 }], r => said(r, '', 690, 'watch')],
        ['back-place watch: whole in its first frame: left at the top', [w, { whole: true }], r => said(r, '', 0, 'watch') && appliedCount(r.p.w, 'back-place') === 0],
        ['back-place watch: too short for its place: left where it was', [w, { h: 1200, at: 100 }], r => said(r, '', 100, 'watch') && appliedCount(r.p.w, 'back-place') === 0]
    ], r => `${checksOf(r.p)} ${r.p.y} ${modeOf(r.p.w, 'back-place')} ${appliedCount(r.p.w, 'back-place')}`);
});
