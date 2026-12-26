// ================================================================== fix: description-select: jellyfin-web #8285
//
// Phones and tablets (the mobile layout, the Android app included): an item's description can't be selected, so
// neither copied nor looked up. site.scss (v12.4, 82-86) keeps a long press from selecting anything in the mobile and
// TV layouts, as menus open on one there, and the description (itemDetails/index.html 114-115) goes with the rest,
// though nothing opens on it. Seen live on 12.4 with no plugin. Here the description and the tagline over it can be
// selected in the mobile layout, as on a computer: one style rule. A TV has no way to select.
// Checking: each time a description comes to show in the mobile layout (onShown), its own style is looked at with the
// rule taken off for a moment: no selecting is the bug, selecting a clean pass. Watching (off): the bug is reported,
// and the rule is on from then. With the fix simply on nothing is looked at. Stepping in counts once per page load: every
// item's page has a description, and would push the other fixes' entries out of the log.
var DESCRIPTION_SELECT = 'wcf-description-select', DESCRIPTION_SHOWN = 'wcf-description-select-shown', descriptionCounted = false;

// Whether text can be selected without the rule: what the nearest element that says so says. Chromium's description
// answers for the page itself; Firefox's answers 'auto', as only the page's own element has the page's rule there.
function jellyfinSelects(text) {
    return withoutClass(DESCRIPTION_SELECT, function () {
        var select = 'auto';
        for (var el = text; el && select === 'auto'; el = el.parentElement) {
            var style = getComputedStyle(el);
            select = style.userSelect || style.webkitUserSelect || 'auto';
        }
        return select !== 'none';
    });
}

function descriptionShown(text) {
    if (!fixing('description-select') && jellyfinSelects(text)) {
        evidence('description-select', 'clean', 'Jellyfin let a description be selected in the phone layout');
    } else if (bug('description-select', 'a description couldn\'t be selected in the phone layout') && ruleOn('description-select') && !descriptionCounted) {
        descriptionCounted = true;
        applied('description-select', 'let a description be selected in the phone layout');
    }
}

FIXES['description-select'] = function () {
    addStyle('.' + DESCRIPTION_SELECT + '.layout-mobile .overview, .' + DESCRIPTION_SELECT + '.layout-mobile .tagline { -webkit-user-select: text; user-select: text; }\n' +
        '.layout-mobile .overview { animation: ' + DESCRIPTION_SHOWN + ' 1ms; }');
    ruleOn('description-select');
    onShown(DESCRIPTION_SHOWN, descriptionShown);
};
