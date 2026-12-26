// ================================================================== fix: deleted-rows: jellyfin #10700 (a discussion)
//
// Every web client: an episode deleted on its season's page, or a song on its album's, stays in the list until the
// page is opened again; pressing it then plays the one after it, or opens an error. The item's menu (shortcuts.js v12.4
// 179-180) and the multi-select tell the list's container to refresh, but the item page draws its lists itself
// (itemDetails/index.js renderChildren, 1351) and gives the container nothing to fetch with, so refreshItems does
// nothing (emby-itemscontainer.js). Seen live on 12.4 with no plugin.
// Here, once the server has deleted an item, its rows and cards leave every such list on the pages kept open. Left alone:
// - a list Jellyfin refreshes itself: one that can fetch, a collection's (the item page gives it a notifyRefreshNeeded
//   of its own, itemDetails/index.js 1725-1733), and React's;
// - an item with more versions: the server makes another version the item, under its own id (LibraryManager.cs v12.4
//   503-537), so the row goes on standing for something, as Jellyfin leaves it;
// - the play queue's rows (a queue entry's own id: the entry is still queued);
// - the TV layout, where taking out the row with the focus could leave the remote with nothing to move from.
// Not checked: a row gone doesn't show who took it out, as a list's own next page, sort or filter redraws it too.

// The rows and cards of an item in lists Jellyfin leaves as they are, each still in its list.
function strandedRows(id) {
    var found = document.querySelectorAll('.itemsContainer .listItem[data-id], .itemsContainer .card[data-id]');
    return Array.prototype.filter.call(found, function (row) {
        if (idOf(row.getAttribute('data-id')) !== id || row.getAttribute('data-playlistitemid') || row.querySelector('.mediaSourceIndicator')) {
            return false;
        }
        var list = row.closest('.itemsContainer');
        return typeof list.refreshItems === 'function' && !list.fetchData &&
            !Object.prototype.hasOwnProperty.call(list, 'notifyRefreshNeeded');
    });
}

FIXES['deleted-rows'] = function () {
    onResponse(function (method, url) {
        var item = method === 'DELETE' && /\/Items\/([0-9a-f-]{32,36})(?:\?|$)/i.exec(url);
        return item ? idOf(item[1]) : null;
    }, function (id, status) {
        if (status < 200 || status >= 300 || layoutIs('tv')) {
            return;
        }
        setTimeout(function () { // after Jellyfin's own handlers, which start from the row
            var rows = strandedRows(id);
            if (rows.length) {
                rows.forEach(function (row) { row.remove(); });
                applied('deleted-rows', 'took a deleted item out of the list');
            }
        }, 0);
    });
};
