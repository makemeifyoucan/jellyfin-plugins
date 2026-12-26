// ================================================================ description-select (jellyfin-web #8285)
'use strict';
const { animationStart, appliedCount, checksOf, fixStyles, modeOf, setup, test } = require('../shared');

// An item's page in the phone layout. jsdom works out user-select from neither side's rule reliably, so it is faked:
// 'text' with the fix's class on <html> (its rule, checked in a real browser) or in a Jellyfin that has fixed it
// (opts.fixed), else 'none' as Chromium answers, or with opts.firefox 'auto' for every element but <html>, whose 'none'
// Firefox applies all the same. show(): the description comes to show (the animation the fix's style starts).
const itemPage = async (fixes, opts = {}) => {
    const s = await setup(fixes), { w, doc } = s;
    doc.body.insertAdjacentHTML('beforeend', '<h3 class="tagline">T</h3><p class="overview">D</p>');
    const ruled = () => doc.documentElement.classList.contains('wcf-description-select');
    const real = w.getComputedStyle;
    const text = doc.querySelector('.overview');
    const select = el => {
        if (el === text && ruled()) { return 'text'; }
        if (opts.fixed) { return 'auto'; }
        return opts.firefox && el !== doc.documentElement ? 'auto' : 'none';
    };
    w.getComputedStyle = (el, ...rest) => Object.assign({}, real.call(w, el, ...rest), { userSelect: select(el) });
    const show = () => animationStart(w, text, 'wcf-description-select-shown');
    return Object.assign(s, { ruled, show, count: () => appliedCount(w, 'description-select') });
};
test('description-select', async check => {
    const p = await itemPage('f=description-select'), css = fixStyles(p.doc).join('|');
    check('description-select: the rule, for the phone layout only', p.ruled() && /\.wcf-description-select\.layout-mobile \.overview, \.wcf-description-select\.layout-mobile \.tagline \{ -webkit-user-select: text; user-select: text; \}/.test(css) && /\.layout-mobile \.overview \{ animation: wcf-description-select-shown 1ms; \}/.test(css), css);
    p.show();
    p.show();
    check('description-select: descriptions shown count once per page load, nothing told', p.count() === 1 && checksOf(p) === '');
    const off = await itemPage('');
    off.show();
    check('description-select: off: no style, no selecting (the bug)', !fixStyles(off.doc).length && !off.ruled() && off.count() === 0);
});
test('description-select', async check => {
    const bug = await itemPage('c=description-select');
    bug.show();
    check('description-select check: no selecting without the rule is the bug, and repaired', checksOf(bug) === 'description-select:bug' && bug.ruled() && bug.count() === 1, checksOf(bug));
    const firefox = await itemPage('c=description-select', { firefox: true });
    firefox.show();
    check('description-select check: the bug in Firefox, whose description says nothing of the page\'s rule', checksOf(firefox) === 'description-select:bug', checksOf(firefox));
    const clean = await itemPage('c=description-select', { fixed: true });
    clean.show();
    check('description-select check: a description Jellyfin lets be selected is a clean pass', checksOf(clean) === 'description-select:clean' && clean.count() === 0, checksOf(clean));
    const watch = await itemPage('w=description-select');
    check('description-select watch: the rule off', !watch.ruled());
    watch.show();
    check('description-select watch: the bug reported, and the rule on from then', checksOf(watch) === 'description-select:bug' && modeOf(watch.w, 'description-select') === 'fix' && watch.ruled(), checksOf(watch));
    const watchClean = await itemPage('w=description-select', { fixed: true });
    watchClean.show();
    check('description-select watch: a Jellyfin that lets it tells nothing and stays off', checksOf(watchClean) === '' && !watchClean.ruled(), checksOf(watchClean));
});
