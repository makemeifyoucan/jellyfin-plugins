// ================================================================ narrow-bar (jellyfin-web #8685)
'use strict';
const { animationStart, appliedCount, checksOf, fixStyles, logDetail, modeOf, setup, test } = require('../shared');

// nowPlayingBar.js's bar in a narrow desktop window. jsdom lays nothing out and knows no window width, so what shows
// is nowPlayingBar.scss's as a fake: the play/pause in the middle shows with the fix's class on <html> (its rule,
// checked in a real browser), the one at the right end for a Jellyfin that shows it itself (opts.fixed). opts.phone:
// a bar built in the phone layout, the display mode changed to desktop since. show(): the bar comes to show in such a
// window (the animation the fix's style starts).
const narrowBar = async (fixes, opts = {}) => {
    const s = await setup(fixes), { w, doc } = s;
    const bar = doc.createElement('div');
    bar.className = 'nowPlayingBar';
    bar.innerHTML = '<div class="nowPlayingBarCenter"><button class="playPauseButton"></button></div><div class="nowPlayingBarRight"><button class="playPauseButton"></button></div>';
    if (opts.phone) { bar.querySelector('.nowPlayingBarCenter').classList.add('hide'); }
    doc.body.appendChild(bar);
    const [middle, right] = bar.querySelectorAll('.playPauseButton');
    const ruled = () => doc.documentElement.classList.contains('wcf-narrow-bar');
    middle.getClientRects = () => (ruled() ? [{}] : []);
    right.getClientRects = () => (opts.fixed ? [{}] : []);
    const show = (name = 'wcf-narrow-bar-shown') => {
        animationStart(w, bar, name);
    };
    return Object.assign(s, { ruled, show, count: () => appliedCount(w, 'narrow-bar') });
};
test('narrow-bar', async check => {
    const n = await narrowBar('f=narrow-bar'), css = fixStyles(n.doc).join('|');
    check('narrow-bar: the rule, for the desktop layout in a narrow window only', n.ruled() && /@media all and \(max-width: 56em\) \{\s*\.wcf-narrow-bar\.layout-desktop \.nowPlayingBarCenter \{ display: flex !important; position: static; flex: none; \}\s*\.layout-desktop \.nowPlayingBar \{ animation: wcf-narrow-bar-shown 1ms; \}\s*\}/.test(css), css);
    n.show('MuiFade');
    check('narrow-bar: another animation is nothing to it', n.count() === 0 && !n.w.__webClientFixes.failed.length);
    n.show();
    check('narrow-bar: the bar in a narrow window counts, nothing told', n.count() === 1 && /^showed the playing bar's buttons in a window \d+ px wide$/.test(logDetail(n.w, 0)) && checksOf(n) === '', JSON.stringify(n.w.__webClientFixes.log));
    const off = await narrowBar('');
    off.show();
    check('narrow-bar: off: no style, no buttons (the bug)', !fixStyles(off.doc).length && !off.ruled() && off.count() === 0);
});
test('narrow-bar', async check => {
    const bug = await narrowBar('c=narrow-bar');
    bug.show();
    check('narrow-bar check: no play/pause without the rule is the bug, and repaired', checksOf(bug) === 'narrow-bar:bug' && bug.ruled() && bug.count() === 1, checksOf(bug));
    const clean = await narrowBar('c=narrow-bar', { fixed: true });
    clean.show();
    check('narrow-bar check: a play/pause Jellyfin shows itself is a clean pass', checksOf(clean) === 'narrow-bar:clean' && clean.count() === 0, checksOf(clean));
    for (const mode of ['c', 'w']) {
        const phone = await narrowBar(mode + '=narrow-bar', { phone: true });
        phone.show();
        check('narrow-bar ' + mode + ': a bar built in the phone layout has no buttons for another reason, and tells nothing', checksOf(phone) === '' && modeOf(phone.w, 'narrow-bar') === (mode === 'c' ? 'check' : 'watch'), checksOf(phone));
    }
    const watch = await narrowBar('w=narrow-bar');
    check('narrow-bar watch: the rule off', !watch.ruled() && fixStyles(watch.doc).length === 1);
    watch.show();
    check('narrow-bar watch: the bug reported, and the rule on from then', checksOf(watch) === 'narrow-bar:bug' && modeOf(watch.w, 'narrow-bar') === 'fix' && watch.ruled() && watch.count() === 1, checksOf(watch));
    const watchClean = await narrowBar('w=narrow-bar', { fixed: true });
    watchClean.show();
    check('narrow-bar watch: a Jellyfin that shows it tells nothing and stays off', checksOf(watchClean) === '' && !watchClean.ruled() && modeOf(watchClean.w, 'narrow-bar') === 'watch', checksOf(watchClean));
});
