// ================================================================== fix: tv-guide-scroll: jellyfin-web #5705
//
// TV layout (LG's webOS app, TV browsers, any browser set to the TV layout; not Samsung's Tizen app, which bundles
// its own copy): in Live TV › Guide, moving down through the channels, the guide stops following the focus. With
// more channels than about twice what fits, the focused channel goes off the bottom of the screen (from the 7th row
// on a 720p screen) and stays below it, the guide moving late and too little. Since 10.9 (jellyfin-web 7607c8d,
// "Fix iOS 12 crashing in scroller") the scroller (lib/scroller/index.js ensureSizeInfo) measures its frame as the
// slider's clientHeight instead of the frame's own height. A horizontal slider is as wide as its frame, but the
// guide's vertical one is as tall as all its rows (.programContainer is align-items: flex-start), so getPos, which
// is where that size reaches the scroller's callers (a row's center, end and isVisible), centres a row on a "frame"
// as tall as the whole guide: the target falls short by half the difference, and slideTo, which in the TV layout
// only keeps it from going above the top, leaves the guide at the top until the focus is halfway down the list,
// then that far behind it. guide.js (onScrollerFocus) calls the vertical scroller's toCenter(row, true) at each Up
// or Down; nothing else scrolls it (scrollManager leaves custom scrollers alone).
// getPos is each scroller's own property (self.getPos), and the scroller reads it from there at each call:
// the prototype's to(location, item) behind toStart, toCenter and toEnd as this.getPos, getCenterPosition as
// self.getPos. Here the guide's vertical scroller, and no other, has its getPos wrapped: jellyfin-web's answer, with
// center, end and isVisible worked out again on the frame's own height, measured then (the frame size Jellyfin used
// shows in its answer: end is offset - frameSize + size). Jellyfin's to then runs as it is, slideTo(itemPos.center,
// immediate, itemPos), so the TV layout's limits, the guide's data-skipfocuswhenvisible and both ways of scrolling
// (transform, or native as on webOS) stay jellyfin-web's. Where Jellyfin measured the frame right, its own answer
// goes back untouched. The scroller is hooked as the focus enters the guide in the TV layout, by a focus listener on
// document, ahead of the guide's own on the scroller; a new one emby-scroller makes (each time the guide is attached)
// is hooked at the next focus in the guide. The layout is looked at on each call. A right-to-left layout is left to
// jellyfin-web. Only guide.js's toCenter is judged and counted: the getPos it asks inside the focus event of an Up
// or Down, about the row being focused (that listener notes the event), always with immediate (slideTo goes where it
// says), so there a centre that differs from Jellyfin's is a step-in. Any other caller (toStart, toEnd,
// getCenterPosition, none of them on 12.4's guide) gets the corrected answer, neither judged nor counted.
// Checking: an Up or Down centring in a guide taller than its frame is the situation, judged on getPos's answer.
// Jellyfin's target leaving the focused row outside the frame is the bug (repaired, as always); Jellyfin's target
// equal to the centred one, short of either end of the guide, is a clean pass. Watching (off): jellyfin-web's
// answer goes back as it is until its target would leave the row outside the frame: that is reported, and the row
// centred, from that press on.

// jellyfin-web's getPos answer pos for a row in the guide's scroller s (frame el), against the same on el's own
// height: null where it can't tell (jellyfin-web's scroller not as expected, no answer, a right-to-left layout).
function guideCentring(el, s, pos) {
    var slider = typeof s.getScrollSlider === 'function' ? s.getScrollSlider() : null, frame = el.offsetHeight;
    if (!slider || typeof s.getScrollPosition !== 'function' || !pos || !(frame > 0) ||
        ![pos.start, pos.center, pos.end, pos.size].every(isFinite) ||
        document.documentElement.getAttribute('dir') === 'rtl') {
        return null;
    }
    // The frame size Jellyfin centred on, and its frame size before 10.9: the frame's offsetHeight, its padding
    // included (the guide's 15em at the bottom, livetv.scss, is room to scroll the last channels up to the middle,
    // inside the frame).
    var used = pos.start + pos.size - pos.end, centre = pos.center + (used - frame) / 2;
    // Where slideTo lands in the TV layout: never above the top; scrolled natively, the browser stops at the end.
    var native = typeof s.getScrollEventName === 'function' && s.getScrollEventName() === 'scroll';
    var bottom = native ? Math.max(el.scrollHeight - el.clientHeight, 0) : Infinity;
    var theirs = Math.min(Math.max(pos.center, 0), bottom), ours = Math.min(Math.max(centre, 0), bottom);
    var right = Math.abs(used - frame) < 1, at = s.getScrollPosition();
    return {
        frame: frame, theirs: theirs, ours: ours, right: right,
        same: Math.abs(theirs - ours) < 1,
        outside: !right && (pos.start < theirs - 1 || pos.start + pos.size > theirs + frame + 1),
        // a guide taller than its frame, and a row to scroll to short of either end, so that the two agreeing says
        // Jellyfin measured the frame right, not that both stopped at an end
        due: ours >= 1 && ours <= bottom - 1 && Math.max(slider.offsetHeight, slider.scrollHeight) > frame + 1,
        // getPos's answer on the real frame. isVisible: in view from where the scroller is (Jellyfin's own reckoning
        // when it scrolls by transform, the only way its slideTo reads it), so a row the frame shows stays where it
        // is when not asked to move at once, as it would have with Jellyfin's larger frame.
        pos: {
            start: pos.start, center: centre, end: pos.start - frame + pos.size, size: pos.size,
            isVisible: pos.start >= at && pos.start + pos.size <= at + frame
        }
    };
}

// The focus event of the guide's latest focus, noted by onGuideFocus ahead of guide.js's own listener.
var guideFocusEvent = null;

// Whether getPos is asked about the row being focused while its focus event is dispatched: guide.js's toCenter at an
// Up or Down. An event's eventPhase goes back to NONE (0) once it has been dispatched, and the note with it.
function guideCentringAsked(item) {
    var e = guideFocusEvent;
    if (e && !e.eventPhase) {
        e = guideFocusEvent = null;
    }
    return !!(e && item && typeof item.contains === 'function' && item.contains(e.target));
}

// The guide's getPos answer for item: corrected where Jellyfin centres on the wrong frame size, else undefined
// (Jellyfin's own, as it is). Judged and counted only where guide.js's toCenter asks (guideCentringAsked).
function guidePos(el, s, item, pos) {
    var c = layoutIs('tv') ? guideCentring(el, s, pos) : null;
    if (!c) {
        return undefined;
    }
    var judged = guideCentringAsked(item);
    var row = Math.round(pos.start) + '-' + Math.round(pos.start + pos.size) + ' px';
    if (judged && c.outside) {
        evidence('tv-guide-scroll', 'bug', 'Jellyfin would have left the focused row (' + row + ') outside the guide (' +
            Math.round(c.theirs) + '-' + Math.round(c.theirs + c.frame) + ' px)');
    } else if (judged && c.same && c.due) {
        evidence('tv-guide-scroll', 'clean', 'Jellyfin centred the focused row in the guide');
    }
    // read after the evidence: the bug, seen while watching, brings the fix back on
    if (c.right || !repairing('tv-guide-scroll')) {
        return undefined;
    }
    if (judged && !c.same) {
        applied('tv-guide-scroll', 'centred the focused row (' + row + ') in the guide at ' + Math.round(c.ours) +
            ' px, where Jellyfin would have scrolled to ' + Math.round(c.theirs) + ' px');
    }
    return c.pos;
}

// s, not this: jellyfin-web's getPos reads its scroller as self, so it answers whatever this it is asked with.
function hookGuideScroller(el) {
    var s = el.scroller;
    if (s && typeof s.getPos === 'function' && !s.getPos.__wcfGuide) {
        afterMethod(s, 'getPos', '__wcfGuide', function (self, args, pos) {
            return guidePos(el, s, args[0], pos);
        });
    }
}

// Captured on document: before the guide's own focus listener (on the scroller, captured) asks it to centre.
function onGuideFocus(e) {
    var t = e.target;
    var el = layoutIs('tv') && t && typeof t.closest === 'function' ? t.closest('.guideVerticalScroller') : null;
    if (el) {
        guideFocusEvent = e;
        hookGuideScroller(el);
    }
}

FIXES['tv-guide-scroll'] = function () {
    // Any browser can be set to the TV layout, and a layout can change without a reload: looked at on each focus.
    document.addEventListener('focus', onGuideFocus, true);
};

// ################################################################## fixes for computers
