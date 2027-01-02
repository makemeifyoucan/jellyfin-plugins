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
    // An older page is told what it was opened with, its address's query (viewManager.js 101-123 v12.4): late for it, when late.
    p.told = (type, isRestored, late) => { const at = (late || w.location.hash).slice(1); return new w.CustomEvent(type, { bubbles: true, detail: { isRestored, params: Object.fromEntries(new w.URLSearchParams(at.slice(at.indexOf('?') + 1))) } }); };
    p.show = (el, isRestored, late) => { el.dispatchEvent(kept.contains(el) ? p.told('pageshow', isRestored, late) : new w.CustomEvent('pageshow', { bubbles: true, detail: { isRestored } })); if (!isRestored) { w.scrollTo(0, 0); } };
    // Another page in place of the one shown, which goes; put shows it too.
    p.swap = el => doc.querySelectorAll('.page').forEach(o => { if (o !== el) { o.remove(); } });
    p.put = (id, h, html, late) => { const el = p.page(id, h, html); p.swap(el); p.show(el, undefined, late); };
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
const tap = p => p.w.dispatchEvent(new p.w.Event('pointerdown'));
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
    tap(tapped);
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
    tried.w.scrollTo = (...a) => { to(...a); if (typeof a[0] === 'object' && ++trials === 2) { tap(tried); } };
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
        ['back-place: given up at a tap on a card: left at the top, so back at the top', [async p => { await p.leave(); await p.home(); tap(p); await p.open('#/details?id=b', 'itemDetailPage', 900); await p.home(); }], r => r.p.y === 0],
        ['back-place: a tap on Back before the page loads loses no place', [async p => { await p.leave(); await p.scroll(100); await p.open('#/details?id=b', 'itemDetailPage', 900); p.back(); p.put('itemDetailPage', 800); tap(p); await p.home(); p.back(1); p.put('itemDetailPage', 900); }], r => r.p.y === 100],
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
            await p.leave(); await p.scroll(50); p.back(); tap(p);
            await p.open('#/details?id=b', 'itemDetailPage', 900);
            await p.home();
        }], r => r.p.y === 694],
        ['back-place: Lyrics, showing another song since: left alone', [async p => {
            await p.open('#/lyrics', 'lyricPage', 2000); await p.scroll(694);
            await p.open('#/details?id=a', 'itemDetailPage', 900);
            p.back(); p.put('lyricPage', 2000);
        }], r => r.p.y === 0 && r.p.heard === r.p.listening],
        ['back-place: the page still up scrolled before the one gone back to shows: that one\'s place stays', [async p => {
            await p.leave(); await p.scroll(50); p.back(); tap(p); await p.scroll(90);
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

// ---- lists (/list) and tabs

// A /list page as Jellyfin builds it (list.js, emby-itemscontainer.js, alphaPicker.js v12.4): 250 films, 25 to a letter
// from A to J, or as many as o says; its page of results and letter in its own variables, both forgotten with the page.
// Shown and asked for its first answer at once, its letters made right after. size: how many films an answer holds when
// the server gives fewer than asked for; fail: the request, or requests, that get no answer (1: the first); el.version:
// what each film's name ends with, as the server has it when asked. p.asked: each request ('100H'); p.drawn: the first
// film of each drawing.
function filmList(p, o = {}) {
    const total = o.total || 250, limit = o.limit === undefined ? 100 : o.limit, doc = p.doc;
    const el = p.page('listPage', 800, '<div class="paging"></div><div class="alphaPicker"></div><div class="itemsContainer"></div>');
    const [bar, letters, list] = el.children;
    let start = 0, letter = null, loading = false;
    const shown = () => doc.querySelector('.alphaPickerButton-selected');
    p.asked = p.asked || [];
    p.drawn = p.drawn || [];
    p.w.localStorage.setItem('user-libraryPageSize', limit);
    let paused = false, late = false, count = 0;
    const button = (name, off, click) => { const b = bar.appendChild(doc.createElement('button')); b.className = name; b.disabled = off; b.addEventListener('click', click); };
    const turn = by => { if (!loading) { start = Math.max(0, start + by); list.refreshItems().then(() => p.w.scrollTo(0, 0)); } };
    list.fetchData = async () => {
        loading = true;
        p.asked.push(start + (letter || ''));
        const from = start, all = Array.from({ length: total }, (_, i) => String.fromCharCode(65 + Math.floor(i / 25)) + i).filter(f => !letter || f[0] === letter);
        const version = el.version || '', refused = [].concat(o.fail).includes(++count) || el.refused;
        await sleep(el.slow || o.slow || 1);
        if (refused) { loading = false; throw new Error('no connection'); }
        bar.innerHTML = '';
        if (limit && limit < all.length) {
            button('btnPreviousPage', !from, () => turn(-limit));
            button('btnNextPage', from + limit >= all.length, () => turn(limit));
        }
        loading = false;
        return { Items: all.slice(from, from + (o.size === undefined ? limit || total : o.size)).map(f => f + version), StartIndex: from, TotalRecordCount: all.length };
    };
    list.__proto__ = Object.create(Object.getPrototypeOf(list), { refreshItems: { configurable: true, writable: true, value() { // as emby-itemscontainer's prototype has it
        late = paused;
        return paused ? Promise.resolve() : this.fetchData().then(answer => { p.drawn.push(answer.Items[0]); p.grow(el, 2000); }).catch(() => {});
    } } });
    // Another page over it, and it again as viewContainer.js kept it.
    el.leave = () => { paused = true; el.classList.add('hide'); };
    el.again = (y, first) => { doc.querySelectorAll('.page').forEach(o => o.classList.toggle('hide', o !== el)); p.show(el, true); p.y = y || 0; if (first) { first(); } paused = false; if (late) { list.refreshItems(); } };
    p.swap(el);
    el.dispatchEvent(p.told('pagebeforeshow', false));
    p.show(el, false);
    if (o.before) { o.before(el); }
    list.refreshItems();
    'ABCDEFGHIJ'.split('').forEach(l => {
        const b = letters.appendChild(doc.createElement('button'));
        b.className = 'alphaPickerButton'; b.dataset.value = l;
        b.addEventListener('click', () => {
            const on = shown();
            if (o.stuck) { list.refreshItems(); return; }
            letter = letter === l ? null : l;
            if (on) { on.classList.remove('alphaPickerButton-selected'); }
            if (letter) { b.classList.add('alphaPickerButton-selected'); }
            start = 0;
            list.refreshItems();
        });
    });
    el.ask = () => list.refreshItems();
    return el;
}
const press = async (p, what) => { p.doc.querySelector(what.length > 1 ? what : `.alphaPickerButton[data-value="${what}"]`).click(); await sleep(20); };
const LIST = '#/list?genreId=g';
// The list opened as first says, each of presses made, scrolled to y; a film opened; Back, the list built again as o says.
async function listBack(p, presses, y, o, first) {
    p.push(LIST);
    filmList(p, first);
    await sleep(20);
    for (const what of presses) { await press(p, what); }
    if (y !== undefined) { await p.scroll(y); }
    await p.open('#/details?id=a', 'itemDetailPage', 900);
    p.asked = [];
    p.drawn = [];
    p.back();
    return filmList(p, o);
}
const letterOn = p => (p.doc.querySelector('.alphaPickerButton-selected') || { dataset: {} }).dataset.value;
// A film opened over a list Jellyfin keeps.
async function over(p, el, id) {
    el.leave();
    p.push('#/details?id=' + id);
    const film = p.page('itemDetailPage', 900);
    p.show(film, false);
    await sleep(5);
    return film;
}
// The same list opened twice, Jellyfin keeping one page for both: first's presses, scrolled to y, a film, the list again
// and later's presses, another film. Back three times goes to the first.
async function openedTwice(p, first, later, y, o) {
    p.push(LIST);
    const el = filmList(p, o);
    await sleep(20);
    for (const what of first) { await press(p, what); }
    await p.scroll(y);
    (await over(p, el, 'a')).remove();
    p.push(LIST);
    el.again();
    for (const what of later) { await press(p, what); }
    await p.scroll(500);
    await over(p, el, 'b');
    p.asked = [];
    return el;
}
const NEXT = '.btnNextPage', PREVIOUS = '.btnPreviousPage';
const state = p => `${p.asked} | ${p.drawn} | ${p.y} | ${appliedDetails(p.w, 'back-place')}`;
const TURNED = '/list: the page of results or letter it was left on';

test('back-place', async check => {
    await cases(check, async (play, query) => ({ p: await placePage(query || ['back-place']), play }), async r => {
        r.x = await r.play(r.p);
        await sleep(1500);
        r.p.state = state(r.p);
        tap(r.p); // over, before the window closes
    }, [
        ['back-place: a list left on its second page: drawn once, on that page, at its place', [p => listBack(p, [NEXT], 694)], r => r.p.state === `0,100 | E100 | 694 | ${TURNED}`],
        ['back-place: ...on its third: the same', [p => listBack(p, [NEXT, NEXT], 694)], r => r.p.state === `0,200 | I200 | 694 | ${TURNED}`],
        ['back-place: ...at its very top: that page too, told once', [p => listBack(p, [NEXT])], r => r.p.state === `0,100 | E100 | 0 | ${TURNED}`],
        ['back-place: ...then Next and Previous: from that page', [async p => { await listBack(p, [NEXT], 694); await sleep(1200); await press(p, NEXT); await press(p, PREVIOUS); await press(p, PREVIOUS); }], r => r.p.asked.join() === '0,100,200,100,0' && r.p.drawn.join() === 'E100,I200,E100,A0'],
        ['back-place: a list left with a letter picked: with that letter, at its place', [p => listBack(p, ['H'], 694)], r => r.p.state === `0H | H175 | 694 | ${TURNED}`],
        ['back-place: ...on that letter\'s second page (smaller pages)', [p => listBack(p, ['H', NEXT], 694, { limit: 10 }, { limit: 10 })], r => r.p.state === `0H,10H | H185 | 694 | ${TURNED}`],
        ['back-place: ...then the letter pressed again: every film, as Jellyfin does', [async p => { await listBack(p, ['H'], 694); await sleep(1200); await press(p, 'H'); }], r => r.p.asked.join() === '0H,0'],
        ['back-place: a list left on its first page, no letter: asked for once', [p => listBack(p, [], 694)], r => r.p.state === '0 | A0 | 694 | /list: 0 to 694 px'],
        ['back-place: a list moved on from a letter, back on its first page: asked for once', [p => listBack(p, ['H', 'H', NEXT, PREVIOUS], 694)], r => r.p.state === '0 | A0 | 694 | /list: 0 to 694 px'],
        ['back-place: a tap while the list is held back: its first page, nothing more asked', [async p => { await listBack(p, [NEXT], 694, { slow: 50 }); await sleep(10); tap(p); }], r => r.p.state === '0 | A0 | 0 | '],
        ['back-place: the page it was left on gone since (films deleted): the last there is, at its top', [p => listBack(p, [NEXT, NEXT], 694, { total: 200 })], r => r.p.state === `0,100 | E100 | 0 | ${TURNED}`],
        ['back-place: ...one page left: that one', [p => listBack(p, [NEXT], 694, { total: 90 })], r => r.p.state === '0 | A0 | 0 | '],
        ['back-place: smaller pages picked since: the page that starts there', [p => listBack(p, [NEXT], 694, { limit: 50 })], r => r.p.state === `0,100 | E100 | 694 | ${TURNED}`],
        ['back-place: larger pages: the page that holds it, at its top', [p => listBack(p, [NEXT, NEXT], undefined, { limit: 150 })], r => r.p.state === `0,150 | G150 | 0 | ${TURNED}`],
        ['back-place: ...on that letter\'s second page, the letter gone: the first page, not another\'s second', [p => listBack(p, ['H', NEXT], 694, { limit: 10, stuck: true }, { limit: 10 })], r => r.p.state === '0 | A0 | 0 | '],
        ['back-place: a letter that can\'t be picked any more: not asked for ever', [p => listBack(p, ['H'], 694, { stuck: true })], r => r.p.state === '0 | A0 | 0 | '],
        ['back-place: away and back twice: both times', [async p => {
            await listBack(p, [NEXT], 694); await sleep(1200); await p.open('#/details?id=b', 'itemDetailPage', 900); p.asked = []; p.back(); filmList(p);
        }], r => r.p.asked.join() === '0,100' && r.p.y === 694],
        ['back-place: a letter picked at the top, which scrolls nothing, then Back and Forward: that letter', [async p => {
            p.show(p.page('indexPage', 2000), false); p.push(LIST); filmList(p); await sleep(20); await press(p, 'H');
            p.back(); p.put('indexPage', 2000); p.asked = []; p.drawn = []; p.back(1); filmList(p);
        }], r => r.p.state === `0H | H175 | 0 | ${TURNED}`],
        ['back-place: the list opened anew (a push): its first page', [async p => { await listBack(p, [NEXT], 694); await sleep(1200); p.asked = []; p.push('#/home'); p.put('indexPage', 2000); p.push(LIST); filmList(p); }], r => r.p.asked.join() === '0' && r.p.y === 0],
        ['back-place: the server gives fewer films than asked for: the same page all the same', [p => listBack(p, [NEXT, NEXT], 694, { size: 60 })], r => r.p.state === `0,200 | I200 | 694 | ${TURNED}`],
        ['back-place: ...none, though it says there are some: not pressed for ever', [p => listBack(p, [NEXT], undefined, { size: 0 })], r => r.p.asked.join() === '0,100'],
        ['back-place: no answer for the page it was left on: the first page drawn, and Next goes on from it', [async p => { await listBack(p, [NEXT, NEXT], 694, { fail: 2 }); await sleep(1000); tap(p); await press(p, NEXT); }], r => r.p.asked.join() === '0,200,100' && r.p.drawn.join() === 'A0,E100'],
        ['back-place: ...Previous stays off on that first page', [p => listBack(p, [NEXT], 694, { fail: 2 })], r => r.p.doc.querySelector(PREVIOUS).disabled && r.p.drawn.join() === 'A0'],
        ['back-place: the same list opened twice, Jellyfin keeping one page for both: each on its own page of results', [async p => {
            const el = await openedTwice(p, [NEXT, NEXT], [PREVIOUS], 300); p.back(-3); el.again(500);
        }], r => r.p.asked.join() === '100,200' && r.p.y === 300],
        ['back-place: ...with a letter picked in the later one: cleared', [async p => {
            const el = await openedTwice(p, [], ['H'], 300); p.back(-3); el.again();
        }], r => r.p.asked.join() === '0' && r.p.y === 300],
        ['back-place: a tap on Back as the list\'s first answer comes: its page of results isn\'t forgotten', [async p => {
            await listBack(p, [NEXT], 694, { slow: 50 }); await sleep(10); tap(p); await sleep(60);
            p.back(1); p.put('itemDetailPage', 900); await sleep(5); p.asked = []; p.back(); filmList(p);
        }], r => r.p.asked.join() === '0,100' && r.p.y === 694],
        ['back-place: ...a tap on Back before it asks again: the earlier one isn\'t forgotten', [async p => {
            const el = await openedTwice(p, [NEXT, NEXT], [PREVIOUS], 300);
            p.back(-3); el.again(0, () => tap(p)); await sleep(20);
            p.back(1); el.leave(); p.show(p.page('itemDetailPage', 900), false); await sleep(5);
            p.asked = []; p.back(); el.again();
        }], r => r.p.asked.join() === '100,200' && r.p.y === 300],
        ['back-place: ...no answer to it: the letter and page of results of what it still shows, and Next from there', [async p => {
            const el = await openedTwice(p, [], ['H', NEXT], 300, { limit: 10 });
            el.refused = true; p.back(-3); el.again(); await sleep(20); el.refused = false;
            p.letter = letterOn(p); p.toldBefore = appliedCount(p.w, 'back-place'); await press(p, NEXT);
        }], r => r.p.asked.join() === '0,20H' && r.p.letter === 'H' && r.p.toldBefore === 0],
        ['back-place: ...no answer, once another letter was picked meanwhile: that letter stays', [async p => {
            const el = await openedTwice(p, [], ['H'], 300);
            Object.assign(el, { slow: 50, refused: true }); p.back(-3); el.again(); await sleep(5);
            Object.assign(el, { slow: 0, refused: false }); tap(p); await press(p, 'B'); await sleep(100); p.letter = letterOn(p);
        }], r => r.p.letter === 'B' && r.p.drawn.pop() === 'B25'],
        ['back-place: ...no answer for its page of results, a letter picked meanwhile: Next goes on from that letter\'s first', [async p => {
            const el = await openedTwice(p, [], [NEXT, NEXT], 300, { limit: 10, fail: 5 });
            el.slow = 50; p.back(-3); el.again(); await sleep(60); el.slow = 0; tap(p); await press(p, 'H'); await sleep(100); await press(p, NEXT);
        }], r => r.p.asked.join() === '20,0,0H,10H'],
        ['back-place: ...a slow answer, both on their first page: told once', [async p => {
            const el = await openedTwice(p, [], ['H'], 300); el.slow = 1200; p.back(-3); el.again();
        }], r => r.p.y === 300 && appliedCount(r.p.w, 'back-place') === 1],
        ['back-place: a letter or Next pressed, and Back before its answer: Forward shows what was on the screen', [async p => {
            p.show(p.page('indexPage', 2000), false); p.push(LIST); let el = filmList(p, { limit: 10 }); await sleep(20); await press(p, NEXT); await p.scroll(600);
            p.seen = [];
            for (const what of ['H', NEXT]) {
                el.slow = 50; press(p, what); p.back(); p.put('indexPage', 2000); await sleep(60);
                p.asked = []; p.back(1); el = filmList(p, { limit: 10 }); await sleep(1200); p.seen.push(p.asked.join() + '@' + p.y);
            }
        }], r => r.p.seen.join(' ') === '0,10@600 0,10@600'],
        ['back-place: ...a film opened before its answer: Back shows what was on the screen', [async p => {
            p.push(LIST); const el = filmList(p); await sleep(20); await press(p, NEXT); await p.scroll(600);
            el.slow = 50; press(p, NEXT); await p.open('#/details?id=a', 'itemDetailPage', 900); await sleep(60); p.asked = []; p.back(); filmList(p);
        }], r => r.p.asked.join() === '0,100' && r.p.y === 600],
        ['back-place: ...Next pressed as an older answer comes, the letter\'s still to come: kept', [async p => {
            p.show(p.page('indexPage', 2000), false); p.push(LIST); const el = filmList(p, { limit: 10 }); await sleep(20);
            el.slow = 20; el.ask(); el.slow = 60; press(p, 'H'); await sleep(30); el.slow = 0; press(p, NEXT); await sleep(5);
            p.back(); p.put('indexPage', 2000); await sleep(80); p.asked = []; p.back(1); filmList(p, { limit: 10 });
        }], r => r.p.asked.join() === '0H,10H'],
        ['back-place: a list Jellyfin kept, asking again as it shows, slow and then with no answer: at its place', [async p => {
            p.push(LIST); const el = filmList(p); await sleep(20); await p.scroll(694); await over(p, el, 'a');
            Object.assign(el, { slow: 1500, refused: true }); el.ask(); p.back(); el.again();
        }], r => r.p.y === 694],
        ['back-place: a list asking twice at once as it is put back: the page it was left on', [async p => {
            await listBack(p, [NEXT], 694, { slow: 50, before: el => setTimeout(() => el.ask(), 10) });
        }], r => r.p.drawn.pop() === 'E100' && r.p.y === 694],
        ['back-place: ...the second slower: the same', [async p => {
            await listBack(p, [NEXT], 694, { slow: 50, before: el => setTimeout(() => { el.slow = 300; el.ask(); setTimeout(() => { el.slow = 50; }, 5); }, 10) });
        }], r => r.p.drawn.pop() === 'E100' && r.p.y === 694],
        ['back-place: ...no connection for its page of results: the first page, and Next goes on from it', [async p => {
            await listBack(p, [NEXT], 694, { slow: 50, before: el => { setTimeout(() => el.ask(), 60); setTimeout(() => { el.refused = true; }, 30); } });
            await sleep(1000); tap(p); p.doc.getElementById('listPage').refused = false; p.asked = []; await press(p, NEXT); await sleep(80);
        }], r => r.p.asked.join() === '100'],
        ['back-place: ...a tap before it asks again: the same', [async p => {
            await listBack(p, [NEXT], 694, { slow: 50, fail: [2, 3], before: el => { setTimeout(() => tap(p), 60); setTimeout(() => el.ask(), 70); } });
            await sleep(1000); p.asked = []; await press(p, NEXT); await sleep(80);
        }], r => r.p.asked.join() === '100'],
        ['back-place: ...as a video ends (Next Up): what is so by then, on the page it was left on', [async p => {
            await listBack(p, [NEXT], 694, { slow: 50, before: el => setTimeout(() => { el.version = ' watched'; el.ask(); }, 60) });
        }], r => r.p.drawn.pop() === 'E100 watched' && r.p.y === 694],
        ['back-place: a letter picked, a menu opened before its answer: that letter, after the menu is closed', [async p => {
            p.show(p.page('indexPage', 2000), false); p.push(LIST); const el = filmList(p); await sleep(20);
            el.slow = 50; press(p, 'H'); p.push(LIST); await sleep(80); p.back(); await sleep(20);
            p.back(); p.put('indexPage', 2000); p.asked = []; p.back(1); filmList(p);
        }], r => r.p.asked.join() === '0H'],
        ['back-place: a film showing late over a list Jellyfin kept: not taken for the list', [async p => {
            p.push(LIST); const el = filmList(p); await sleep(20); await press(p, NEXT); await p.scroll(694); await over(p, el, 'a');
            p.back(); el.again(694); await sleep(1200); tap(p);
            p.put('itemDetailPage', 2000, '', '#/details?id=a'); await p.scroll(300); p.open('#/details?id=b', 'itemDetailPage', 900); await sleep(5);
            p.asked = []; p.back(); filmList(p);
        }], r => r.p.asked.join() === '0,100' && r.p.y === 694],
        ['back-place: two quick Backs, the page in between still showing: the list where it was left', [async p => {
            p.push(LIST); filmList(p); await sleep(20); await press(p, NEXT); await p.scroll(694);
            await p.open('#/details?id=a', 'itemDetailPage', 900); await p.open('#/details?id=b', 'itemDetailPage', 900);
            p.asked = []; p.back(); p.back(); p.put('itemDetailPage', 2000, '', '#/details?id=a'); await sleep(30); filmList(p);
        }], r => r.p.asked.join() === '0,100' && r.p.y === 694],
        ['back-place: two quick Backs from one film to another, the one in between still showing: where the earlier was left', [async p => {
            p.push('#/details?id=a'); p.put('itemDetailPage', 2000); await sleep(5); await p.scroll(694);
            await p.open('#/details?id=b', 'itemDetailPage', 2000); await p.open('#/details?id=c', 'itemDetailPage', 900);
            p.back(); p.back(); p.put('itemDetailPage', 1000, '', '#/details?id=b'); await sleep(100); p.put('itemDetailPage', 2000);
        }], r => r.p.y === 694 && !r.p.doc.documentElement.style.overflowAnchor],
        ['back-place: Previous pressed with no touch before it (a screen reader), a restore still due: it stays', [async p => {
            await listBack(p, [NEXT, NEXT], 694, { total: 200 }); await sleep(100); await press(p, PREVIOUS);
        }], r => r.p.asked.join() === '0,100,0'],
        ['back-place: another list asking once more as it is left: as it was', [async p => {
            p.push(LIST); filmList(p); await sleep(20); await press(p, NEXT); await p.scroll(300);
            p.push('#/list?genreId=h'); const other = filmList(p); await sleep(20);
            p.asked = []; p.back(); other.ask(); await sleep(20); p.other = p.asked.join(); filmList(p);
        }], r => r.p.other === '0' && r.p.asked.join() === '0,0,100' && r.p.y === 300],
        ['back-place check: page sizes turned off since: every film is there, no bug told', [p => listBack(p, [NEXT], undefined, { limit: 0 }), 'f=&c=back-place'], r => r.p.asked.join() === '0' && !checksOf(r.p)],
        ['back-place: ...kept as it was left: not asked again', [async p => {
            p.push(LIST); const el = filmList(p); await sleep(20); await press(p, NEXT); await p.scroll(300);
            await over(p, el, 'a');
            p.asked = []; p.back(); el.again(300);
        }], r => r.p.asked.join() === '' && r.p.y === 300],
        ['back-place: Back, Forward and Back before the list asks: where it was left', [async p => {
            p.push(LIST); filmList(p); await sleep(20); await press(p, NEXT); await p.scroll(694); await p.open('#/details?id=a', 'itemDetailPage', 900);
            p.asked = []; p.drawn = []; p.back(); filmList(p, { before(el) { p.back(1); p.back(); p.show(el, false); } });
        }], r => r.p.asked.join() === '0,100'],
        ['back-place check: a list on its second page: put back, the bug told once', [p => listBack(p, [NEXT], 694, { slow: 50 }), 'f=&c=back-place'], r => r.p.state === `0,100 | E100 | 694 | ${TURNED}` && checksOf(r.p) === 'back-place:bug'],
        ['back-place check: ...left at its top: put back, the bug told', [p => listBack(p, [NEXT]), 'f=&c=back-place'], r => r.p.state === `0,100 | E100 | 0 | ${TURNED}` && checksOf(r.p) === 'back-place:bug'],
        ['back-place watch: a list on its second page: the bug, the fix back on, and put back', [p => listBack(p, [NEXT], 694), 'f=&w=back-place'], r => r.p.state === `0,100 | E100 | 694 | ${TURNED}` && checksOf(r.p) === 'back-place:bug' && modeOf(r.p.w, 'back-place') === 'fix'],
        ['back-place watch: a list on its first page: left at the top', [p => listBack(p, [], 694), 'f=&w=back-place'], r => r.p.state === '0 | A0 | 0 | ' && !checksOf(r.p)],
        ['back-place: off: its first page (the bug the fix is for)', [p => listBack(p, [NEXT], 694), []], r => r.p.state === '0 | A0 | 0 | '],
        ['back-place: an older library left with a letter picked, built again without it: not scrolled, another film is there', [async p => {
            const letters = on => tabs(0).replace('></div>', `><div class="alphaPicker"><button class="alphaPickerButton${on ? ' alphaPickerButton-selected' : ''}" data-value="H"></button></div></div>`);
            await p.leave(694, letters(true)); await p.home(2000, { html: letters(false) });
        }], r => r.p.y === 0]
    ], r => r.p.state + ' | ' + checksOf(r.p) + ' | ' + r.p.w.__webClientFixes.failed);
});

// Jellyfin's tabs in the header (emby-tabs.js 66-103, 235-265): picking the tab already open tells its two events at
// once, another one as a click does, the second 120 ms later, with no previousIndex where it is an opening. p.loaded: the tabs that loaded.
function headerTabs(p, panels) {
    const old = p.doc.querySelector('.tabs-viewmenubar');
    if (old) { old.remove(); }
    const el = p.doc.body.appendChild(p.doc.createElement('div'));
    el.className = 'tabs-viewmenubar';
    el.innerHTML = '01'.replace(/\d/g, i => `<button class="emby-tab-button" data-index="${i}"></button>`);
    const tell = (type, to, from) => el.dispatchEvent(new p.w.CustomEvent(type, { detail: { selectedTabIndex: to, previousIndex: from } }));
    let at = 0, opened = false;
    p.loaded = [];
    el.addEventListener('beforetabchange', e => panels.forEach((t, i) => t.classList.toggle('is-active', i === e.detail.selectedTabIndex)));
    el.addEventListener('tabchange', e => p.loaded.push(e.detail.selectedTabIndex));
    el.addEventListener('click', e => el.selectedIndex(+e.target.dataset.index));
    el.triggerTabChange = () => tell('tabchange', at); // emby-tabs.js 314-322
    el.selectedIndex = to => {
        const from = opened || !to ? at : null; // opened on another than the first: before the tabs know which is open
        opened = true;
        at = to;
        tell('beforetabchange', to, from);
        if (to === from) { tell('tabchange', to); } else { setTimeout(() => tell('tabchange', to, from), 120); }
    };
    return el;
}
test('back-place', async check => {
    // Built again as Jellyfin builds each page: told its first tab as it shows (the libraries), twice (Live TV), or only
    // after that (Home).
    const build = { library: (t, show, to) => { t.selectedIndex(to); show(); }, 'Live TV': (t, show, to) => { t.selectedIndex(to); return Promise.resolve().then(() => { t.selectedIndex(to); show(); }); },
        Home: (t, show, to) => { show(); return Promise.resolve().then(() => t.selectedIndex(to)); } };
    const back = async (p, how, o = {}) => {
        await p.leave(o.y === undefined ? 694 : o.y, tabs(o.left === undefined ? 1 : o.left));
        p.back();
        const el = p.page('indexPage', 2000, tabs());
        p.swap(el);
        const t = headerTabs(p, [...el.children]);
        await build[how](t, () => p.show(el, false), o.opens || 0);
        p.soon = p.doc.querySelector('.is-active').getAttribute('data-index');
        if (o.then) { await o.then(t); }
    };
    await cases(check, async (how, o, query) => ({ p: await placePage(query || ['back-place']), how, o }), async r => {
        await back(r.p, r.how, r.o);
        await sleep(1500);
        r.said = `${r.p.soon} | ${r.p.loaded} | ${r.p.y} | ${appliedCount(r.p.w, 'back-place')}`;
        tap(r.p);
    }, [
        ...Object.keys(build).map(how => [`back-place: ${how} left on its second tab: opens on it, the first never loaded, at its place`, [how], r => r.said === '1 | 1 | 694 | 1']),
        ['back-place: ...left at that tab\'s top: the tab, told once', ['library', { y: 0 }], r => r.said === '1 | 1 | 0 | 1'],
        ['back-place: ...then the first tab picked: it opens', ['Home', { then: async t => { await sleep(300); t.selectedIndex(0); } }], r => r.p.loaded.join() === '1,0'],
        ['back-place: left on its first tab: as Jellyfin opens it', ['library', { left: 0 }], r => r.said === '0 | 0 | 694 | 1'],
        ['back-place: ...Live TV, its opening told twice: the other never loaded', ['Live TV', { left: 0, opens: 1 }], r => r.said === '0 | 0 | 694 | 1'],
        ['back-place: left on its first tab, its address opening another: the first', ['library', { left: 0, opens: 1, y: 0 }], r => r.said === '0 | 0 | 0 | 1'],
        ['back-place: ...left 694 px down it: the other never loaded', ['library', { left: 0, opens: 1 }], r => r.said === '0 | 0 | 694 | 1'],
        ['back-place check: another tab: the bug, opened too', ['library', { y: 0 }, 'f=&c=back-place'], r => r.said === '1 | 1 | 0 | 1' && checksOf(r.p) === 'back-place:bug'],
        ['back-place watch: another tab: the bug, the fix back on, and opened', ['library', {}, 'f=&w=back-place'], r => r.said === '1 | 1 | 694 | 1' && checksOf(r.p) === 'back-place:bug']
    ], r => r.said + ' | ' + checksOf(r.p) + ' | ' + r.p.w.__webClientFixes.failed);
    // A tab picked with nothing scrolled, then left by Back: Forward opens that one, not the one it was scrolled on.
    const p = await placePage(['back-place']);
    const films = open => { const el = p.page('indexPage', 2000, tabs(open)); p.swap(el); return { el, t: headerTabs(p, [...el.children]) }; };
    p.show(p.page('homePage', 2000), false);
    p.push('#/movies');
    const first = films(0);
    p.show(first.el, false);
    await p.scroll(300);
    await p.scroll(0);
    first.t.selectedIndex(0);
    first.t.children[1].click();
    await sleep(200);
    p.back();
    p.put('homePage', 2000);
    await sleep(20);
    p.back(1);
    const again = films(0);
    again.t.selectedIndex(0);
    p.show(again.el, false);
    await sleep(300);
    tap(p);
    check('back-place: a tab picked with nothing scrolled, then Back and Forward: that tab', p.loaded.join() === '1', p.loaded.join());
    // A swipe to another tab clicks nothing.
    tap(p);
    again.t.selectedIndex(0);
    await sleep(150);
    p.back(); p.put('homePage', 2000); await sleep(20);
    p.back(1);
    const swiped = films(0);
    swiped.t.selectedIndex(0); p.show(swiped.el, false); await sleep(300);
    check('back-place: a swipe to another tab with nothing scrolled, then Back and Forward: that tab', p.loaded.join() === '0', p.loaded.join());
    tap(p);
    swiped.t.selectedIndex(1);
    // A tap on Back before the page's tabs are opened: the one it was left on isn't forgotten.
    const built = async tapped => { const f = films(0); if (tapped) { tap(p); } p.show(f.el, false); f.t.selectedIndex(0); await sleep(300); };
    p.back(); p.put('homePage', 2000); await sleep(20);
    p.back(1); await built(true);
    p.back(); p.put('homePage', 2000); await sleep(20);
    p.back(1); await built(false);
    check('back-place: a tap on Back before a page opens its first tab: the tab it was left on is opened the next time', p.loaded.join() === '1', p.loaded.join());
    // Put back on its tab, and a tap on Back before that tab is told open (120 ms): how far down it was isn't forgotten.
    tap(p);
    await p.scroll(500);
    p.back(); p.put('homePage', 2000); await sleep(20);
    p.back(1);
    const quick = films(0);
    quick.t.selectedIndex(0); p.show(quick.el, false); await sleep(5); tap(p); await sleep(200);
    p.back(); p.put('homePage', 2000); await sleep(20);
    p.back(1); await built(false);
    check('back-place: a tap on Back just as the tab is put back: how far down it was isn\'t forgotten', p.y === 500, p.y);
    // The tab already open tapped before the page is whole: it picks nothing.
    tap(p);
    p.back(); p.put('homePage', 2000); await sleep(20);
    p.back(1);
    const same = films(0);
    tap(p); p.show(same.el, false); same.t.selectedIndex(0); same.t.children[0].click(); await sleep(20);
    p.back(); p.put('homePage', 2000); await sleep(20);
    p.back(1); await built(false);
    check('back-place: a tap on the tab already open, then Back: how far down it was isn\'t forgotten', p.y === 500, p.y);
    // Its opening on another tab than the first (its address, a landing tab) as the restore was ended by a tap: not a pick.
    tap(p);
    p.back(); p.put('homePage', 2000); await sleep(20);
    p.back(1);
    const landed = films(1);
    tap(p); p.show(landed.el, false); landed.t.selectedIndex(1); await sleep(200);
    p.back(); p.put('homePage', 2000); await sleep(20);
    p.back(1); await built(false);
    check('back-place: a tap on Back before a page opens its landing tab: how far down it was isn\'t forgotten', p.y === 500, p.y);
    // The tab whose opening was stopped, picked since, told again as a video ends: loaded again.
    tap(p);
    p.doc.querySelector('.tabs-viewmenubar').children[0].click(); await sleep(150);
    p.back(); p.put('homePage', 2000); await sleep(20);
    p.back(1);
    const ends = films(1);
    ends.t.selectedIndex(1); p.show(ends.el, false); await sleep(300);
    tap(p); ends.t.children[1].click(); await sleep(200);
    const before = p.loaded.length;
    ends.t.triggerTabChange();
    check('back-place: a tab told again as a video ends, its opening stopped earlier: told', p.loaded.length === before + 1, p.loaded.join());
    // Kept by Jellyfin on the tab a later visit picked, and told nothing: the tab this visit was left on.
    tap(p);
    const q = await placePage(['back-place']);
    const home = q.page('indexPage', 2000, tabs(0)), head = headerTabs(q, [...home.children]);
    head.selectedIndex(0); q.show(home, false); await q.scroll(694);
    const film = () => { const f = q.page('itemDetailPage', 900); home.classList.add('hide'); q.show(f, false); return f; };
    const again2 = (y, f) => { f.remove(); home.classList.remove('hide'); q.show(home, true); q.y = y; };
    q.push('#/details?id=a'); let f = film(); await sleep(5);
    q.push('#/home'); again2(0, f); head.children[1].click(); await sleep(150);
    q.push('#/details?id=b'); f = film(); await sleep(5);
    q.back(-3); again2(0, f); await sleep(300);
    check('back-place: a page with tabs kept for two visits: the tab and place of the one gone back to', q.y === 694 && q.loaded.pop() === 0, q.y + ' ' + q.loaded);
    tap(q);
    // Two quick Backs through two libraries: the one between builds late, its tabs its own.
    const z = await placePage(['back-place']);
    const older = z.page('itemDetailPage', 2000, tabs(0)); // any of the older pages, in their container
    z.push('#/movies?id=m');
    headerTabs(z, [...older.children]).selectedIndex(0); z.show(older, false); z.doc.querySelector('.tabs-viewmenubar').children[1].click(); await sleep(150); await z.scroll(694);
    z.push('#/tv?id=t'); z.put('itemDetailPage', 2000); await sleep(5); z.push('#/details?id=a'); z.put('itemDetailPage', 900); await sleep(5);
    z.back(); z.back();
    const late = z.page('itemDetailPage', 2000, tabs(0)); z.swap(late);
    late.dispatchEvent(z.told('viewbeforeshow', false, '#/tv?id=t'));
    const lateTabs = headerTabs(z, [...late.children]); lateTabs.selectedIndex(0); z.show(late, false, '#/tv?id=t');
    const lateOpen = late.querySelector('.is-active').dataset.index;
    const right = z.page('itemDetailPage', 2000, tabs(1)); z.swap(right);
    right.dispatchEvent(z.told('viewbeforeshow', false));
    const loads = z.loaded; headerTabs(z, [...right.children]).selectedIndex(1); z.show(right, false); await sleep(1200);
    check('back-place: two quick Backs, a library in between: its tabs are left alone', lateOpen === '0' && loads.join() === '0' && z.y === 694, [lateOpen, loads, z.y].join(' | '));
    // Back again within the 120 ms of a tab put back: the next page's tab too.
    tap(z);
    const x = await placePage(['back-place']);
    const pageOn = (open, landing, home) => {
        const el = x.page('itemDetailPage', 2000, tabs(open)); x.swap(el); el.dispatchEvent(x.told('viewbeforeshow', false));
        const t = headerTabs(x, [...el.children]);
        if (home) { x.show(el, false); } // Home opens its tab after it shows
        t.selectedIndex(landing);
        if (!home) { x.show(el, false); }
        return t;
    };
    x.push('#/movies?id=m'); pageOn(0, 0).children[1].click(); await sleep(150); await x.scroll(694);
    x.push('#/tv?id=t'); pageOn(1, 1).children[0].click(); await sleep(150); await x.scroll(300);
    x.push('#/details?id=a'); x.put('itemDetailPage', 900); await sleep(5);
    x.back(); pageOn(1, 1); await sleep(60); x.back(); await sleep(100);
    pageOn(0, 0, true); await sleep(1200);
    check('back-place: Back again just as a tab is put back: the next page\'s tab and place too', x.loaded.join() === '1' && x.y === 694, x.loaded.join() + ' ' + x.y);
    // Back within the 120 ms of a landing tab opening: that isn't the next page's.
    tap(x);
    x.doc.querySelector('.tabs-viewmenubar').children[0].click(); await sleep(150);
    x.push('#/tv?id=u'); pageOn(0, 1); await sleep(60); x.back(); await sleep(100);
    pageOn(0, 1, true); await sleep(1200);
    check('back-place: Back just as a landing tab opens: the next page\'s tab and place', x.loaded.join() === '0' && x.y === 694, x.loaded.join() + ' ' + x.y);
    tap(x);
});

// Every order of what comes at once: a list asking again, its answers' speeds and refusals, a tap; and a page's tabs,
// told once or twice, before or after it shows, with a tap at each moment (0: before it is told; none comes between that
// and its showing, viewContainer.js 101-118).
test('back-place', async check => {
    const bad = [], lists = [];
    for (const again of [0, 10, 70, 120]) { for (const slow of [20, 90]) { for (const refused of [[], [2], [3], [2, 3]]) { for (const tapped of [0, 5, 60, 110]) { lists.push([again, slow, refused, tapped]); } } } }
    await Promise.all(lists.map(async ([again, slow, refused, tapped]) => {
        const p = await placePage(['back-place']);
        const el = await listBack(p, [NEXT], 694, { slow: 50, fail: refused, before: el => { if (again) { setTimeout(() => { el.slow = slow; el.ask(); setTimeout(() => { el.slow = 50; }, 5); }, again); } if (tapped) { setTimeout(() => tap(p), tapped); } } });
        await sleep(1500);
        const last = p.drawn[p.drawn.length - 1], y = p.y, said = JSON.stringify([again, slow, refused, tapped]) + ' ' + p.asked + ' | ' + p.drawn + ' | ' + y;
        if (!refused.length && !tapped && !(last === 'E100' && y === 694)) { bad.push('not put back: ' + said); }
        el.slow = 0; tap(p); p.asked = [];
        if (last && p.doc.querySelector(NEXT) && !p.doc.querySelector(NEXT).disabled) { await press(p, NEXT); if (+p.asked[0] !== parseInt(last.slice(1), 10) + 100) { bad.push('Next goes on from another page: ' + said + ' then ' + p.asked); } }
        tap(p);
    }));
    const pages = [];
    for (const how of ['library', 'twice', 'Home']) { for (const left of [0, 1]) { for (const opens of [0, 1]) { for (const at of [-1, 0, 1, 5, 60, 119, 125]) { pages.push([how, left, opens, at]); } } } }
    await Promise.all(pages.map(async ([how, left, opens, at]) => {
        const p = await placePage(['back-place']);
        await p.leave(694, tabs(left));
        p.back();
        const el = p.page('indexPage', 2000, tabs()); p.swap(el);
        const t = headerTabs(p, [...el.children]);
        if (at > 0) { setTimeout(() => tap(p), at); }
        if (at === 0) { tap(p); }
        if (how !== 'Home') { t.selectedIndex(opens); }
        if (how === 'twice') { t.selectedIndex(opens); }
        p.show(el, false);
        if (how === 'Home') { await Promise.resolve(); t.selectedIndex(opens); }
        await sleep(1500);
        const on = [...el.children].filter(x => x.classList.contains('is-active')).map(x => +x.dataset.index), said = JSON.stringify([how, left, opens, at]) + ' loaded ' + p.loaded + ' open ' + on + ' y ' + p.y;
        if (!p.loaded.length || on.length !== 1 || p.loaded[p.loaded.length - 1] !== on[0]) { bad.push('the tab open is not the one loaded: ' + said); }
        if (at < 0 && (p.loaded.join() !== String(left) && how !== 'twice' || on[0] !== left || p.y !== 694)) { bad.push('not put back: ' + said); }
        tap(p);
    }));
    check(`back-place: every order of ${lists.length} lists and ${pages.length} pages with tabs`, !bad.length, bad.length + '\n' + bad.slice(0, 12).join('\n'));
});
