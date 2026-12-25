// ================================================================ letter-bar (jellyfin-web #8562)
'use strict';
const { appliedCount, checksOf, fixStyles, logDetail, modeOf, setup, test } = require('../shared');

// AlphabetPicker.tsx: a fixed box from 96 px down to the window's bottom, its MUI Paper of letters centred in it.
// jsdom lays nothing out: the sizes are a 1366×768 laptop's (673 px of letters, 561 px of room in a 657 px window),
// the letters running off both ends unless something keeps them to the box: the fix's class on <html> (its rule,
// checked once through jsdom's style cascade, which is too slow to lay out with), or opts.fixed for a Jellyfin that
// does it itself.
const letterBar = async (fixes, opts = {}) => {
    const s = await setup(fixes, { hash: '#/movies' });
    const { w, doc } = s;
    const box = doc.createElement('div');
    box.className = 'alphaPicker-fixed-right';
    const paper = doc.createElement('div');
    paper.className = 'MuiPaper-root';
    if (opts.fixed) { paper.style.maxHeight = '100%'; paper.style.overflowY = 'auto'; }
    box.appendChild(paper);
    const need = opts.need || 673, room = 561, top = 96;
    const rect = (t, h) => ({ top: t, bottom: t + h, height: h, left: 1300, right: 1340, width: 40, x: 1300, y: t });
    box.getBoundingClientRect = () => rect(top, room);
    paper.getBoundingClientRect = () => {
        const h = opts.fixed || doc.documentElement.classList.contains('wcf-letter-bar') ? Math.min(need, room) : need;
        return rect(top + (room - h) / 2, h);
    };
    Object.defineProperty(paper, 'scrollHeight', { get: () => need });
    Object.defineProperty(paper, 'clientHeight', { get: () => paper.getBoundingClientRect().height });
    const show = (name = 'wcf-letter-bar-shown') => {
        if (!box.isConnected) { doc.body.appendChild(box); }
        const e = new w.Event('animationstart', { bubbles: true });
        Object.defineProperty(e, 'animationName', { value: name });
        box.dispatchEvent(e);
    };
    const inside = () => { const b = box.getBoundingClientRect(), p = paper.getBoundingClientRect(); return p.top >= b.top && p.bottom <= b.bottom; };
    const styles = () => fixStyles(doc);
    const count = () => appliedCount(w, 'letter-bar');
    return Object.assign(s, { box, paper, show, inside, styles, count });
};
test('letter-bar', async check => {
    const l = await letterBar(['letter-bar']);
    const st = l.styles();
    check('0.15 letter-bar: one style element, with the rule and the bar\'s appearance animation', st.length === 1 && /\.wcf-letter-bar \.alphaPicker-fixed-right > \* \{ max-height: 100%; overflow-y: auto;/.test(st[0]) && /@keyframes wcf-letter-bar-shown/.test(st[0]) && /\.alphaPicker-fixed-right \{ animation: wcf-letter-bar-shown 1ms; \}/.test(st[0]), st.join('|'));
    l.show();
    check('0.15 letter-bar: the letters kept inside their space', l.doc.documentElement.classList.contains('wcf-letter-bar') && l.inside());
    check('0.15 letter-bar: the rule reaches the bar\'s Paper', l.w.getComputedStyle(l.paper).overflowY === 'auto' && l.w.getComputedStyle(l.paper).maxHeight === '100%');
    check('0.15 letter-bar: counted when the rule mattered', l.count() === 1 && logDetail(l.w, 0) === 'kept the letter bar inside its space (673 px of letters in 561 px)', JSON.stringify(l.w.__webClientFixes.log));
});
test('letter-bar', async check => {
    const l = await letterBar(['letter-bar'], { need: 400 });
    l.show();
    l.show('MuiFade'); // anyone else's animation
    check('0.15 letter-bar: letters that fit (a taller window): nothing to count', l.inside() && l.count() === 0);
});
test('letter-bar', async check => {
    const l = await letterBar([]);
    l.show();
    check('0.15 letter-bar: off: no style added, the letters run off (the bug)', l.styles().length === 0 && !l.inside() && l.count() === 0);
});
test('letter-bar', async check => {
    const l = await letterBar('f=&c=letter-bar');
    l.show();
    check('0.15 letter-bar check: letters running off is the bug (and repaired)', checksOf(l) === 'letter-bar:bug' && l.inside(), checksOf(l));
});
test('letter-bar', async check => {
    const l = await letterBar('f=&c=letter-bar', { fixed: true });
    l.show();
    check('0.15 letter-bar check: Jellyfin keeping them inside is a clean pass', checksOf(l) === 'letter-bar:clean' && l.count() === 0, checksOf(l));
});
test('letter-bar', async check => {
    const fits = await letterBar('f=&c=letter-bar', { need: 400 });
    fits.show();
    check('0.15 letter-bar check: letters that fit tell nothing', fits.posts.length === 0);
});
test('letter-bar', async check => {
    const l = await letterBar('f=&w=letter-bar');
    check('0.15 letter-bar watch: the rule off', !l.doc.documentElement.classList.contains('wcf-letter-bar') && l.styles().length === 1);
    l.show();
    check('0.15 letter-bar watch: the bug reported, and the rule on from then', checksOf(l) === 'letter-bar:bug' && modeOf(l.w, 'letter-bar') === 'fix' && l.inside() && l.count() === 1, checksOf(l));
});
