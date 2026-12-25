// ================================================================== fix: tv-header: jellyfin-web #8868
//
// TVs that load the server's web client (LG's webOS app, Xbox, PlayStation, TV browsers; not Samsung's Tizen app,
// which bundles its own copy): with the display mode on Auto (the default; LG's app doesn't show the setting),
// pressing Save in Settings › Display hides the header (logo, Home and Favourites, search, the user button, the
// menu) from the next page on, until the app restarts. Save calls layoutManager.setLayout('') every time, the field
// shown or not (displaySettings.js saveUser; useDisplaySettings.ts too). For Auto, setLayout (layoutManager.js) runs
// autoLayout(), which lays out for the TV with setLayout('tv', false) and announces it ('modechange') with `modern`
// false, the TV being a legacy layout (LegacyLayoutModes); back in the outer call, `this.modern = !isLegacyLayout`
// with '' (not in that set) turns it true, and announces again. The legacy app hides its header while `modern` is
// true (RootAppRouter.tsx: <AppHeader isHidden={layoutManager.modern || ...}>, drawn again at each navigation), and
// appRouter.js sends book libraries to a page only the modern app has. At start-up init() calls autoLayout()
// directly, so a restart puts it right.
// Here, at that second announcement (in Events.trigger, before any listener), with Auto saved: when the one just
// before it, in the same script step, was the TV's layout with `modern` false, and this one is the same layout with
// only `modern` turned true, `modern` goes back to false. A Jellyfin that keeps autoLayout's choice never turns it,
// and a TV layout of the modern app, should one come, would be announced modern by autoLayout itself: neither is
// touched. Installed where Jellyfin laid the page out for a TV as it started (layoutManager does so as its module
// loads, before jellyfin-web sets window.Events), or where a layout other than Auto is saved, from which a switch to
// Auto can bring the TV's.
// Checking: once the step with the announcements is over (a microtask later), the TV's layout with Auto saved is
// the situation; `modern` turned true by the outer call is the bug (repaired at once, as always), left false a
// clean pass. Watching (off): Jellyfin's code runs as it is; the turn is reported at the end of the step, and
// `modern` put back then, before the next page is drawn.
// this step's layout announcements: { lm, last (what the latest said), turned }
var layoutStep = null;

function isLayoutManager(o) {
    return !!o && typeof o.setLayout === 'function' && typeof o.autoLayout === 'function' && typeof o.getSavedLayout === 'function';
}

// The display mode on Auto, as Jellyfin reads it: Save stores '' for it.
function autoLayoutSaved(lm) {
    try {
        var saved = lm.getSavedLayout();
        return !saved || saved === 'auto';
    } catch (e) {
        return false;
    }
}

function tvLayout(lm) {
    return lm.tv === true && layoutIs('tv');
}

function keepTvHeader(lm) {
    lm.modern = false;
    applied('tv-header', 'kept the TV layout\'s header after Settings › Display was saved on Auto');
}

function layoutFlags(lm) {
    return { tv: lm.tv === true, mobile: lm.mobile === true, desktop: lm.desktop === true, modern: lm.modern === true };
}

// A layout other than Auto saved on this device (appSettings keeps it in localStorage as 'layout').
function layoutChosen() {
    try {
        var saved = window.localStorage.getItem('layout');
        return !!saved && saved !== 'auto';
    } catch (e) {
        return true; // can't tell: hooked
    }
}

function onLayoutChange(lm, args, dispatch) {
    if (!isLayoutManager(lm)) {
        return dispatch();
    }
    var step = layoutStep;
    if (!step || step.lm !== lm) {
        step = layoutStep = { lm: lm, last: null, turned: false };
        Promise.resolve().then(function () { endLayoutStep(step); });
    }
    var last = step.last, now = layoutFlags(lm);
    if (last && last.tv && !last.modern && now.modern && now.mobile === last.mobile && now.desktop === last.desktop &&
        tvLayout(lm) && autoLayoutSaved(lm)) {
        step.turned = true;
        if (repairing('tv-header')) {
            keepTvHeader(lm);
        }
    }
    step.last = layoutFlags(lm);
    return dispatch();
}

function endLayoutStep(step) {
    if (layoutStep === step) {
        layoutStep = null;
    }
    var lm = step.lm;
    if (!tvLayout(lm) || !autoLayoutSaved(lm)) {
        // not the TV's layout on Auto: the bug can't happen
        return;
    }
    if (step.turned) {
        evidence('tv-header', 'bug', 'Settings › Display saved on Auto: Jellyfin marked the TV layout as the modern one');
        // was watching: put back before the next page is drawn
        if (lm.modern === true && repairing('tv-header')) {
            keepTvHeader(lm);
        }
    } else if (lm.modern === false) {
        evidence('tv-header', 'clean', 'Jellyfin kept the TV layout after Settings › Display was saved on Auto');
    }
}

FIXES['tv-header'] = function () {
    whenSet('Events', function () {
        if (layoutIs('tv') || layoutChosen()) {
            onTrigger('modechange', onLayoutChange);
        }
    });
};
