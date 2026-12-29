// ================================================================== shared: the page

// One listener for the page coming back to the front (from another app, the app's own player, the lock screen).
var visibleFns = null;

function onVisible(fn) {
    if (!visibleFns) {
        visibleFns = [];
        document.addEventListener('visibilitychange', function () {
            if (!document.hidden) {
                callEach(visibleFns, [], 'the page shown again');
            }
        });
    }
    visibleFns.push(fn);
}

// Whether a page event the window hears is jellyfin-web's own, of a view shown or left, not the browser's of the page:
// viewManager.js v12.4 sends "pageshow" (60-64; a React page's, Page.tsx 63) and "pagehide" (dispatchViewEvent, 77-99)
// from its views, and they bubble.
function sentByView(e) {
    return e.target.nodeType === 1;
}

// One listener for jellyfin-web's video page (#videoOsdPage, video/index.js) starting to close, however it is left
// (the router's pushState or replaceState, Back, a link): viewManager fires viewbeforehide, which bubbles, on the
// view it leaves, for the next of its own views (viewContainer's onBeforeChange) and for a React page alike
// (Page.tsx, through viewManager.hideView()); viewhide follows it on the same view. The page's own handlers hang on
// it too, among them onViewHideStopPlayback (a video still playing: fullscreen given back, the player stopped).
// Captured on the document, so each fn runs ahead of them. A page in a layout of its own (the dashboard's, the
// metadata editor's, plugin pages) takes the old layout's views, the video page among them, out of the document
// before viewManager closes the one left, so that viewbeforehide reaches only the page: it is heard there too,
// captured on the page from when it is shown (viewbeforeshow), which runs it ahead of the page's own handlers
// (at the target, capturing listeners go first: Chromium 89 on, Firefox 89 on).
var videoClosingFns = null;

function onVideoPageClosing(fn) {
    if (!videoClosingFns) {
        videoClosingFns = [];
        document.addEventListener('viewbeforehide', function (e) {
            if (e.target && e.target.id === 'videoOsdPage') {
                videoPageClosing();
            }
        }, true);
        document.addEventListener('viewbeforeshow', function (e) {
            if (e.target && e.target.id === 'videoOsdPage') {
                hearVideoPage(e.target);
            }
        }, true);
    }
    videoClosingFns.push(fn);
}

// Hears the video page closing out of the document (in it, the document's listener hears it). Once a page: the
// same listener.
function hearVideoPage(page) {
    page.addEventListener('viewbeforehide', videoPageClosingOutside, true);
}

function videoPageClosingOutside(e) {
    if (!document.documentElement.contains(e.currentTarget)) {
        videoPageClosing();
    }
}

function videoPageClosing() {
    callEach(videoClosingFns, [], 'the video page closing');
}

// ------------------------------------------------------------------ the page: style rules

// Style rules that fixes add, all in one <style> element of this script's, made with the first. A fix scopes its
// rules under a class of its own on <html>, there while it repairs, so its check can see Jellyfin's own layout by
// taking that class off for a moment (withoutClass).
var styleElement = null;

function addStyle(css) {
    if (!styleElement) {
        styleElement = document.createElement('style');
        styleElement.setAttribute('data-web-client-fixes', '');
        (document.head || document.documentElement).appendChild(styleElement);
    }
    styleElement.appendChild(document.createTextNode(css + '\n'));
}

// Calls fn with each element as it comes to show, or to match, under a style rule of the fix's that runs an animation of
// this name (animation: <name> 1ms): one that changes nothing, here only to be heard. One listener for them all.
var shownFns = null;

function onShown(name, fn) {
    if (!shownFns) {
        shownFns = {};
        document.addEventListener('animationstart', function (e) {
            if (Object.prototype.hasOwnProperty.call(shownFns, e.animationName)) {
                attempt('an element shown', shownFns[e.animationName], [e.target]);
            }
        }, true);
    }
    shownFns[name] = fn;
    addStyle('@keyframes ' + name + ' { from { opacity: 1; } to { opacity: 1; } }');
}

// Puts a style fix's rules on (its class, 'wcf-' + its id, on <html>) if it repairs: at the start, and again when a
// watch sees the bug and brings the fix back. Whether they are on.
function ruleOn(fix) {
    if (!repairing(fix)) {
        return false;
    }
    document.documentElement.classList.add('wcf-' + fix);
    return true;
}

// fn's result, worked out with the class off <html> and put back within the same script step: the page is never
// drawn without it.
function withoutClass(cls, fn) {
    var root = document.documentElement, had = root.classList.contains(cls);
    if (had) {
        root.classList.remove(cls);
    }
    try {
        return fn();
    } finally {
        if (had) {
            root.classList.add(cls);
        }
    }
}

// ------------------------------------------------------------------ the page: stepping into its functions

// wrapper, put in place of original, given original's marks it hasn't itself (its own enumerable properties holding
// a plain value: a flag, a name): the marks another script left on its wrapper of a shared method (to find it on
// top, or not to wrap twice) stay where it looks, whichever of the two wrapped first. Not an object or function it
// keeps there (the function it wrapped, say, for taking its wrapper off again): on WCF's wrapper that would take
// WCF's off with it. Every wrapper a fix puts in place goes through here, at its assignment, and is counted: how
// many of WCF's wrappers are stacked at a function (__wcfWraps, not enumerable, so no wrapper keeps it as a mark).
// The fixes that step into one method share one wrapper (chainMethod), and the tests' wrapper guard holds each to one.
function keepMarks(wrapper, original) {
    var wraps = 1;
    if (typeof original === 'function') {
        try {
            Object.keys(original).forEach(function (key) {
                var mark = Object.getOwnPropertyDescriptor(original, key), value = mark.value;
                if (!('value' in mark) || (value !== null && (typeof value === 'object' || typeof value === 'function')) ||
                    Object.prototype.hasOwnProperty.call(wrapper, key)) {
                    return;
                }
                Object.defineProperty(wrapper, key, mark);
            });
            wraps += original.__wcfWraps || 0; // after the marks: a function that won't say keeps them all the same
        } catch (e) { /* the wrapper works without them */ }
    }
    Object.defineProperty(wrapper, '__wcfWraps', { value: wraps, configurable: true });
    return wrapper;
}

// fn's result, with obj[name] answered by make(the method it had) while fn runs, put back as it was (obj's own, or
// the one it inherits) when fn returns or throws.
function whileSwapped(obj, name, make, fn) {
    var hadOwn = Object.prototype.hasOwnProperty.call(obj, name), original = obj[name];
    obj[name] = keepMarks(make(original), original);
    try {
        return fn();
    } finally {
        if (hadOwn) {
            obj[name] = original;
        } else {
            delete obj[name];
        }
    }
}

// Steps into obj[name], a method: make(method) gives the function that answers its calls from now on, method being
// what answered them until now (the fixes that stepped in before, then the method as the script found it). However
// many fixes step into it, obj[name] is wrapped once, by the first, while no other script wraps over that wrapper
// (the root CLAUDE.md's "Scripts every device loads"): that wrapper calls the last fix's function, so the last fix
// runs first, as stacked wrappers would. Its chain hangs on the wrapper itself, not in a list here, so an object
// that goes (a query observer) takes its chain with it, and counts the fixes in it (links) for the tests' wrapper
// guard. mark: set (true) on the wrapper, where tests look for it, and a fix may, not to step in twice. first: it runs
// before the fixes that step in later too. Whether obj has that method.
function chainMethod(obj, name, make, mark, first) {
    var current = obj && obj[name];
    if (typeof current !== 'function') {
        return false;
    }
    var chain = null;
    try {
        chain = current.__wcfChain;
    } catch (e) { /* another script's wrapper that won't say: not the script's */ }
    // Joined only while the chain's own wrapper is obj[name] itself: not one obj inherits (wrapped on its own, over
    // it), nor one another script's wrapper over it answers for (a Proxy reads through, a copy of its properties
    // carries it), wrapped over as stacked wrappers were, nor another method's that obj[name] holds too.
    if (!chain || chain.obj !== obj || chain.name !== name || chain.wrapper !== current) {
        var wrapper = function () {
            return (chain.first || chain.top).apply(this, arguments);
        };
        chain = { obj: obj, name: name, top: current, wrapper: wrapper, links: 0 };
        Object.defineProperty(wrapper, '__wcfChain', { value: chain }); // not enumerable: no wrapper keeps it as a mark
        obj[name] = keepMarks(wrapper, current);
    }
    if (first) {
        chain.first = make(chain.first || function () {
            return chain.top.apply(this, arguments);
        });
    } else {
        chain.top = make(chain.top);
    }
    chain.links++;
    if (mark) {
        try {
            chain.wrapper[mark] = true;
        } catch (e) { /* that mark copied from another script's wrapper, fixed there: as it is */ }
    }
    return true;
}

// Steps into obj[name], a method (usually a prototype's): the method runs as asked, then after(self, args, result),
// whose failure the caller never sees; an answer from after other than undefined is returned in place of the
// method's. mark: as chainMethod's; what: how a failure of after is listed (name if not given). Whether obj has that
// method.
function afterMethod(obj, name, mark, after, what) {
    return chainMethod(obj, name, function (method) {
        return function () {
            var result = method.apply(this, arguments);
            try { // not attempt(): one less call on these methods' every use
                var answer = after(this, arguments, result);
                if (answer !== undefined) {
                    return answer;
                }
            } catch (e) {
                hookFailed(what || name, e); // as the method answered
            }
            return result;
        };
    }, mark);
}

// Steps into obj[name], a method: before(self, args) runs first, whose failure the caller never sees, then the method
// as asked, whose answer is the call's. what: as afterMethod's. Whether obj has that method.
function beforeMethod(obj, name, before, what) {
    return chainMethod(obj, name, function (method) {
        return function () {
            try { // as afterMethod's
                before(this, arguments);
            } catch (e) {
                hookFailed(what || name, e); // the method runs all the same
            }
            return method.apply(this, arguments);
        };
    });
}

// Puts answer(self, value) in place of the getter of proto's property name, value being what that getter gives.
// Whether proto has such a getter.
function wrapGetter(proto, name, answer) {
    var desc = proto && Object.getOwnPropertyDescriptor(proto, name);
    if (!desc || typeof desc.get !== 'function') {
        return false;
    }
    var get = desc.get, wrapped = function () {
        var value = get.call(this);
        try {
            return answer(this, value);
        } catch (e) {
            hookFailed(name, e);
            return value; // as it came
        }
    };
    Object.defineProperty(proto, name, { get: keepMarks(wrapped, get), configurable: true, enumerable: desc.enumerable });
    return true;
}

// ------------------------------------------------------------------ the page: whose it is, and where it shows

// Ids as jellyfin-web and the server write them (with or without dashes); '' for none.
function idOf(id) {
    return String(id || '').replace(/-/g, '').toLowerCase();
}

// The id of the user signed in on this page, as ApiClient has it; '' for nobody.
function signedInUser() {
    var api = window.ApiClient;
    try {
        return String((api && typeof api.getCurrentUserId === 'function' && api.getCurrentUserId()) || '');
    } catch (e) {
        return '';
    }
}

// Whose page it is: the user signed in on it, or once they have signed out, still them until the next one signs in
// (server-name's refusals come just after a sign-out). '' before anyone has signed in. The last one is the user of
// jellyfin-web's last 'localusersignedin' (connectionManager.js onLocalUserSignIn: every sign-in, a saved one's at
// page load too), heard only while a fix is being checked (noteSignIns).
var lastSignedIn = '';

function pageUser() {
    return signedInUser() || lastSignedIn;
}

function noteSignIns() {
    onTrigger('localusersignedin', function (obj, args, dispatch) {
        lastSignedIn = String((args && args[0] && args[0].Id) || '');
        return dispatch();
    });
}

// One of the signed-in user's settings as jellyfin-web's userSettings keeps it: in localStorage as '<user id><suffix>',
// the id as ApiClient has it. null before anyone signs in, when unset, or where it can't be read.
function userSetting(suffix) {
    try {
        var user = signedInUser();
        return user ? window.localStorage.getItem(user + suffix) : null;
    } catch (e) {
        return null;
    }
}

// The Android app: its NativeInterface bridge is in place before the page loads (LG's webOS app, which also has a
// NativeShell, has none).
function androidApp() {
    return !!window.NativeInterface;
}

// Chrome, Edge, Brave and other Chromium browsers on a computer.
function desktopChromium() {
    var ua = navigator.userAgent || '';
    return /Chrome\/\d+/.test(ua)
        && !/Android|Mobile|; wv\)|Tizen|Web0S|webOS|SmartTV|SMART-TV|CrKey|PlayStation|Xbox/i.test(ua);
}

// The layout jellyfin-web laid the page out in ('mobile', 'tv', ...), as the class it puts on <html>.
function layoutIs(name) {
    return document.documentElement.classList.contains('layout-' + name);
}

// A route as the hash has it (#/details?id=1, or #!/details: /details).
function routeOf(hash) {
    return String(hash || '').replace(/^#!?/, '').split('?')[0];
}

// jellyfin-web's side menu on phones (MUI's SwipeableDrawer): shut, though it may show, held for a swipe or fading out. Its
// paper is deaf to taps until it is open.
function sideMenuShut(menu) {
    return menu.querySelector('.MuiDrawer-paper').style.pointerEvents === 'none';
}

// A touch event at no place (NaN), for the side menu: MUI (@mui/material 6.5.0, SwipeableDrawer.js) hears touches on
// the document, but no touchcancel. A touchend ends the touch the menu follows, by the speed of the moves before it.
// Every other listener on the document hears it too: a touchmove stops jellyfin-web's lyrics from following the song.
function touchNowhere(type) {
    var e = new Event(type);
    e.touches = e.changedTouches = [{ pageX: NaN, clientY: NaN }];
    document.dispatchEvent(e);
}
