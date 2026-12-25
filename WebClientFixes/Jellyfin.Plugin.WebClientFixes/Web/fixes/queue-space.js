// ================================================================== fix: queue-space: not reported
//
// Any device with a keyboard: on Now Playing (#/queue), a space typed in a field of a dialog opened over the page
// plays or pauses instead and is never typed, and a checkbox there never ticks with the space bar. Jellyfin's own
// case is the Name of the playlist editor that Now Playing's Save opens (remotecontrol.js savePlaylist,
// components/playlisteditor/playlisteditor.ts, #txtNewPlaylistName). The page's controller
// (apps/legacy/controllers/playback/queue/index.js) listens for keydown on the document from the page's viewshow to
// its viewbeforehide, and takes every keyCode 32 whose target isn't a BUTTON for playbackManager.playPause, with
// preventDefault and stopPropagation; a dialog leaves the page shown beneath it, so the dialog's fields get no
// space. Phones' on-screen keyboards mostly send keyCode 229, which the page doesn't take.
// Here a space (keyCode 32, without Ctrl, Alt or Meta) pressed in a field that a space types in or ticks (an input
// other than a slider, a colour or file picker or a button, a textarea, a select, editable text), while Now Playing
// is the page shown (its #nowPlayingPage without jellyfin-web's `hide`: the page's listener is there), stops at the
// root element as it bubbles, short of the document's listeners: it types or ticks as ever, nothing cancels it,
// nothing plays or pauses. On the page itself, its sliders and its buttons the space bar stays play/pause, as
// Jellyfin means it. The listener goes on the root element once the page has loaded, after the other scripts' own: a
// space whose propagation another listener there stopped first (another plugin's, for its own fields) is left as it is.
// Checking: such a space is the situation. Before it stops, a copy of it goes to the same field: an untrusted keydown
// with keyCode 32, which types and ticks nothing, while playbackManager.playPause is a recorder, so nothing plays or
// pauses. Jellyfin playing or pausing, or cancelling the copy at the document, is the bug; the copy reaching the
// document's listeners with neither is a clean pass; stopped short of the document (by another listener on its way,
// cancelled or not) it tells nothing.
// Watching (off): the same copy goes first; the bug brings the fix back on and that space is typed, else the space
// goes on to Jellyfin as it is. A kind of field (a text input, a checkbox, a textarea...) found taken isn't tried
// again on the page, nor one found left alone within the hour (a clean pass is sent at most once an hour): a
// Jellyfin that took the copy some other way than playbackManager's playPause would act on it once at most. A
// checkbox or a radio button gets no copy: jellyfin-web's own (emby-checkbox, emby-radio) tick themselves on a space
// on Tizen, where a copy would tick one and the space after it untick it; a space there tells nothing.
var SPACE_NOT_TYPED = /^(range|button|submit|reset|image|color|file)$/;
var SPACE_TICKS = /^(checkbox|radio)$/;
var spaceCopy = null;   // a check's copy of a space, while it goes
var spaceTaken = {}, spaceLeft = {}; // a kind of field -> Jellyfin took the copy on this page; left it alone, when

// The kind of field t is, where a space types or ticks: an input's type, 'textarea', 'select' or 'editable'; else ''.
function spaceField(t) {
    if (!t || t.nodeType !== 1) {
        return '';
    }
    if (t.tagName === 'INPUT') {
        var type = String(t.type || 'text').toLowerCase();
        return SPACE_NOT_TYPED.test(type) ? '' : type;
    }
    return t.tagName === 'TEXTAREA' ? 'textarea' : t.tagName === 'SELECT' ? 'select' : t.isContentEditable ? 'editable' : '';
}

function spaceFieldWords(kind, t) {
    var words = kind === 'textarea' ? 'a text box' : kind === 'select' ? 'a list' : kind === 'editable' ? 'editable text'
        : kind === 'checkbox' || kind === 'radio' ? 'a ' + kind : 'a ' + kind + ' field';
    return words + (t.id ? ' (#' + t.id + ')' : '');
}

// Now Playing is the page shown: jellyfin-web hides every other page it keeps with `hide`. One selector, ending in the
// page's id, which browsers look up rather than walk the page for.
function nowPlayingShown() {
    return !!document.querySelector('#nowPlayingPage:not(.hide)');
}

// Checking or watching: what Jellyfin does with a space in field t, seen with a copy of it sent to t: 'played' (it
// called playbackManager's playPause, a recorder meanwhile), 'cancelled', 'left' (the copy reached the document's
// listeners, neither happened), or '' when that can't be told (no playbackManager yet, the copy stopped short of the
// document). An untrusted event has no default action: the copy types and ticks nothing.
function trySpace(t) {
    var pm = foundPm, copy, played = false, reached = false;
    if (!pm || typeof pm.playPause !== 'function') {
        return '';
    }
    try {
        copy = new KeyboardEvent('keydown', { key: ' ', code: 'Space', keyCode: 32, which: 32, bubbles: true, cancelable: true, view: window });
        if (copy.keyCode !== 32) {
            Object.defineProperty(copy, 'keyCode', { get: function () { return 32; } });
        }
    } catch (e) {
        return '';
    }
    // added after the page's listener on the document, so it runs after it there, even once that stopped the copy
    var heard = function (e) {
        reached = reached || e === copy;
    };
    document.addEventListener('keydown', heard);
    spaceCopy = copy;
    try {
        whileSwapped(pm, 'playPause', function () {
            return function () { played = true; };
        }, function () {
            t.dispatchEvent(copy);
        });
    } catch (e) {
        return '';
    } finally {
        spaceCopy = null;
        document.removeEventListener('keydown', heard);
    }
    // cancelled short of the document (a field's own listener, another plugin's) is someone else's: it tells nothing
    return played ? 'played' : !reached ? '' : copy.defaultPrevented ? 'cancelled' : 'left';
}

// A key pressed anywhere, heard on the root element as it bubbles: after the field's and the dialog's own listeners,
// before the document's.
function onQueueSpace(e) {
    if (e.keyCode !== 32 || e === spaceCopy || e.cancelBubble || e.ctrlKey || e.altKey || e.metaKey) {
        return;
    }
    var t = e.target, kind = spaceField(t);
    if (!kind || !nowPlayingShown()) {
        return;
    }
    var field = spaceFieldWords(kind, t);
    // unknown: not switched on, and this kind of field not found taken; left: found left alone within the hour
    var unknown = !fixing('queue-space') && !spaceTaken[kind];
    var left = unknown && Date.now() - (spaceLeft[kind] || 0) < CLEAN_EVERY;
    if (unknown && !left && !e.repeat && !SPACE_TICKS.test(kind)) {
        var seen = trySpace(t);
        if (seen === 'left') {
            left = true;
            spaceLeft[kind] = Date.now();
            evidence('queue-space', 'clean', 'Jellyfin left a space pressed in ' + field + ' over Now Playing to the field');
        } else if (seen) {
            spaceTaken[kind] = true;
            bug('queue-space', seen === 'played' ? 'Jellyfin took a space pressed in ' + field + ' over Now Playing for play/pause'
                : 'a space pressed in ' + field + ' over Now Playing was cancelled');
        }
    }
    if (!repairing('queue-space')) {
        return; // watching: Jellyfin's, as it is
    }
    e.stopPropagation();
    if (!left && !e.repeat) {
        applied('queue-space', 'kept a space pressed in ' + field + ' over Now Playing from play/pause');
    }
}

FIXES['queue-space'] = function () {
    if (!fixing('queue-space')) {
        withPlaybackManager(noop); // foundPm, for the copy a check or a watch sends
    }
    // Added once the page has loaded, after every script in it (other plugins' too): a listener another plugin puts on
    // the root element for its own fields runs first, and a space it stops is left to it (cancelBubble).
    var listen = function () {
        document.documentElement.addEventListener('keydown', onQueueSpace);
    };
    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', listen);
    } else {
        listen();
    }
};

// ################################################################## fixes for every device
