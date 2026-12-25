// ================================================================== fix: app-links: jellyfin-web #8394
//
// Android app: a link to another site that opens in the same window (plugin changelogs and other Markdown text are
// plain <a href> links) loads inside the app's web view, which shows it with no address bar or back button and
// never hands it to a browser: the app has to be closed from the recent apps screen. Links that ask for a new window
// already go to the browser (the app's onCreateWindow), and jellyfin-web's own link buttons route through
// NativeShell.openUrl. Such a click goes to the phone's browser the same way. Only in the Android app, whose
// NativeInterface bridge is in place before the page loads. Not checked after upgrades: checking would mean letting
// a link trap the app.
function externalLink(e) {
    if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) {
        return null;
    }
    var a = e.target && e.target.closest ? e.target.closest('a[href]') : null;
    if (!a || a.hasAttribute('download')) {
        return null;
    }
    var target = (a.getAttribute('target') || '').toLowerCase();
    if (target && target !== '_self' && target !== '_top' && target !== '_parent') {
        return null; // a new window: the app hands it to the browser already
    }
    var url;
    try {
        url = new URL(a.getAttribute('href'), location.href);
    } catch (err) {
        return null;
    }
    return (url.protocol === 'http:' || url.protocol === 'https:') && url.origin !== location.origin ? url : null;
}

// The Android app's NativeInterface bridge, where it opens URLs in the phone's browser.
function appBridge() {
    var ni = window.NativeInterface;
    return ni && typeof ni.openUrl === 'function' ? ni : null;
}

FIXES['app-links'] = function () {
    if (!appBridge()) {
        return;
    }
    // On window, as the click bubbles: jellyfin-web's own link handlers have had their say by then.
    window.addEventListener('click', function (e) {
        if (!repairing('app-links')) {
            return;
        }
        var url = externalLink(e);
        if (!url) {
            return;
        }
        e.preventDefault();
        var shell = window.NativeShell;
        if (shell && typeof shell.openUrl === 'function') {
            shell.openUrl(url.href, '_blank');
        } else {
            appBridge().openUrl(url.href);
        }
        applied('app-links', url.host);
    });
};
