// ================================================================== fix: movie-posters: jellyfin-web #8485
//
// The modern layout (12.x's default on computers, phones and in the Android app; not the TV or the legacy layouts):
// a movies library's Movies tab shows every movie as a square instead of a poster when half or more of the page's
// movies have squarish pictures (concert films, home videos, fan art), or none has a picture of known size. With the
// Primary image type (the default) ItemsView.tsx asks for CardShape.Auto, and setCardData (cardBuilder.js) picks one
// shape for the whole page from the median PrimaryImageAspectRatio of its items (imageLoader's
// getPrimaryImageAspectRatio, snapped to 2:3, 16:9, 1 or 4:3): over 0.8 is square, 1.33 and over backdrop, and no
// ratio at all square too. The legacy Movies grid always used 'portrait' (movies.js). Here, on that tab, a Movie card
// Jellyfin made square gets the portrait card's padder (150%) and, under 31.25em, where card.scss makes squares half
// the row and posters a third, a poster's width; from 31.25em up both widths are the same. Style rules under a class
// on <html>, there while the page is that tab: React never touches <html>, so its renders aren't fought. The picture
// fills the taller card as every card picture does (object-fit: cover, its sides cut off), at the width Jellyfin
// asked for. The image types ItemsView gives shapes of their own (Banner, Disc's squares, Logo, Thumb), a page Auto
// makes backdrops, the other tabs and libraries, and the TV and legacy layouts are left alone.
// The tab is read from the library view LibraryProvider renders (onLibraryRender), the view ItemsView draws in that
// same render: the view type 'movies' (the Movies tab's alone), with an image type in its settings left to Auto. The
// class follows each render into another view, before React draws its cards, and is set as LibraryProvider's
// observer is found (after the provider's first render). Only the modern app has a LibraryProvider (AppLayout.tsx;
// the router is built once, from the layout as the page loads): the legacy and TV layouts' pages never set it.
// Movie cards drawn on that tab are noticed through a 1 ms style animation of this script's (animationstart): square
// cards and, while checking, poster cards; one look a moment after each batch. Square cards are the bug (with the
// rule on, counted as stepping in). Checking: poster cards where Auto would have made squares are a clean pass, the
// median worked out as setCardData works it out over the items LibraryProvider's last render gave ItemsView (its
// observer's result), where they are the cards' (matched by their ids); poster cards where Auto makes posters anyway
// tell nothing. Watching (off): the bug is reported, and the rule is on from then.
var MOVIE_POSTERS = 'wcf-movie-posters', MOVIES_TAB = 'wcf-movies-tab', MOVIE_DRAWN = 'wcf-movie-drawn';
var SHAPED_IMAGES = ['Banner', 'Disc', 'Logo', 'Thumb']; // the image types ItemsView gives a shape other than Auto
var moviesObserver = null, moviesLook = null; // LibraryProvider's observer; the look after a batch of cards

// LibraryProvider rendering another library view, or its observer found (onLibraryRender): whether that is the
// Movies tab with an image type left to Auto, as the class on <html>.
function moviesRender(view, beforeView, observer) {
    moviesObserver = observer;
    document.documentElement.classList.toggle(MOVIES_TAB, view.type === 'movies' && SHAPED_IMAGES.indexOf(view.settings.ImageType) < 0);
}

function movieCardsDrawn(e) {
    if (e.animationName === MOVIE_DRAWN && !moviesLook) {
        moviesLook = setTimeout(judgeMovieCards, 0); // once the batch has started: one look for all its cards
    }
}

function judgeMovieCards() {
    moviesLook = null;
    if (!document.documentElement.classList.contains(MOVIES_TAB)) {
        return;
    }
    var squares = shownMovieCards('squareCard').length;
    if (squares) {
        var what = squares + (squares === 1 ? ' movie' : ' movies');
        if (bug('movie-posters', 'the Movies tab drew ' + what + ' as squares, not posters') && ruleOn('movie-posters')) {
            applied('movie-posters', 'drew ' + what + ' on the Movies tab as posters, not squares');
        }
        return;
    }
    var posters = checking('movie-posters') && moviesObserver ? shownMovieCards('portraitCard') : [];
    var items = posters.length ? shownItems(posters) : null;
    if (items && autoSquare(items)) {
        evidence('movie-posters', 'clean', 'Jellyfin drew ' + posters.length + ' movies on the Movies tab as posters, where its Auto shape makes squares');
    }
}

// The Movie cards of a shape (squareCard, portraitCard) on the page shown: not a page viewContainer keeps hidden
// (a legacy page's, class hide).
function shownMovieCards(shape) {
    return Array.prototype.filter.call(document.querySelectorAll('.card.' + shape + '[data-type="Movie"]'), function (c) {
        return !(typeof c.closest === 'function' && c.closest('.hide'));
    });
}

// The items LibraryProvider's last render gave ItemsView (its observer's result, which getOptimisticResult keeps),
// where they are the cards' (the same ids, in the same order); else null.
function shownItems(cards) {
    var result = typeof moviesObserver.getCurrentResult === 'function' ? moviesObserver.getCurrentResult() : null;
    var items = result && result.data && result.data.Items;
    var ids = Array.prototype.map.call(cards, function (c) { return c.getAttribute('data-id'); }).join();
    return Array.isArray(items) && items.map(function (i) { return i && i.Id; }).join() === ids ? items : null;
}

// Whether setCardData gives these items square cards for Auto: the median of their PrimaryImageAspectRatio, snapped
// as getPrimaryImageAspectRatio snaps it, over 0.8 and under 1.33, or no ratio to go by.
function autoSquare(items) {
    var ratios = items.map(function (i) { return (i && i.PrimaryImageAspectRatio) || 0; }).filter(Boolean).sort(function (a, b) { return a - b; });
    if (!ratios.length) {
        return true;
    }
    var half = Math.floor(ratios.length / 2), r = ratios.length % 2 ? ratios[half] : (ratios[half - 1] + ratios[half]) / 2;
    [[2 / 3, 0.15], [16 / 9, 0.2], [1, 0.15], [4 / 3, 0.15]].some(function (snap) {
        if (Math.abs(snap[0] - r) <= snap[1]) {
            r = snap[0];
            return true;
        }
        return false;
    });
    return r > 0.8 && r < 1.33;
}

FIXES['movie-posters'] = function () {
    var squares = '.' + MOVIE_POSTERS + '.' + MOVIES_TAB + ' .card.squareCard[data-type="Movie"]';
    addStyle(squares + ' .cardPadder-square { padding-bottom: 150%; }\n' +
        '@media not all and (min-width: 31.25em) { ' + squares + ' { width: 33.333333333333333%; } }\n' +
        '@keyframes ' + MOVIE_DRAWN + ' { from { opacity: 1; } to { opacity: 1; } }\n' +
        '.' + MOVIES_TAB + ' .card.squareCard[data-type="Movie"] { animation: ' + MOVIE_DRAWN + ' 1ms; }');
    if (checking('movie-posters')) {
        addStyle('.' + MOVIES_TAB + ' .card.portraitCard[data-type="Movie"] { animation: ' + MOVIE_DRAWN + ' 1ms; }');
    }
    ruleOn('movie-posters');
    document.addEventListener('animationstart', movieCardsDrawn, true);
    withQueryClient(function (client) {
        onLibraryRender(client, moviesRender);
    });
};
