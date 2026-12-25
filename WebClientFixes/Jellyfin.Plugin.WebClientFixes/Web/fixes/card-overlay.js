// ================================================================== fix: card-overlay: jellyfin-web #8542
//
// Computers (the desktop layout): after a click on a button over a card's picture (mark played, favourite, the ⋮
// menu), the picture stays darkened with its buttons showing once the mouse has moved away. card.scss shows that
// overlay for .card-hoverable:hover and :focus-within, the latter for keyboard focus, but a mouse click focuses the
// button too, and it keeps the focus. Here the overlay of a card the mouse has left fades out when the focus in it
// didn't come from the keyboard (no :focus-visible inside); keyboard focus still shows it. One style rule, only in
// browsers that have :has() (others would ignore it).
// Checking: the mouse leaving a card after a click on one of its overlay's buttons, with the focus still on it, is
// the situation. Jellyfin's own overlay is looked at with the rule taken off for a moment: still shown is the bug,
// hidden is a clean pass. Watching (off): the bug is reported, and the rule is on from then. The rule mattering
// counts as stepping in (with the fix simply on, the situation itself: Jellyfin's overlay is looked at only for checks).
var CARD_OVERLAY = 'wcf-card-overlay';

// Jellyfin's own opacity for the overlay, without this fix's rule and without a transition in the way.
function jellyfinOverlay(overlay) {
    var transition = overlay.style.transition;
    overlay.style.transition = 'none';
    try {
        return withoutClass(CARD_OVERLAY, function () {
            return parseFloat(getComputedStyle(overlay).opacity);
        });
    } finally {
        void getComputedStyle(overlay).opacity; // settled with the rule back, before transitions return
        overlay.style.transition = transition;
    }
}

function cardLeft(card) {
    var focused = document.activeElement, overlay = card.querySelector('.cardOverlayContainer');
    if (!overlay || !card.isConnected || !focused || !card.contains(focused) || card.matches(':hover') || focused.matches(':focus-visible')) {
        return; // the focus moved on, the mouse is back, or the focus is the keyboard's: Jellyfin shows it as meant
    }
    if (fixing('card-overlay')) {
        applied('card-overlay', 'hid a card\'s overlay a click had kept showing'); // the rule's situation: it mattered
        return;
    }
    if (!(jellyfinOverlay(overlay) > 0.5)) {
        evidence('card-overlay', 'clean', 'Jellyfin hid a card\'s overlay after a click and the mouse leaving');
        return;
    }
    evidence('card-overlay', 'bug', 'a card\'s overlay stayed after a click and the mouse leaving');
    if (ruleOn('card-overlay')) {
        applied('card-overlay', 'hid a card\'s overlay a click had kept showing');
    }
}

// A pointer click (not the keyboard's: detail 0) on a button over a card's picture: looked at once the mouse leaves.
function cardClicked(e) {
    var button = e.detail > 0 && e.target && e.target.closest ? e.target.closest('button') : null;
    var card = button && button.closest('.cardOverlayContainer') ? button.closest('.card-hoverable') : null;
    if (!card || card.__wcfOverlay) {
        return;
    }
    card.__wcfOverlay = true;
    card.addEventListener('pointerleave', function () {
        card.__wcfOverlay = false;
        setTimeout(function () { cardLeft(card); }, 0); // once the hover has gone
    }, { once: true });
}

// :has() (every browser with it has :focus-visible too).
function hasSelector() {
    try {
        return !!(window.CSS && CSS.supports && CSS.supports('selector(:has(*))'));
    } catch (e) {
        return false;
    }
}

FIXES['card-overlay'] = function () {
    if (!hasSelector()) {
        return; // without :has() the rule can't tell keyboard focus from a click: Jellyfin's behaviour stays
    }
    var card = '.' + CARD_OVERLAY + ' .card-hoverable:focus-within:not(:hover):not(:has(:focus-visible)) ';
    addStyle(card + '.cardOverlayContainer, ' + card + '.cardOverlayButton-hover { opacity: 0; }');
    ruleOn('card-overlay');
    // Clicks on a card's buttons are looked at: for checks, and to count the times the rule mattered.
    document.addEventListener('click', cardClicked, true);
};
