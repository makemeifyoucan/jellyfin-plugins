// ================================================================ card-overlay (jellyfin-web #8542)
'use strict';
const { appliedCount, checksOf, fixStyles, logDetail, modeOf, setup, test, wait } = require('../shared');

// card.scss: a hoverable card's overlay shows on :hover and on :focus-within. jsdom has no hover, counts every focus
// as the keyboard's (:focus-visible) and doesn't restyle on focus changes, so here the overlay's opacity is
// Jellyfin's rule as a fake (shown while the focus is inside the card, unless the fix's class is on <html>, or
// opts.fixed for a Jellyfin that hides it itself) and the button's :focus-visible is the test's to say. The rule
// itself is checked in a real browser.
const cardSetup = async (fixes, opts = {}) => {
    const s = await setup(fixes, {
        before: win => {
            if (opts.css !== false) { win.CSS = { supports: () => true }; }
            const gcs = win.getComputedStyle.bind(win);
            win.getComputedStyle = (el, pseudo) => {
                if (el && el.classList && el.classList.contains('cardOverlayContainer')) {
                    const card = el.closest('.card-hoverable');
                    const within = !!card && card.contains(win.document.activeElement);
                    const hidden = opts.fixed || win.document.documentElement.classList.contains('wcf-card-overlay');
                    return { opacity: within && !hidden ? '1' : '0' };
                }
                return gcs(el, pseudo);
            };
        }
    });
    const { w, doc } = s;
    const card = doc.createElement('div');
    card.className = opts.hoverable === false ? 'card' : 'card card-hoverable';
    card.innerHTML = '<div class="cardBox"><div class="cardOverlayContainer"><button is="paper-icon-button-light" class="cardOverlayButton cardOverlayButton-hover" data-action="markplayed"><span class="material-icons check"></span></button></div><button class="cardText">Name</button></div>';
    doc.body.appendChild(card);
    const button = card.querySelector('.cardOverlayButton'), icon = button.querySelector('span'), overlay = card.querySelector('.cardOverlayContainer');
    let keyboard = false;
    button.matches = function (sel) { return sel === ':focus-visible' ? keyboard && doc.activeElement === button : w.Element.prototype.matches.call(this, sel); };
    const click = (target = icon, detail = 1) => {
        (target.closest('button') || target).focus();
        target.dispatchEvent(new w.MouseEvent('click', { bubbles: true, cancelable: true, detail }));
    };
    const leave = async () => { card.dispatchEvent(new w.MouseEvent('pointerleave')); await wait(10); };
    const shown = () => w.getComputedStyle(overlay).opacity === '1';
    const styles = () => fixStyles(doc);
    const count = () => appliedCount(w, 'card-overlay');
    return Object.assign(s, { card, button, icon, overlay, click, leave, shown, styles, count, setKeyboard: v => { keyboard = v; } });
};
test('card-overlay', async check => {
    const c = await cardSetup(['card-overlay']);
    const st = c.styles();
    check('0.15 card-overlay: one style rule: a card the mouse left, focused by a click, hides its overlay', st.length === 1 && st[0].includes('.wcf-card-overlay .card-hoverable:focus-within:not(:hover):not(:has(:focus-visible)) .cardOverlayContainer, .wcf-card-overlay .card-hoverable:focus-within:not(:hover):not(:has(:focus-visible)) .cardOverlayButton-hover { opacity: 0; }') && c.doc.documentElement.classList.contains('wcf-card-overlay'), st.join('|'));
    c.click();
    await c.leave();
    check('0.15 card-overlay: a click on an overlay button, then the mouse leaving: hidden, counted', !c.shown() && c.count() === 1 && logDetail(c.w, 0) === 'hid a card\'s overlay a click had kept showing', JSON.stringify(c.w.__webClientFixes.log));
    c.click();
    c.click();
    await c.leave();
    await c.leave();
    check('0.15 card-overlay: one look per time the mouse leaves', c.count() === 2);
});
test('card-overlay', async check => {
    const c = await cardSetup(['card-overlay']);
    c.click(c.button, 0); // Enter on the focused button: a click with detail 0
    await c.leave();
    c.setKeyboard(true);
    c.click();
    await c.leave();
    check('0.15 card-overlay: the keyboard\'s clicks and focus are left alone', c.count() === 0);
    c.setKeyboard(false);
    c.click();
    const other = c.doc.createElement('input');
    c.doc.body.appendChild(other);
    other.focus(); // the ⋮ menu's list took the focus
    await c.leave();
    check('0.15 card-overlay: the focus gone from the card before the mouse left: nothing to do', c.count() === 0);
    c.click(c.card.querySelector('.cardText'));
    await c.leave();
    check('0.15 card-overlay: a button outside the overlay: left alone', c.count() === 0);
});
test('card-overlay', async check => {
    const c = await cardSetup(['card-overlay'], { hoverable: false });
    c.click();
    await c.leave();
    check('0.15 card-overlay: phone and TV layouts\' cards (not hoverable): left alone', c.count() === 0);
});
test('card-overlay', async check => {
    const old = await cardSetup(['card-overlay'], { css: false });
    old.click();
    await old.leave();
    check('0.15 card-overlay: a browser without :has(): nothing installed', old.styles().length === 0 && !old.doc.documentElement.classList.contains('wcf-card-overlay') && old.count() === 0);
});
test('card-overlay', async check => {
    const c = await cardSetup([]);
    c.click();
    await c.leave();
    check('0.15 card-overlay: off: no style, the overlay stays (the bug)', c.styles().length === 0 && c.shown() && c.count() === 0);
});
test('card-overlay', async check => {
    const c = await cardSetup('f=&c=card-overlay');
    c.click();
    await c.leave();
    check('0.15 card-overlay check: Jellyfin\'s overlay still shown is the bug (and repaired)', checksOf(c) === 'card-overlay:bug' && !c.shown(), checksOf(c));
});
test('card-overlay', async check => {
    const c = await cardSetup('f=&c=card-overlay', { fixed: true });
    c.click();
    await c.leave();
    check('0.15 card-overlay check: Jellyfin hiding it itself is a clean pass', checksOf(c) === 'card-overlay:clean' && c.count() === 0, checksOf(c));
});
test('card-overlay', async check => {
    const c = await cardSetup('f=&w=card-overlay');
    check('0.15 card-overlay watch: the rule off', !c.doc.documentElement.classList.contains('wcf-card-overlay'));
    c.click();
    await c.leave();
    check('0.15 card-overlay watch: the bug reported, and the rule on from then', checksOf(c) === 'card-overlay:bug' && modeOf(c.w, 'card-overlay') === 'fix' && !c.shown() && c.count() === 1, checksOf(c));
});
test('card-overlay', async check => {
    const c = await cardSetup(['card-overlay', 'letter-bar']);
    const st = c.styles();
    check('0.15 styles: the style fixes share one style element', st.length === 1 && st[0].includes('wcf-card-overlay') && st[0].includes('wcf-letter-bar'), st.length);
});
