// ================================================================== shared: requests
// Requests made with XMLHttpRequest (jellyfin-web's SDK, and the dashboard's own): each fn(xhr, method, url) hears
// of every request as it is opened, all through one wrapper of open() (wrapXhrOpen).
var xhrOpenFns = null;

// The request for an item's media segments (intros, outros), with its media source's id.
var SEGMENTS_URL = /\/MediaSegments\/([^/?]+)(\?|$)/i;

// Requests sent to another address: each fn(method, url) of onRequestUrl's runs as an XMLHttpRequest or a fetch of an
// address given as text (jellyfin-web's always are) is made, and returns the address to use instead, or nothing. The
// other hooks then hear of that one.
var urlFns = [];

function urlToUse(method, url) {
    for (var i = 0; i < urlFns.length; i++) {
        url = attempt('a request\'s address', urlFns[i], [method, url]) || url;
    }
    return url;
}

function onRequestUrl(fn) {
    wrapFetch();
    wrapXhrOpen();
    urlFns.push(fn);
}

function onXhrOpen(fn) {
    wrapXhrOpen();
    xhrOpenFns.push(fn);
}

function wrapXhrOpen() {
    if (xhrOpenFns) {
        return;
    }
    xhrOpenFns = [];
    var proto = window.XMLHttpRequest && window.XMLHttpRequest.prototype;
    if (!proto || typeof proto.open !== 'function') {
        return;
    }
    beforeMethod(proto, 'open', function (self, args) {
        // as open() itself turns them into strings; one that can't be fails there the same way, the caller's
        // error and not a hook's, so it isn't listed
        var m, u;
        try {
            m = String(args[0]).toUpperCase();
            u = String(args[1]);
        } catch (e) {
            return;
        }
        if (!fetching) { // else the fetch wrapper has asked
            args[1] = u = urlToUse(m, u);
        }
        callEach(xhrOpenFns, [self, m, u], 'a request');
    });
}

// Requests answered by the server, from jellyfin-web's API client (fetch: 12.4's pages) and from its SDK
// (XMLHttpRequest: master's, and the newer pages'): each match(method, url) of onResponse's runs as a request is sent
// and returns what to note, or nothing; done(noted, status, header, method, url, text) runs on its answer, header(name)
// reading the answer's headers and text() its body (XMLHttpRequest's only: a fetch's comes later, so it has no text),
// ahead of Jellyfin's own handlers (fetch's are added after the wrapper returns; XMLHttpRequest's load comes before the
// SDK, axios, settles on loadend). One fetch wrapper (wrapFetch) and one open() listener for every fix that watches
// requests.
var responseFns = null; // [{ match, done }]

function notedBy(method, url) {
    var noted = null;
    for (var i = 0; i < responseFns.length; i++) {
        var value = attempt('a request (which fixes watch it)', responseFns[i].match, [method, url]);
        if (value) {
            (noted = noted || []).push({ done: responseFns[i].done, value: value });
        }
    }
    return noted;
}

function answered(noted, status, header, method, url, text) {
    for (var i = 0; i < noted.length; i++) {
        attempt('a request\'s answer', noted[i].done, [noted[i].value, status, header, method, url, text]);
    }
}

// jellyfin-web's fetches, through one wrapper of fetch put in place by the first fix that needs it: each
// fn(input, init) of onFetchSend's runs as a request is made and may return the init to send instead (a copy: the
// caller's own is left as it was); then onResponse's fixes hear of it; then each fn(input, init, result, send) of
// onFetchResult's may return a promise to give the caller instead of fetch's (result), send() making the same
// request again, heard by onResponse's fixes as the first was; send(signal) with a signal to give
// it up by, and past the browser's cache, where it would wait for the first one, still unanswered (20 s in Chromium). On a browser without fetch (old TVs' Chrome),
// jellyfin-web's polyfill is wrapped once it is set; it sends through XMLHttpRequest, whose open() inside the
// wrapper (fetching) onResponse's listener leaves to the wrapper.
var fetchSendFns = null, fetchResultFns = null, fetching = false;

function wrapFetch() {
    if (!fetchSendFns) {
        fetchSendFns = [];
        fetchResultFns = [];
        if (typeof window.fetch === 'function') {
            fetchWrapper(window.fetch);
        } else {
            whenSet('fetch', function (f) {
                if (typeof f === 'function') {
                    fetchWrapper(f);
                }
            });
        }
    }
}

function fetchWrapper(f) {
    window.fetch = keepMarks(function (input, init) {
        var args = arguments;
        if (urlFns.length && typeof input === 'string') {
            args[0] = input = urlToUse(fetchMethod(input, init), input);
        }
        for (var i = 0; i < fetchSendFns.length; i++) {
            var changed = attempt('a fetch', fetchSendFns[i], [input, init]); // failing: sent as it was
            if (changed) {
                init = changed;
                args = [input, init];
            }
        }
        var send = function (signal) {
            var sent;
            fetching = true;
            try {
                sent = f.apply(window, signal ? [input, copyOf(init, { cache: 'no-store', signal: signal })] : args);
            } finally {
                fetching = false;
            }
            try {
                if (responseFns && sent && typeof sent.then === 'function') {
                    noteFetch(sent, input, init);
                }
            } catch (e) { /* the request goes on as it was */ }
            return sent;
        };
        var result = send();
        for (var j = 0; j < fetchResultFns.length; j++) {
            result = attempt('a fetch\'s answer', fetchResultFns[j], [input, init, result, send]) || result;
        }
        return result;
    }, f);
}

function fetchMethod(input, init) {
    return String((init && init.method) || (input && typeof input === 'object' && input.method) || 'GET').toUpperCase();
}

function noteFetch(result, input, init) {
    var method = fetchMethod(input, init);
    var url = typeof input === 'string' ? input : String((input && input.url) || input);
    var noted = notedBy(method, url);
    if (noted) {
        result.then(function (response) {
            if (response) {
                answered(noted, response.status, function (name) {
                    return response.headers && typeof response.headers.get === 'function' ? response.headers.get(name) : null;
                }, method, url);
            }
        }, noop);
    }
}

function onFetchSend(fn) {
    wrapFetch();
    fetchSendFns.push(fn);
}

function onFetchResult(fn) {
    wrapFetch();
    fetchResultFns.push(fn);
}

// A request header's value in fetch's headers (a Headers object, [name, value] pairs or a plain object), or null.
function headerOf(headers, name) {
    if (!headers || typeof headers !== 'object') {
        return null;
    }
    if (typeof headers.get === 'function') {
        return headers.get(name);
    }
    if (Array.isArray(headers)) {
        for (var i = 0; i < headers.length; i++) {
            if (headers[i] && String(headers[i][0]).toLowerCase() === name) {
                return String(headers[i][1]);
            }
        }
        return null;
    }
    for (var key in headers) {
        if (Object.prototype.hasOwnProperty.call(headers, key) && key.toLowerCase() === name) {
            return String(headers[key]);
        }
    }
    return null;
}

// An XMLHttpRequest's load, for the fixes that noted it as it was opened.
function xhrLoaded() {
    var xhr = this;
    if (xhr.__wcfNoted) {
        answered(xhr.__wcfNoted, xhr.status, function (name) {
            return typeof xhr.getResponseHeader === 'function' ? xhr.getResponseHeader(name) : null;
        }, xhr.__wcfMethod, xhr.__wcfUrl, function () {
            return xhr.responseText;
        });
    }
}

function onResponse(match, done) {
    if (!responseFns) {
        responseFns = [];
        wrapFetch();
        onXhrOpen(function (xhr, method, url) {
            xhr.__wcfNoted = fetching ? null : notedBy(method, url);
            xhr.__wcfMethod = method;
            xhr.__wcfUrl = url;
            if (xhr.__wcfNoted && !xhr.__wcfHeard) {
                xhr.__wcfHeard = true;
                xhr.addEventListener('load', xhrLoaded);
            }
        });
    }
    responseFns.push({ match: match, done: done });
}
