// ================================================================== fix: sidebar-links: not reported
//
// Dashboard: once a plugin is uninstalled or installed, the links of a plugin with several pages in the menu can show
// twice, or stay after it is gone, until the page is reloaded. The menu keys each plugin page's link by its plugin
// (PluginDrawerSection.tsx v12.4 line 49, key={pageInfo.PluginId}), so such a plugin's links share one key. React
// matches links by key once the lists differ, holds one link a key there, and forgets the others without taking them
// out of the page. Not reported to Jellyfin (no issue found).
// Here the menu's own reading of the list (its query, ['ConfigurationPages', true]: useConfigurationPages.ts) gives
// each page an id of its own: a default `select` for that query, which Jellyfin's options leave unset.
// Nothing else reads that query, and the answer and the saved cache stay as they came. Links already shown under a
// shared key can't be put right, so a menu already up when the cache is found is left as it is until the next load.
// No checks: a list changing like that shows only that the situation came up, not what Jellyfin would do with it.
var MENU_PAGES = ['ConfigurationPages', true];
var menuPages = null; // the list the menu was last given, as it came

// Whether React, going from the list before to after, would leave links in the page: it goes through both in step
// until the keys differ, and from there on two links under one key in before are one too many.
function wouldLeaveLinks(before, after) {
    var i = 0, seen = {};
    while (i < before.length && i < after.length && before[i].PluginId === after[i].PluginId) {
        i++;
    }
    return i < after.length && before.slice(i).some(function (page) {
        var again = seen[page.PluginId];
        seen[page.PluginId] = true;
        return again;
    });
}

function menuList(pages) {
    if (!Array.isArray(pages)) {
        return pages; // dashboard-pages' part
    }
    // Counted only with the menu up: one drawn afresh has no links to leave.
    if (menuPages && wouldLeaveLinks(menuPages, pages) && document.querySelector('[aria-labelledby="plugins-subheader"]')) {
        applied('sidebar-links', 'kept the dashboard\'s menu from repeating or leaving links as its list of plugin pages changed');
    }
    menuPages = pages;
    var listed = {}; // how often each page came: twice with two copies of its plugin loaded
    return pages.map(function (page) {
        var id = page.PluginId + '/' + page.Name;
        listed[id] = (listed[id] || 0) + 1;
        return copyOf(page, { PluginId: id + '/' + listed[id] });
    });
}

FIXES['sidebar-links'] = function () {
    withQueryClient(function (client) {
        var shown = client.getQueryCache().findAll({ queryKey: MENU_PAGES }).some(watched);
        if (shown || typeof client.setQueryDefaults !== 'function') {
            return;
        }
        client.setQueryDefaults(MENU_PAGES, { select: function (pages) {
            return attempt('the dashboard\'s menu', menuList, [pages]) || pages; // thrown on, it would be the query's error
        } });
    });
};
