// ================================================================== fix: shuffle-order: jellyfin-web #8617
//
// With a filter on (only unplayed movies, favourite songs), a library's Shuffle button calls
// playbackManager.play({ items: <the items shown, in view order>, queryOptions: { SortBy: ['Random'], ... } })
// without shuffle: true. For movies, episodes and songs play() takes the items as they come (the random sort only
// applies when a folder's contents are fetched), so Shuffle plays the view top to bottom. Such a queue is shuffled
// before it plays. Folders (series, albums) are left as they are. Play All in a view sorted by Random makes the same
// call with the view's sort order as well (SortOrder, which Shuffle doesn't send): it plays the order shown, and is
// left alone. Checking: Shuffle's call is the bug; a random-sorted play that also asks for shuffle is a clean pass.
// Watching (off): the call goes through as it is, and is reported.
function hookShuffle(pm) {
    chainMethod(pm, 'play', function (play) {
        return function (options) {
            var items = options && options.items;
            if (options && randomSort(options.queryOptions) && Array.isArray(items) && items.length > 1) {
                if (options.shuffle) {
                    evidence('shuffle-order', 'clean', 'a random-sorted queue asked for shuffle');
                } else if (shufflePressed(options) && items.every(function (i) { return i && !i.IsFolder; })) {
                    var what = items.length + ' items';
                    if (bug('shuffle-order', what + ' to play in view order')) {
                        applied('shuffle-order', 'shuffled ' + what);
                        var args = Array.prototype.slice.call(arguments);
                        args[0] = copyOf(options, { items: shuffled(items), startIndex: 0 });
                        return play.apply(this, args);
                    }
                }
            }
            return play.apply(this, arguments);
        };
    }, '__wcfShuffle');
}

FIXES['shuffle-order'] = function () {
    withPlaybackManager(hookShuffle);
};
