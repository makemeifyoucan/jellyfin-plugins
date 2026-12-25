// ================================================================== fix: ui-language: jellyfin #18516, jellyfin-web #8708
//
// Every web client (browsers, the Android app) whose display language (Settings › Display) isn't the browser's own:
// Dashboard › Scheduled Tasks switches to the browser's language, and re-sorts, as soon as a task's progress comes in;
// the dashboard's running-task text and a video's track information (audio and subtitle names) show in the
// browser's language too. Jellyfin 12.4 localizes each request in the language it asks for (ASP.NET Core request
// localization: a culture / ui-culture query parameter, else Accept-Language), and fixes a WebSocket's language when
// it opens (WebSocketManager keeps the upgrade request's culture for every message it sends). jellyfin-web's SDK
// sends Accept-Language in the display language with its own requests (compat.ts, deviceInfo.languages), but its
// WebSocket (WebSocketService, @jellyfin/sdk 1.0.2: ws(s)://<server>/socket?ApiKey=<token>; every live update in
// 12.x goes through it) can carry no header, and the API client's fetches (jellyfin-apiclient: getItem and the
// dashboard's older pages) send none: the browser's Accept-Language decides both.
// Here, while jellyfin-web's display language (globalize puts it, lower case, on <html lang>) isn't the browser's
// first language, a WebSocket opened to the server's /socket without a culture gets ui-culture=<display language>,
// and a fetch to the server's API (outside /web/) without an Accept-Language gets the one the SDK sends
// ("fr-ca,fr"). Both are decided as each is made, so a change of display language applies from the next: jellyfin-web
// reopens its socket itself then (a LANGUAGE_CHANGE updates the SDK, whose update() reopens the socket with
// updateUrl), and a reconnect after a dropped connection is a new socket too. Where the two languages agree, as for
// everyone who hasn't picked one, nothing is touched. Counted for each socket, and once a page (and display language)
// for requests, which are many. A Request object passed to fetch is left as it is (jellyfin-web passes URLs), and so
// is an init with members it inherits (a Request as the init), which a copy would lose; so is WebSocket on a browser
// without Proxy.
// Checking: a server socket, or an API client request, made while the languages differ is the situation. The API
// client's Authorization names its device (jellyfin-apiclient 1.11.0 setRequestHeaders: "MediaBrowser Client=...,
// Device=..., DeviceId=..., Version=..., Token=..."); a plugin script's own fetch sends "MediaBrowser Token=..."
// alone, and tells nothing of jellyfin-web. Carrying a language of jellyfin-web's own (a culture parameter, an
// Accept-Language) is a clean pass; none is the bug (and the display language is added, as the fix always does).
// Watching (off): the bug is reported, and that socket or request already gets the language.
var uiLanguageRequests = ''; // the display language requests were last counted for, on this page

// The display language when the server would answer in another (it isn't the browser's first language, compared as
// jellyfin-web names it: lower case, with '-'); '' when they are the same, and before jellyfin-web has set it.
// Asked on every request: worked out again only when either language changes.
function displayLanguage() {
    var lang = document.documentElement.getAttribute('lang') || '', nav = window.navigator || {};
    var browser = (nav.languages && nav.languages[0]) || nav.language || '';
    if (lang !== languageSeen[0] || browser !== languageSeen[1]) {
        languageSeen = [lang, browser];
        var l = String(lang).toLowerCase(), b = String(browser).replace(/_/g, '-').toLowerCase();
        // a culture name only: it goes into a header and a URL
        languageShown = /^[a-z]{2,3}(-[a-z0-9]{1,8})*$/.test(l) && l !== b ? l : '';
    }
    return languageShown;
}

var languageSeen = [null, null], languageShown = ''; // the languages displayLanguage last saw, and its answer

// What the SDK sends as Accept-Language for a display language (getLanguages): the culture, then its language.
function acceptLanguage(culture) {
    var base = culture.split('-')[0];
    return base !== culture ? culture + ',' + base : culture;
}

// fetch's headers (headerOf's), in the same form, with one more (a Headers object comes with the browser's, or the
// polyfill's, Headers).
function withHeader(headers, name, value) {
    if (headers && typeof headers.get === 'function') {
        var h = new Headers(headers);
        h.set(name, value);
        return h;
    }
    if (Array.isArray(headers)) {
        return headers.concat([[name, value]]);
    }
    var o = headers && typeof headers === 'object' ? copyOf(headers) : {};
    o[name] = value;
    return o;
}

// The address to open a WebSocket at instead, in the display language, or null to open it as asked.
function languageSocket(url) {
    var culture = displayLanguage(), parts = /^([^?#]*)(\?[^#]*)?(#.*)?$/.exec(url);
    var path = culture && parts ? serverPath(parts[1]) : null;
    if (path !== '/socket') {
        return null;
    }
    if (/[?&](?:ui-)?culture=/i.test(parts[2] || '')) {
        evidence('ui-language', 'clean', 'jellyfin-web opened the server socket in a language of its own');
        return null;
    }
    if (!bug('ui-language', 'the server socket opened without the display language (' + culture + '), so in the browser\'s')) {
        return null;
    }
    applied('ui-language', 'opened the server socket in the display language (' + culture + '), not the browser\'s');
    return parts[1] + (parts[2] ? parts[2] + '&' : '?') + 'ui-culture=' + encodeURIComponent(culture) + (parts[3] || '');
}

// Whether every member of o is its own, so that a copy of it (copyOf) has them all.
function allOwn(o) {
    for (var k in o) {
        if (!Object.prototype.hasOwnProperty.call(o, k)) {
            return false;
        }
    }
    return true;
}

// Whether fetch's headers are of a kind headerOf and withHeader read: none, a Headers object, [name, value] pairs or a
// plain object (another sequence of pairs, a Set say, would lose its members in the copy).
function readableHeaders(h) {
    if (h === undefined || Array.isArray(h) || (h && typeof h.get === 'function')) {
        return true;
    }
    return Object.prototype.toString.call(h) === '[object Object]' && !(typeof Symbol === 'function' && Symbol.iterator && h[Symbol.iterator]);
}

// fetch's init to send instead, with the display language, or null to send the request as it is.
function languageRequest(input, init) {
    var url = typeof input === 'string' ? input : input && input.href; // a URL object; a Request has none
    var culture = typeof url === 'string' ? displayLanguage() : '', path = null;
    if (culture) {
        try {
            path = serverPath(new URL(url, document.baseURI || window.location.href).href, true);
        } catch (e) { /* not an address */ }
    }
    if (path === null || path.indexOf('/web/') === 0 || (init && (typeof init !== 'object' || !allOwn(init) || !readableHeaders(init.headers)))) {
        return null; // elsewhere, the web client's own files, or an init a copy would lose members of
    }
    var headers = init && init.headers;
    var apiClient = /^MediaBrowser .*\bDeviceId="/i.test(headerOf(headers, 'authorization') || '');
    if (headerOf(headers, 'accept-language') !== null) {
        if (apiClient) {
            evidence('ui-language', 'clean', 'jellyfin-web\'s API client sent a language of its own');
        }
        return null;
    }
    if (apiClient) {
        evidence('ui-language', 'bug', 'jellyfin-web\'s API client sent a request without the display language (' + culture + '), so in the browser\'s');
    }
    if (!repairing('ui-language')) {
        return null;
    }
    var changed = copyOf(init, { headers: withHeader(headers, 'Accept-Language', acceptLanguage(culture)) });
    if (uiLanguageRequests !== culture) {
        uiLanguageRequests = culture;
        applied('ui-language', 'sent jellyfin-web\'s requests in the display language (' + culture + '), not the browser\'s');
    }
    return changed;
}

// window.WebSocket becomes a Proxy of itself whose construct step may change the address: instanceof, the
// constants (WebSocket.OPEN, which the SDK reads) and the prototype stay the browser's own.
function hookSockets() {
    var WS = window.WebSocket;
    if (typeof WS !== 'function' || typeof Proxy !== 'function' || typeof Reflect !== 'object') {
        return;
    }
    window.WebSocket = new Proxy(WS, {
        construct: function (target, args, newTarget) {
            var asked = null;
            try {
                asked = args.length ? String(args[0]) : null; // as WebSocket itself reads it
            } catch (e) { /* the caller's: WebSocket fails on it the same way */ }
            var url = asked === null ? null : attempt('a socket opening', languageSocket, [asked]); // failing, opened as asked
            if (url) {
                args = [url].concat(Array.prototype.slice.call(args, 1));
            }
            return Reflect.construct(target, args, newTarget);
        }
    });
}

FIXES['ui-language'] = function () {
    hookSockets();
    onFetchSend(languageRequest);
};
