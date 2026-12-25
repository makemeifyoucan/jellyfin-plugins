// ================================================================== fix: pause-key: jellyfin-web #8484
//
// LG webOS TVs (webOS 6 at least): the remote's Pause key arrives as keyCode 19 with an empty `code`. jellyfin-web
// names a key by its keyCode first, then by its code (keyboardNavigation.js getKeyName), and 12.0 dropped
// 19: 'Pause' from that table: the key has no name and pausing from the remote does nothing (Play, 415, still works).
// Newer firmware sends code "Pause", which Jellyfin handles. keyCode 19 is the Pause key whatever `code` comes with it
// (empty, or another name a TV may use), so any code but "Pause" counts. jellyfin-web marks every key it acts on
// (preventDefault), so a Pause press that went through the page unmarked was ignored: it is passed on again as the
// key newer firmware sends, the way jellyfin-web's own video player passes keys on. The LG app loads the web
// client from the server, so it gets this script; Samsung's Tizen app bundles its own copy, which no plugin reaches.
// Checking: a bare Pause press is the situation behind the bug; Jellyfin marking it handled is a clean pass, leaving
// it unmarked is the bug. Watching (off): an unmarked press is reported, and the fix is back on from that press on.
function remotePauseKey(e) {
    return e.keyCode === 19 && e.code !== 'Pause' && !e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey;
}

function pauseKeyName(e) {
    return 'keyCode 19, ' + (e.code ? 'code ' + e.code : 'no code');
}

function passPauseOn(target, name) {
    var copy;
    try {
        copy = new KeyboardEvent('keydown', { key: 'Pause', code: 'Pause', bubbles: true, cancelable: true, view: window });
    } catch (e) {
        return;
    }
    var to = target && target.isConnected ? target : (document.activeElement || document.body);
    to.dispatchEvent(copy);
    if (copy.defaultPrevented) {
        applied('pause-key', 'the remote\'s Pause key (' + name + ') passed on as Pause');
    }
}

function onPauseKey(e) {
    if (!remotePauseKey(e) || e.defaultPrevented) {
        return;
    }
    var target = e.target, name = pauseKeyName(e);
    // After every listener had the press (jellyfin-web's is on window, bubbling).
    setTimeout(function () {
        if (e.defaultPrevented) {
            evidence('pause-key', 'clean', 'Jellyfin handled the remote\'s Pause key');
            return;
        }
        if (bug('pause-key', 'the remote\'s Pause key (' + name + ') went unhandled')) {
            passPauseOn(target, name);
        }
    }, 0);
}

FIXES['pause-key'] = function () {
    window.addEventListener('keydown', onPauseKey, true);
};
