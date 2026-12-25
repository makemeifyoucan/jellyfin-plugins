// ================================================================== fix: mouse-cursor: jellyfin-web #8716, jellyfin-android #2231
//
// Phone layout with a mouse (the Android app or Chrome on Samsung DeX, a Chromebook or a phone with a mouse, a
// browser set to the mobile layout): in the video player the mouse pointer disappears once the controls fade out,
// and never comes back, though moving it still brings the controls back. The video page's hideOsd always calls
// mouseManager.hideCursor() (body.mouseIdle, and over the player cursor: none), but mouseManager listens for the
// mouse moving, to show it again, only outside the phone layout (mouseManager.js initMouse: !layoutManager.mobile).
// Here, in the phone layout, a mouse move as mouseManager counts one (10 px or more) while the pointer is hidden
// shows it, after Jellyfin's own handlers had the move; and it is hidden again with the controls, as Jellyfin means
// (mouseManager, which still counts it hidden, won't hide it again by itself). Touch is left alone. The mouse is
// listened for only from the controls fading out in the phone layout (the one place it hides the pointer there)
// until the pointer has been looked at.
// Checking: a mouse move while the pointer is hidden, in the phone layout, is the situation; Jellyfin showing the
// pointer by itself is a clean pass, leaving it hidden is the bug. Watching (off): the hidden pointer is reported,
// and from then on shown.
var cursorAt = null, cursorLook = false, cursorShown = false, cursorListening = false;

function onCursorMove(e) {
    if (e.pointerType !== 'mouse') {
        return;
    }
    // mouseManager.js onPointerMove: the first move only notes where the mouse is; moves under 10 px don't count.
    var x = e.screenX || e.clientX || 0, y = e.screenY || e.clientY || 0, last = cursorAt;
    if (!last) {
        cursorAt = { x: x, y: y };
        return;
    }
    if (Math.abs(x - last.x) < 10 && Math.abs(y - last.y) < 10) {
        return;
    }
    last.x = x;
    last.y = y;
    if (cursorLook || !document.body || !document.body.classList.contains('mouseIdle')) {
        return;
    }
    cursorLook = true;
    setTimeout(function () { // after Jellyfin's own handlers for the move
        cursorLook = false;
        var body = document.body;
        listenForMouse(false); // looked (or the layout changed meanwhile, which says nothing): until the next fade
        if (!layoutIs('mobile')) {
            return;
        }
        if (!body.classList.contains('mouseIdle')) {
            evidence('mouse-cursor', 'clean', 'Jellyfin showed the mouse pointer again in the phone layout');
            return;
        }
        if (bug('mouse-cursor', 'the mouse pointer stayed hidden after it moved, in the phone layout')) {
            body.classList.remove('mouseIdle');
            body.classList.remove('mouseIdle-tv');
            cursorShown = true;
            applied('mouse-cursor', 'showed the mouse pointer again over the video player');
        }
    }, 0);
}

// Captured, so the move is seen with the pointer as it was before any handler of Jellyfin's for it, whichever
// listened first. Where the mouse was is kept between times, as mouseManager and the video page keep it.
function listenForMouse(listen) {
    if (listen !== cursorListening) {
        cursorListening = listen;
        if (listen) {
            document.addEventListener('pointermove', onCursorMove, { passive: true, capture: true });
        } else {
            document.removeEventListener('pointermove', onCursorMove, { passive: true, capture: true });
        }
    }
}

FIXES['mouse-cursor'] = function () {
    // The controls fading out (hideOsd, just before it hides the pointer): the mouse is listened for, and the pointer
    // is hidden again if this fix showed it.
    onPlaybackEvent(document, 'SHOW_VIDEO_OSD', function (e, shown) {
        if (shown !== false || !layoutIs('mobile') || !document.body) {
            return;
        }
        listenForMouse(true);
        if (cursorShown) {
            cursorShown = false;
            document.body.classList.add('mouseIdle');
        }
    });
};
