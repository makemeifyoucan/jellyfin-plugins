// ================================================================== fix: deleted-rows: jellyfin #10700 (a discussion)
//
// Every web client: an episode deleted on its season's page, or a song on its album's, stays in the list until the
// page is opened again; pressing it then plays the one after it, or opens an error. The item's menu (shortcuts.js v12.4
// 179-180) and the multi-select tell the list's container to refresh, but the item page draws its lists itself
// (itemDetails/index.js renderChildren, 1351) and gives the container nothing to fetch with, so refreshItems does
// nothing (emby-itemscontainer.js, refreshItems). Seen live on 12.4 with no plugin. Immich's web client takes the
// deleted ones out of the view as the delete is done, too.
// Here, once the server has deleted an item, its rows and cards leave every such list on the pages kept open. A list
// that can fetch is Jellyfin's to refresh, and React's lists are React's. Left alone: the play queue's rows (a queue
// entry's own id: the entry is still queued), and the TV layout, where taking out the row with the focus could leave
// the remote with nothing to move from.
// Checking: a while after such a delete (DELETED_LOOK_AFTER), with the same page still up, the rows are looked at: all
// gone is a clean pass, one still there is the bug. Watching (off): the bug is reported, and rows go from then on.
var DELETED_LOOK_AFTER = 3000;

// The rows and cards of an item in lists Jellyfin can't refresh, each still in its list.
function strandedRows(id) {
    var found = document.querySelectorAll('.itemsContainer .listItem[data-id], .itemsContainer .card[data-id]');
    return Array.prototype.filter.call(found, function (row) {
        var list = row.closest('.itemsContainer');
        return idOf(row.getAttribute('data-id')) === id && !row.getAttribute('data-playlistitemid') &&
            typeof list.refreshItems === 'function' && !list.fetchData;
    });
}

function itemDeleted(id) {
    if (layoutIs('tv') || !strandedRows(id).length) {
        return;
    }
    var page = location.href;
    setTimeout(function () {
        var rows = attempt('a deleted item\'s rows', strandedRows, [id]) || [];
        if (location.href !== page && !fixing('deleted-rows')) {
            return; // another page: its lists tell nothing of this one's
        }
        if (!rows.length) {
            evidence('deleted-rows', 'clean', 'Jellyfin took a deleted item out of the list');
        } else if (bug('deleted-rows', 'a deleted item stayed in the list')) {
            rows.forEach(function (row) { row.parentNode.removeChild(row); });
            applied('deleted-rows', 'took a deleted item out of the list');
        }
    }, fixing('deleted-rows') ? 0 : DELETED_LOOK_AFTER);
}

FIXES['deleted-rows'] = function () {
    onResponse(function (method, url) {
        var item = String(method).toUpperCase() === 'DELETE' && /\/Items\/([0-9a-f-]{32,36})(?:\?|$)/i.exec(url);
        return item ? idOf(item[1]) : null;
    }, function (id, status) {
        if (status >= 200 && status < 300) {
            itemDeleted(id);
        }
    });
};
