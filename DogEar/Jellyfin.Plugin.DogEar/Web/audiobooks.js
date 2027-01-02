/*
 * DogEar (audiobooks for Jellyfin) - web client.
 * Injected into jellyfin-web by the server (browser and the Android app, which loads the same page), after DogEar's
 * audio player (player.js). Books play in that player through jellyfin-web's playbackManager, which keeps the queue
 * and reports progress, so background playback, the lock screen, the Android notification and casting keep working;
 * commands through the server are only the fallback. No jellyfin-web internals are imported.
 *
 * One script, one closure, in three parts (marked "// ===="), each in sections (marked by a long "// ------" rule); the
 * longer sections are in sub-sections (marked "// ---- "), listed here in brackets:
 *   playback   (first, the shared state) utilities [diagnostics · the server · the player and the book] · book data ·
 *              following the player [looking at the player · a file whose book isn't known · a change on its way] ·
 *              when to look at the player ·
 *              where the player is in the book · the book's end [Jellyfin's queue after the book] ·
 *              reaching the player reliably [how long the player takes to respond] ·
 *              starting a book [the connection test a light file doesn't need · what is queued with the book ·
 *              watching the start until it plays] ·
 *              commands [seeks and skips · play and pause · Play after a long pause · a stream that broke off · chapters and stop] ·
 *              smart rewind · voice boost · speed · sleep timer ·
 *              next, previous and seeks by chapter [a press held until the server answers ·
 *              a Next or Previous while the last one's file comes · the hooks] ·
 *              lock screen and notification · another device (Cast to device) [on the playing device · on the remote ·
 *              the controlled device's reports and commands]
 *   UI         Jellyfin's parts · shared UI helpers · history: pages and dialogs ·
 *              pages [opening each kind, the player on its route, and a page's content loaded ·
 *              what failed to load, asked for again] ·
 *              dialogs [the focus, and a dialog closed · menus, confirm, prompt and forms ·
 *              Escape and the Android back button] ·
 *              cards, rows and lists [cards · rows of cards · lists] · book actions ·
 *              home rows [where the rows go on Jellyfin's home page] · the Favorites tab ·
 *              the book page · a chapter's menu and the chapter editor · the series page ·
 *              the library page [drawing its groups, and the page's clicks] · listening stats ·
 *              the player page [drawing the player · the player's menus] ·
 *              the way back after a jump [seeing the jump · the button] · the now-playing bar · up next · edit metadata ·
 *              identify · combine or convert a book's files · Jellyfin's own detail pages
 *   start-up   routing · sizes, styles and the stop button from the settings · live updates ·
 *              start-up and boot [the user's settings · boot]
 */
(function () {
    'use strict';

    if (window.__audiobooksPlugin) {
        return;
    }
    // DogEar's player (player.js, loaded just before): jellyfin-web makes it from config.json's plugin list (the server
    // adds it) and hands it its parts. With its playbackManager books play, stop and seek on this device directly, as
    // the Android app always could, instead of asking the server to send the command back over the websocket (seconds
    // of delay, or lost, whenever that connection is down or reconnecting); its toast, confirm, loading, globalize and
    // appRouter are Jellyfin's own. The hooks set here (hookPlayerEvents) are how the player asks DogEar.
    var hub = window.__dogearPlayer = window.__dogearPlayer || {};
    if (typeof hub.item !== 'function') {
        // player.js didn't run (its request failed): DogEar works as when jellyfin-web never made the player, with its
        // rows and pages, and books sent to Jellyfin's own player. These are player.js's answers for no player.
        hub.item = hub.element = hub.position = function () { return null; };
        hub.fileLength = function () { return 0; };
        hub.rate = function () { return 1; };
        hub.seek = hub.setRate = hub.setGain = hub.watch = hub.picked = hub.giveUp = function () {};
        hub.boost = hub.boostOn = hub.wake = hub.boostAvailable = hub.changing = hub.seeking = hub.moving = hub.brokeOff = function () { return false; };
        hub.contextState = function () { return 'none'; };
        hub.lastStop = hub.picks = hub.starts = hub.leftAt = function () { return 0; };
        hub.picksSince = function () { return []; };
        hub.stoppedFor = function () { return ''; };
    }

    function jellyfin(part) {
        return (hub.deps && hub.deps[part]) || null;
    }

    var scriptSrc = (document.currentScript && document.currentScript.src) || '';
    window.__audiobooksPlugin = { version: '1.0.0' };

    var TICKS = 10000000;
    var cfg = null;
    var userId = null;         // whose settings are loaded (cleared to retry when loading them fails)
    var knownUser = null;      // who is signed in, as last seen; the caches below hold this user's data
    var configLoading = false;
    var state = {
        detail: null,          // BookDetailDto of the book currently playing / shown in the player
        itemId: null,          // file item id playing
        fileIndex: 0,          // the place last known in the book (see place): a file of it,
        pos: 0,                // and the ticks into that file
        paused: true,
        playing: false,        // something from a book is loaded in the player
        planned: { at: 0 },    // the last start playBook asked for, its record (planPending, keepPause, watchStart)
        resolving: null,       // the id of the playing file whose book is being loaded
        creditsAllowed: null,  // {book, index}: a credits chapter the listener picked on purpose (creditsPick), or the end
                               // credits when the next book didn't come (settleNext)
        pickedBook: null,      // {id, file, pos}: the stopped book whose place was picked since its stop, and its place before
                               // (stoppedHere, dropPick)
        endHandledFor: null,   // book id whose end (auto-play next / finish) has been handled
        goingOn: null,         // {book, picks, planned, plan, silent, stopped, paused, seeking, off}: the book that ended here (its
                               // details), what had been asked for by then (hub.picks, planned), the next book's start (its
                               // record) once asked for, whether the book plays on meanwhile, unheard, has stopped (bookEnded,
                               // onStopped) or was paused since, and whether a seek asked for before is still to land
                               // (seeking: backFromEnd); off: another user has signed in since, so it doesn't come
        creditsRest: null,     // {book, at}: the book seen at rest, paused, at its skipped end credits, since when (look): over at a Stop (onStopped)
        endedBook: null,       // book id whose last file the player has just played to its end, until its stop (onFileEnded)
        upNextCancelled: null, // book id whose "up next" countdown was cancelled
        resolveFailed: null,   // {id, at, detail}: the playing file whose book couldn't be loaded (retryResolve), and a
                               // newer answer for that book (loadDetail)
        ratePick: null,        // {id, rate, made (settingsTurn)}: a speed picked for the file playing while its book isn't known (onRateChosen, setRate)
        bedtimeOwed: false,    // played on while its book isn't known: bedtime's timer starts once it is (bedtimeSleep)
        bookless: null         // the id of the playing file, once known to be of no book (noBook)
    };
    var resolveCache = {};     // itemId -> bookId | false
    var detailCache = {};      // bookId -> {t, detail}
    var sleep = null;          // {mode:'time', loose (set as something else than a book shown here plays: true, or the id of a book on its way, whose timer it is once that plays), endAt | left + pausedAt} | {mode:'chapter', book, chapter, bedtime}: the chapter it ends with, whether bedtime set it
    // Continue Listening (top of home), Recently Added (above Jellyfin's "Latest" rows), New in Your Series and Listen
    // Again (after them), Audiobooks (Favorites tab)
    var shelves = { cl: null, ra: null, ns: null, la: null, fav: null };
    var shelfLoading = false;  // or 'again': asked for meanwhile (refreshShelf)
    var earlyHome = null;      // {at, promise (null once failed)}: the home rows, asked for together with the settings when a load starts on home
    var shelfAt = 0; // last shelf refresh, so the periodic refresh doesn't repeat a fresh one
    var shelfFailed = null;    // the rows' last request failed (failedNow)
    var homeSections = null;   // the user's Jellyfin home sections in slot order, from the Home request (see homeSlot)

    // ================================================================== playback

    // ------------------------------------------------------------------ utilities

    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    function el(html) {
        var d = document.createElement('div');
        d.innerHTML = html.trim();
        return d.firstChild;
    }

    // Writes only what changed: render runs every second while the player is open.
    function setText(node, text) {
        if (node && node.textContent !== text) {
            node.textContent = text;
        }
    }

    function setTitle(node, text) {
        if (node && node.title !== text) {
            node.title = text;
        }
    }

    // "1 book", "3 books".
    function countText(n, one, many) {
        return n + ' ' + (n === 1 ? one : many);
    }

    function fmt(ticks) {
        var t = Math.max(0, Math.floor((ticks || 0) / TICKS));
        var h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
        return (h > 0 ? h + ':' + String(m).padStart(2, '0') : m) + ':' + String(s).padStart(2, '0');
    }

    function human(ticks) {
        var mins = Math.round((ticks || 0) / TICKS / 60);
        if (mins < 1) {
            return '<1m';
        }
        var h = Math.floor(mins / 60), m = mins % 60;
        return h > 0 ? h + 'h ' + m + 'm' : m + 'm';
    }

    function store(key, value) {
        try {
            if (value === undefined) {
                return window.localStorage.getItem('abp.' + key);
            }
            if (value === null) {
                window.localStorage.removeItem('abp.' + key);
            } else {
                window.localStorage.setItem('abp.' + key, String(value));
            }
        } catch (e) { /* storage unavailable */ }
        return null;
    }

    function normId(id) {
        return String(id || '').replace(/-/g, '').toLowerCase();
    }

    // How long ago a time this page took (Date.now()) was, in ms. One ahead of the clock (set back since: a TV
    // correcting its time) counts as long ago, or what waits for it to age would wait as long as the clock went back.
    function elapsed(at) {
        var now = Date.now();
        return now < at ? Infinity : now - at;
    }

    // elapsed() for a wait that holds something back (o[key]: its start), checked over and over: one ahead of the clock
    // starts again now, neither ending at once nor lasting as long as the clock went back. Not for a decision taken
    // once, which the first check after a set back would take at 0 ms (stopDropped's also uses performance.now).
    function waited(o, key) {
        var now = Date.now();
        o[key] = Math.min(o[key], now);
        return now - o[key];
    }

    // A wait of `ms` before fn, for what only a shown page needs: one that ends on a hidden page asks for nothing, and
    // fn runs as the page shows. soon() starts it (over again, when it runs already), stop() ends it.
    function shownTimer(fn, ms) {
        var timer = null, due = false; // due: over, on a hidden page
        function stop() {
            clearTimeout(timer);
            if (due) {
                due = false;
                document.removeEventListener('visibilitychange', run);
            }
        }
        function run() {
            stop();
            due = document.hidden;
            if (due) {
                document.addEventListener('visibilitychange', run);
            } else {
                fn();
            }
        }
        return { stop: stop, soon: function () { stop(); timer = setTimeout(run, ms); } };
    }

    // Comparers built once (localeCompare with options builds a collator per call): names as Jellyfin sorts them,
    // numbers in order ("Book 2" before "Book 10"), with case and accents ignored or not.
    function collator(options) {
        try {
            return new Intl.Collator(undefined, options).compare;
        } catch (e) {
            return function (a, b) { return a.localeCompare(b); };
        }
    }

    var compareNames = collator({ numeric: true, sensitivity: 'base' });
    var compareTitles = collator({ numeric: true });

    // ---- diagnostics: a short rolling log of playback events, sent to the server log when something goes wrong

    var diagLog = [];
    var diagSentAt = 0;

    function diag(event, data) {
        var line = new Date().toISOString().slice(11, 23) + ' ' + event;
        if (data !== undefined) {
            try {
                line += ' ' + (typeof data === 'string' ? data : JSON.stringify(data));
            } catch (e) { /* unserialisable */ }
        }
        diagLog.push(line);
        if (diagLog.length > 150) {
            diagLog.shift();
        }
    }

    // Runs fn with its error kept from the caller (jellyfin-web's start of playback, the settings' arrival): logged, and
    // still reported a turn later, as a listener's error is. Gives fn's answer (undefined when it threw). A step logs
    // each message once a minute at most, and three messages a minute at most: a step that throws each time (each
    // second, each DOM change), two that share a name, or an error whose text changes each time would otherwise fill
    // the 150 lines the diagnostics keep, and lose what came before them. A clock set back starts the minute again.
    var failures = Object.create(null); // step's name → { at: its minute's start, said: messages logged in it, lines }
    function safely(what, fn) {
        try {
            return fn();
        } catch (e) {
            var said;
            try {
                said = String(e);
            } catch (x) {
                said = 'an error with no text'; // an object that can't be a string (no prototype, a revoked Proxy)
            }
            var now = Date.now(), minute = failures[what];
            if (!minute || elapsed(minute.at) >= 60000) {
                minute = failures[what] = { at: now, said: Object.create(null), lines: 0 };
            }
            if (!minute.said[said] && minute.lines < 3) {
                minute.said[said] = true;
                minute.lines++;
                diag(what, said);
            }
            setTimeout(function () { throw e; }, 0);
        }
    }

    // At most once every two minutes; it ends up in Jellyfin's log (Dashboard › Logs) as "DogEar diagnostics".
    function sendDiagnostics(reason) {
        if (elapsed(diagSentAt) < 120000 || !client()) {
            return;
        }
        diagSentAt = Date.now();
        diag('report', reason);
        api.post('Diagnostics', null, { Reason: reason, UserAgent: navigator.userAgent, Events: diagLog.slice() }).catch(function () {});
    }

    // ---- the server: Jellyfin's ApiClient, image URLs and DogEar's API

    function client() {
        return window.ApiClient;
    }

    // Jellyfin's sign out keeps its ApiClient, with no user and no token.
    function signedIn() {
        var c = client();
        return !!(c && c.getCurrentUserId && c.getCurrentUserId() && c.accessToken && c.accessToken());
    }

    function imageUrl(book, height) {
        return book && book.ImageItemId ? itemImageUrl(book.ImageItemId, book.ImageTag, height || 300, height || 300) : null;
    }

    function itemImageUrl(id, tag, height, width) {
        var q = { fillHeight: height, fillWidth: width, quality: 90 };
        if (tag) {
            q.tag = tag;
        }
        return client().getUrl('Items/' + id + '/Images/Primary', q);
    }

    // A request that can't go out (ApiClient's getUrl throws while it has no server address, another script's wrapper
    // fails) fails as one that did, so what waits for its answer hears of it: the settings, the home rows and the
    // favourites are marked as on their way while asked for, and a request that threw instead left them so for good.
    // Its error is still reported a turn later, as a listener's is. One that gives no promise fails so too (start()
    // threw at its then, the settings left on their way for good), and a promise with no catch becomes a native one.
    function request(send) {
        try {
            var p = send();
            if (!p || typeof p.then !== 'function') {
                throw new TypeError('DogEar: no promise from the ApiClient');
            }
            return typeof p.catch === 'function' ? p : Promise.resolve(p);
        } catch (e) {
            setTimeout(function () { throw e; }, 0);
            return Promise.reject(e);
        }
    }

    var api = {
        url: function (path, query) {
            return client().getUrl('Audiobooks/' + path, query);
        },
        get: function (path, query) {
            return request(function () {
                return client().getJSON(api.url(path, query));
            });
        },
        post: function (path, query, body, json) {
            return request(function () {
                var req = { type: 'POST', url: api.url(path, query) };
                if (body !== undefined) {
                    req.data = JSON.stringify(body);
                    req.contentType = 'application/json';
                }
                if (json) {
                    req.dataType = 'json';
                }
                return client().ajax(req);
            });
        },
        del: function (path, query) {
            return request(function () {
                return client().ajax({ type: 'DELETE', url: api.url(path, query) });
            });
        },
        // A file, as it is, through fetch: ApiClient.ajax sends a File as text, its properties in place of its bytes
        // (jellyfin-apiclient 1.11.0, src/apiClient.js:103-110). An error status fails, as there.
        upload: function (path, file) {
            return request(function () {
                return fetch(api.url(path), { method: 'POST', body: file, headers: { Authorization: 'MediaBrowser Token="' + client().accessToken() + '"' } })
                    .then(function (r) { if (!r.ok) throw r; });
            });
        }
    };

    // ---- the player and the book: helpers that several playback sections use

    // Events jellyfin-web's Events fires on its playbackManager or DogEar's player (not on the player's element: onPlayer).
    // It calls each handler without a catch (utils/events.ts 12.4 line 41), a stop's before it goes on to the next item or
    // lets the player go (playbackmanager.js 12.4 lines 3581-3608), a change of device's from inside its own start of
    // playback, before it reports the start (setCurrentPlayerInternal, 953-981): an error stays out of it.
    function onEvents(target, types, fn) {
        var events = jellyfin('events') || window.Events;
        if (events) {
            types.forEach(function (type) {
                events.on(target, type, function (e, info) {
                    safely(type, function () { fn(e, info); });
                });
            });
        }
    }

    // The Pause a start takes along (playKeepingPause): one kept for the start on its way, or the book's own while no start is
    // on its way (it is then the old file's, and a start asked for since plays). Not one whose Play waits (waiting). held:
    // see keepPause.
    function pauseKept() {
        return !waiting() && (state.planned.pause || (state.playing && !planPending() && pausedNow() && { held: !!audioEl() }));
    }

    // Whether the listener's Pause stands on the file playing: the player's own word, as state.paused is only the last
    // look's: a Next in the same moment as a Pause or a Play comes before the next. Not a stream that ran out or failed,
    // which stands paused of itself (hub.brokeOff). On a device controlled from here: as it said last (syncRemotePause).
    function pausedNow() {
        return remoteOn() ? state.paused : !!hub.player && !!hub.player.paused() && !hub.brokeOff();
    }

    // ------------------------------------------------------------------ book data

    // A book's requests on their way: {p: the newest, n: how many, k: how many sent, done: the newest answered,
    // fresh: sent in this turn, got: {k, d}: the answer of the latest one sent that answered}. A forced call shares
    // the newest only while fresh (bookChanged's, for the player and the page): an older one may have left before the
    // change.
    var detailPending = {};

    // A book's details, kept for 15 s. Forced: asked for again, and the copy kept is dropped at once, so nothing reads it
    // while the new one loads; only the newest answer is kept. A request gives a later one's answer if it came first
    // (whatever emptied the cache meanwhile), else its own: it never waits for a later one, nor fails with it. A copy
    // older than 15 s is never read again: each call drops those of every book, or each book opened would stay in
    // memory until sign-out (TV and desktop pages stay open for days).
    function loadDetail(bookId, force) {
        Object.keys(detailCache).forEach(function (id) {
            if (elapsed(detailCache[id].t) >= 15000) {
                delete detailCache[id];
            }
        });
        var c = detailCache[bookId], out = detailPending[bookId];
        if (force) {
            delete detailCache[bookId];
        } else if (c) {
            return Promise.resolve(c.detail);
        }
        if (out && !out.done && (!force || out.fresh)) {
            return out.p;
        }
        // The maps of the user who asked: an answer that arrives after someone else signed in fails (forgetUser).
        var cache = detailCache, pending = detailPending;
        out = pending[bookId] = out || { n: 0, k: 0 };
        var k = ++out.k;
        out.n++;
        out.done = false;
        out.fresh = true;
        Promise.resolve().then(function () { out.fresh = false; });
        var newest = function () {
            if (!--out.n) {
                delete pending[bookId];
            }
            out.done = out.done || out.p === p;
            return out.p === p;
        };
        var later = function () {
            return out.got && out.got.k > k;
        };
        var asked = ++settingsTurn;
        var p = out.p = api.get('Books/' + bookId).then(function (d) {
            if (pending !== detailPending) {
                throw new Error('asked for by a user signed out since');
            }
            var last = newest();
            settingsArrived(d, asked);
            if (last) {
                cache[bookId] = { t: Date.now(), detail: d };
                detailArrived(bookId, d);
            }
            if (!later()) {
                out.got = { k: k, d: d };
            }
            return out.got.d;
        }, function (err) {
            newest();
            if (later()) {
                return out.got.d;
            }
            throw err;
        });
        return p;
    }

    // Only the server answering "not found" means an item isn't part of an audiobook. A request that failed (offline,
    // the server restarting) says nothing about the item, so it isn't remembered.
    function notFound(err) {
        return !!err && err.status === 404;
    }

    // The book an item belongs to (its card, with the listener's progress); false when the item is no book (remembered),
    // null when the server couldn't be asked. A request already on its way is shared: Jellyfin's detail page sets
    // itself up from two events.
    var resolvePending = {};

    function resolveBook(itemId) {
        if (resolveCache[itemId] === false) {
            return Promise.resolve(false);
        }
        if (resolvePending[itemId]) {
            return resolvePending[itemId];
        }
        var cache = resolveCache, pending = resolvePending;
        return (pending[itemId] = api.get('Resolve/' + itemId).then(function (s) {
            delete pending[itemId];
            cache[itemId] = s.Id;
            return s;
        }, function (err) {
            delete pending[itemId];
            if (notFound(err)) {
                cache[itemId] = false;
                return false;
            }
            return null;
        }));
    }

    // The book's id, as resolveBook.
    function resolveItem(itemId) {
        if (resolveCache[itemId] !== undefined) {
            return Promise.resolve(resolveCache[itemId]);
        }
        return resolveBook(itemId).then(function (s) { return s && s.Id; });
    }

    // The book a playing file belongs to couldn't be loaded: look asks again in a few seconds, while it still plays.
    function retryResolve(id) {
        state.resolveFailed = { id: id, at: Date.now() };
    }

    // The newest details of a book (loadDetail): a look whose request for this book failed takes them now (look), not
    // from the cache, which Jellyfin's UserDataChanged empties while requests are on their way (hookLiveUpdates).
    function detailArrived(bookId, d) {
        var failed = state.resolveFailed;
        if (failed && normId(resolveCache[failed.id]) === normId(bookId)) {
            failed.detail = d;
            tickSoon();
        }
    }

    // Speed and voice boost are kept per user and book on the server (with the book's detail), so a book plays the same
    // on every device. The same request keeps, per user, the default speed for new books, the sleep timer's choice and
    // bedtime.
    // What is known of each setting, the book's own (Speed, Boost) by book: {served: the server's last value, asked: when
    // that was asked for, pick: the last one made here}. A pick: {value, made, at: when the server took it (Infinity: not
    // yet), failed: it didn't, was: what the server can have without it}. Times are turns, a count of
    // these events, which a clock set back doesn't disturb. This user's (forgetUser).
    var settingsKnown = {}, settingsTurn = 0;
    var SETTINGS = ['Speed', 'DefaultSpeed', 'Boost', 'SleepTimer', 'BedtimeHour'];

    function settingKnown(d, name) {
        var key = name === 'Speed' || name === 'Boost' ? d.Book.Id + name : name;
        return (settingsKnown[key] = settingsKnown[key] || { served: null, asked: 0, pick: null });
    }

    // As the server keeps it: none is null, a boost off is none, and so is a bedtime of -1.
    function settingKept(value) {
        return value == null || value === false || value < 0 ? null : value;
    }

    // A setting as it is now: the last pick while the server's last answer can't hold it, else that answer's. d: the
    // book, for its own ones.
    function settingNow(d, name) {
        var k = settingKnown(d, name);
        return k.pick && k.pick.at > k.asked ? settingKept(k.pick.value) : k.served;
    }

    function settingsNow(d) {
        var out = {};
        SETTINGS.forEach(function (name) {
            out[name] = settingNow(d, name);
        });
        return out;
    }

    // Changed here: shown at once, and sent.
    // made: when they were picked, if not now (savePick).
    function saveSettings(d, changes, made) {
        d.Settings = Object.assign({}, d.Settings, changes);
        var picks = Object.keys(changes).map(function (name) { return settingPicked(d, name, changes[name], made); });
        picks.forEach(function (pick) { pick.at = Infinity; });
        api.post('Books/' + d.Book.Id + '/Settings', null, changes).then(function () {
            picks.forEach(function (pick) { pick.at = ++settingsTurn; });
        }, function () {
            picks.forEach(function (pick) { pick.failed = true; });
            diag('settings not saved', changes);
        });
    }

    function settingPicked(d, name, value, made) {
        var k = settingKnown(d, name), before = k.pick, was = [k.served];
        if (before && before.at >= k.asked) {
            was = was.concat(before.was, settingKept(before.value)); // on its way, or taken since that answer
        }
        return (k.pick = { value: value, made: Math.min(++settingsTurn, made || Infinity), at: settingsTurn, failed: false, was: was });
    }

    // A book's details have come, with the settings as the server has them. A pick whose save failed holds here until
    // another device changes that setting: the server has a value it can't have without that.
    function settingsArrived(d, asked) {
        SETTINGS.forEach(function (name) {
            var k = settingKnown(d, name), pick = k.pick;
            if (!d.Settings || asked < k.asked) {
                return; // a later answer came first
            }
            k.served = settingKept(d.Settings[name]);
            if (pick && !k.asked) {
                pick.was.push(k.served); // picked before anything was known of it (anyones)
            }
            k.asked = asked;
            if (pick && pick.failed && asked > pick.made && pick.was.indexOf(k.served) < 0) {
                k.pick = null;
            }
        });
        d.Settings = settingsNow(d);
    }

    // ------------------------------------------------------------------ following the player

    // The player's element while it plays a file (stopped, it holds nothing).
    function audioEl() {
        return playingId() ? playerElement() : null;
    }

    // The player's element, whatever it holds (audioEl: only while it plays something).
    function playerElement() {
        return hub.element();
    }

    // The item the player plays (normalized id), or null.
    function playingId() {
        var item = hub.item();
        return item && item.Id ? normId(item.Id) : null;
    }

    // Whether the book is the one the player follows (state.detail), and whether it plays.
    function detailIs(id) {
        return !!(state.detail && state.detail.Book.Id === id);
    }

    function playingBook(id) {
        return !!state.playing && detailIs(id);
    }

    // What the player asks of DogEar: how far to step back on resuming after a pause, whether a Play after one waits
    // (and a Pause asked meanwhile), a speed picked or a skip pressed in Jellyfin's own controls, a file played to its
    // end, how a start went, a seek asked for and landed, a Stop asked for, its diagnostics, and jellyfin-web's
    // pluginManager handed over. Once jellyfin-web has made the player (ready), its playback events are hooked, and the
    // settings asked for (a hidden page, which boot leaves alone).
    function hookPlayerEvents() {
        hub.rewindSeconds = function (awayMs) {
            // none in unheard end credits: it isn't a move back into the book (backFromEnd)
            var back = cfg && state.detail && fileIndexOf(playingId()) >= 0 && !creditsUnheard() ? rewindSeconds(awayMs) : 0;
            if (back > JUMP_S) {
                noJump();
            }
            return back;
        };
        hub.playAsked = playAsked;
        hub.pauseAsked = pauseAsked;
        hub.streamLost = streamLost;
        hub.rateChosen = onRateChosen;
        hub.skipAsked = skipAsked;
        hub.ended = onFileEnded;
        hub.started = onStarted;
        hub.seeked = onSeeked;
        hub.sought = onSought;
        hub.log = diag;
        hub.plugins = addStartWatch;
        hub.stopAsked = function () {
            creditsWaits.splice(0).forEach(function (over) { over(false); });
        };
        hub.ready = function (player) {
            // each on its own: one that fails keeps no other from being hooked
            safely('player hook', hookPlayer);
            safely('sign-in hook', hookSignIn);
            safely('connection test hook', hookConnectionTest);
            safely('queue watch', function () { watchQueue(player); });
            safely('pause watch', function () { watchPauseBetween(player); });
            tickSoon();
            startOrRetry();
        };
        if (hub.player) {
            hub.ready(hub.player);
        }
    }

    // Jellyfin's playbackManager, from the Android app or the player's hand-over.
    function playbackManager() {
        var nav = window.NavigationHelper;
        return (nav && nav.playbackManager) || jellyfin('playbackManager');
    }

    function localPlayer() {
        var pm = playbackManager();
        return pm && typeof pm.play === 'function' ? pm : null;
    }

    function currentPlayer(pm) {
        return typeof pm.getCurrentPlayer === 'function' ? pm.getCurrentPlayer() : pm._currentPlayer;
    }

    // Jellyfin's player is this device's, not another device's that this page controls.
    function playingHere() {
        var pm = localPlayer();
        return isHere(pm && currentPlayer(pm));
    }

    // A player of this device (none counts as here).
    function isHere(player) {
        return !(player && player.isLocalPlayer === false);
    }

    // Whether a command naming player, or none, is for DogEar's player here, outside a SyncPlay group.
    function forOurPlayer(pm, player) {
        return !pm.syncPlayEnabled && !!hub.player && (player || currentPlayer(pm)) === hub.player;
    }

    // Whether nothing was asked of playbackManager, nor a start of DogEar, since s ({ picks: hub.picks(), planned:
    // state.planned } then).
    function nothingAskedSince(s) {
        return s.picks === hub.picks() && s.planned === state.planned;
    }

    // Jellyfin's queue on this device, as a promise of {list, at: the index of the entry playing}, or of null without
    // one, or one that can't be read (another plugin's wrapper that throws, say: a start that reads it as it is sent
    // still plays). jellyfin-web keeps the queue of DogEar's player itself, and hands over a copy of it (getPlaylist),
    // settled at once.
    function queueOf(pm) {
        if (!pm || typeof pm.getPlaylist !== 'function' || typeof pm.getCurrentPlaylistIndex !== 'function') {
            return Promise.resolve(null);
        }
        try {
            var at = pm.getCurrentPlaylistIndex();
            return Promise.resolve(pm.getPlaylist()).then(function (list) {
                return list ? { list: list, at: at } : null;
            }, function () {
                return null;
            });
        } catch (e) {
            return Promise.resolve(null);
        }
    }

    function repeatOf(pm) {
        return pm && typeof pm.getRepeatMode === 'function' ? pm.getRepeatMode() : '';
    }

    var MEDIA_ERRORS = { 1: 'aborted', 2: 'network', 3: 'decode', 4: 'source not supported' };

    // The player's audio element. Its events are caught at the document (media events don't bubble, but capture sees
    // them), so handlers can be added before the player has made its element. Handlers run in the order added; one that
    // throws doesn't stop the others (its error is still reported, as a listener's would be).
    var playerHandlers = {};

    function onPlayer(names, fn) {
        names.split(' ').forEach(function (name) {
            if (!playerHandlers[name]) {
                playerHandlers[name] = [];
                document.addEventListener(name, function (e) {
                    if (isPlayerAudio(e.target)) {
                        playerHandlers[name].forEach(function (f) {
                            try {
                                f(e.target, name);
                            } catch (err) {
                                setTimeout(function () { throw err; }, 0);
                            }
                        });
                    }
                }, true);
            }
            playerHandlers[name].push(fn);
        });
    }

    function isPlayerAudio(node) {
        return !!node && node === playerElement();
    }

    function watchAudioElement() {
        onPlayer('play pause ended stalled emptied waiting', function (a, name) {
            diag('audio ' + name, { t: Math.round(a.currentTime || 0), item: playingId(), webAudio: hub.contextState() + (hub.boostOn() ? ', boost on' : '') });
        });
        onPlayer('seeked pause emptied', function (a, name) { responded(name); });
        onPlayer('error', function (a) {
            var err = a.error;
            diag('audio error', { code: err && err.code, kind: err && MEDIA_ERRORS[err.code], msg: err && err.message, item: playingId() });
            if (state.detail || playingId()) {
                sendDiagnostics('audio error: ' + ((err && MEDIA_ERRORS[err.code]) || 'unknown'));
            }
        });
    }

    function watchEnvironment() {
        document.addEventListener('visibilitychange', function () {
            diag('page ' + (document.hidden ? 'hidden' : 'visible'), { webAudio: hub.contextState() });
            refreshStaleShelf();
        });
        window.addEventListener('online', function () { diag('network online'); });
        window.addEventListener('offline', function () { diag('network offline'); });
        if (window.Events && client()) {
            ['websocketopen', 'websocketclose'].forEach(function (name) {
                window.Events.on(client(), name, function () { diag(name.replace('websocket', 'connection ')); });
            });
        }
    }

    // ---- looking at the player

    // Reads the live player state (see "when to look at the player" below), then sets when to look again. Each step runs
    // whatever the one before it threw (its error still reported): a write to the lock screen the Android app refuses
    // still lets remotes watching hear of the change, and the next moment that matters is still woken for.
    function tick() {
        safely('look', look);
        safely('lock screen', syncMediaControls);
        safely('remotes watching', reportToWatchers);
        scheduleWake();
    }

    // Reads the live player state; loads the book when a new file shows up.
    function look() {
        hookPlayer();
        hookMediaControls();
        if (remoteOn() || (remoteDogEar() && !state.itemId)) {
            return; // what plays is on the device controlled from here, which reports it (see "another device")
        }
        var a = audioEl();
        settleNext(a);
        if (!a) {
            // A stop is handled as Jellyfin stops (hookPlaybackEvents). Between two files the player holds nothing for a
            // moment (Jellyfin asks the server how to stream the next): a switch. Empty otherwise, it stopped unsaid.
            if (!switching()) {
                onStopped();
            }
            return;
        }
        pauseAsTapped();

        var id = playingId();
        if ((state.resolving === id && fileIndexOf(id) < 0) || !fileFound(id) || !state.detail) {
            lookUnknown(a);
            return;
        }
        if (fileIndexOf(id) >= 0 && (state.resolving === id || rateHere())) {
            state.resolving = null; // a start of DogEar's in this file has shown its book meanwhile
            soundKnown(state.detail);
        }

        state.playing = true;
        state.pickedBook = null; // a pick is a stopped book's
        // Until the player has switched to the file playBook planned, the old one is still loaded: the place is the one
        // planned once known (place), and the credits, the end and the sleep timer would act on the wrong place.
        if (planPending()) {
            holdPause(a);
            render();
            return;
        }
        // A book shown whose file isn't the one playing: a start that showed it never played (Jellyfin's play failed),
        // so the file is another book's. Not where the file was found to be this book's (details since without it), nor
        // the book of the device controlled from here.
        if (fileIndexOf(id) < 0 && !remoteDogEar() && normId(resolveCache[id]) !== normId(state.detail.Book.Id)) {
            resolveNewFile(id);
            lookUnknown(a);
            return;
        }
        if (sleep && sleep.loose === state.detail.Book.Id && fileIndexOf(id) >= 0) {
            sleep.loose = false; // set as this book was on its way: it's here
        }
        if (seekLandedInPlan) {
            seekLandedInPlan = false;
            sleepJumped(); // where the start has brought the player, a seek that landed on its way included (onSeeked)
        }
        setPaused(a.paused && !reconnecting()); // see "a stream that broke off"
        if (state.bedtimeOwed && !state.paused) {
            bedtimeSleep();
        }
        askOwed();
        restSeen(a.paused);
        checkSleep();
        checkCreditsAndUpNext();
        render();
    }

    // The book playing as another user signs in plays on, with its sleep timer, as anyone's: without what was the last
    // user's in its details (forgetUser), but at the speed and boost it plays with. owed: this user's own details of it are
    // asked for, every 5 s while it plays or the page shows. One they can't open stays as it is.
    function anyones(d) {
        return Object.assign({}, d, {
            Book: Object.assign({}, d.Book, { IsFavorite: false, Progress: null }),
            Bookmarks: [], NextBook: null, Settings: { Speed: savedSpeed(d), Boost: savedBoost(d) },
            owed: { at: 0, asking: false }
        });
    }

    function askOwed() {
        var owed = state.detail.owed;
        if (!owed || owed.asking || (state.paused && document.hidden) || notYet(owed.at + 5000)) {
            return;
        }
        owed.asking = true;
        reloadShown(state.detail.Book.Id).then(null, function (err) {
            owed.asking = notFound(err);
            owed.at = Date.now();
            tickSoon(); // to wake for the next
        });
    }

    // The file that plays, as look sees it: another one than before is found in its book, or its book is looked up
    // (false: nothing more is known of it at this look).
    function fileFound(id) {
        // A failed look-up is tried again 5 s on, or at once with a newer answer for its book (loadDetail), while the file
        // plays on: after a Stop that answer is an old one.
        var failed = state.resolveFailed, again = !!failed && failed.id === id && state.itemId === id;
        if (failed && (!again || !notYet(failed.at + 5000) || failed.detail)) {
            state.resolveFailed = null;
            if (again && !state.detail) {
                state.itemId = null; // resolved again just below
            }
        }
        if (id === state.itemId) {
            return true;
        }
        var was = state.itemId, moved = queueMoved, followed = playedOut === was;
        state.itemId = id;
        queueMoved = false;
        playedOut = null;
        state.resolving = null; // another file's look-up still on its way is over: its answer goes nowhere
        if (!rateHere()) {
            savePick(); // another file's
        }
        if (fileIndexOf(id) < 0 || fileIndexOf(was) < 0) {
            state.endHandledFor = null; // after a stop, or another book's file: whatever book this one is of may end again
        }
        if (fileIndexOf(id) < 0) {
            resolveNewFile(id, again && failed.detail);
            return false;
        }
        applySavedSound();
        if (moved) {
            retargetSleep(); // as DogEar's own Next, Previous or pick does (goChapter)
        } else if (!followed && fileIndexOf(was) >= 0) {
            sleepJumped(); // played from Jellyfin's own page of the book
        }
        return true;
    }

    // Whether the book is at rest, paused, at its skipped end credits, as look sees it, and since when (onStopped).
    function restSeen(paused) {
        var rest = state.creditsRest, book = state.detail.Book.Id;
        state.creditsRest = !paused || !atSkippedCredits(skippedCreditsStart(state.detail)) ? null
            : rest && rest.book === book ? rest : { book: book, at: Date.now() };
    }

    // A book whose end was handled may end again (creditsEnd, bookEnded). So may one whose file comes to the player from a
    // stop or after something else (fileFound): not at a change between its own files, which the end at skipped credits
    // goes through.
    function endAgain(d) {
        if (endHandled(d)) {
            state.endHandledFor = null;
        }
    }

    function endHandled(d) {
        return !!d && state.endHandledFor === d.Book.Id;
    }

    // Whether the book has ended at its skipped end credits, which play on unheard until the next book starts (bookEnded).
    function creditsUnheard() {
        return !!(state.goingOn && state.goingOn.silent && state.playing);
    }

    // Whether nothing was asked for since a book's end (goingOn), in DogEar or in Jellyfin, a Stop included: the next book
    // would undo it.
    function nextStands(g) {
        return state.goingOn === g && !g.off && nothingAskedSince(g);
    }

    // Whether the next book still comes: not asked for yet (nextStands), or its start neither replaced nor overtaken.
    function nextComing(g) {
        return g.off ? false : g.plan ? state.planned === g.plan && !overtakenBy(g.plan) : nextStands(g);
    }

    // The next book isn't wanted after all: something was done in the book that ended here, or it was stopped again.
    function nextOff() {
        if (state.goingOn && stoppedHere()) {
            state.goingOn = null;
            clearSleep(); // kept for that book (onStopped)
        }
    }

    // The next book asked for at a book's end (bookEnded: state.goingOn), as look sees how that went: nothing until its start
    // is over (waiting for the server, on its way, or to be sent again: watchStart). Then the sound is back, and when that
    // book doesn't play (refused, failed, or something else asked for since) after one that had stopped, the sleep timer
    // kept for it (onStopped) goes, as at any other end. A book still playing plays on, its end credits too, as if picked
    // (creditsAllowed), and ends again at its end: the next book is asked for again there.
    function settleNext(a) {
        var g = state.goingOn, p = g && g.plan;
        if (!g || (!p && nextStands(g))) {
            return;
        }
        var stands = nextComing(g), came = stands && !!a && playingId() === p.file;
        if (stands && !came && (planPending() || (p.watch && !p.watch.told))) {
            return;
        }
        state.goingOn = null;
        endFade();
        if (came) {
            return;
        }
        if (g.stopped) {
            clearSleep();
            render();
        } else if (a && detailIs(g.book.Book.Id) && fileIndexOf(playingId()) >= 0) {
            var credits = skippedCreditsStart(state.detail);
            if (atSkippedCredits(credits)) {
                state.creditsAllowed = { book: g.book.Book.Id, index: indexAt(chapters(), credits) };
            }
        }
        endAgain(g.book);
    }

    // Paused or playing (look, keepPause): the sleep timer stands still while paused, and bedtime's starts on play.
    function setPaused(paused) {
        var was = state.paused;
        state.paused = paused;
        if (!was && paused) {
            pauseSleep();
            if (state.goingOn) {
                state.goingOn.paused = true; // in the wait for the next book: that one's too (bookEnded)
            }
            state.planned.creditsPaused = !!state.planned.creditsWait; // ... and in the wait before it (creditsEnd)
        } else if (was && !paused) {
            resumeSleep();
            bedtimeSleep();
        }
    }

    // ---- a file whose book isn't known

    // A look at a file whose book isn't known: being looked up (resolveNewFile), to be asked for again (retryResolve), or of
    // none. A sleep timer in minutes runs on, but for a start of DogEar's on its way, whose book it then pauses (as a Pause
    // pressed meanwhile does: holdPause).
    function lookUnknown(a) {
        if (planPending()) {
            holdPause(a);
            render();
            return;
        }
        if (state.detail) {
            letBookGo(); // kept for a start (resolveNewFile) that never came
        }
        if (state.bookless === state.itemId && sleep && !sleep.loose) {
            clearSleep(); // the last book's
        }
        setPaused(a.paused && !reconnecting());
        if (sleep && sleep.mode === 'time') {
            checkSleep();
        }
    }

    // The book here goes, as another file plays: its page, open, shows it playing no more, and its player closes.
    function letBookGo() {
        state.playing = false;
        render();
        state.detail = null;
        render();
    }

    // A different book (or a file of no book DogEar knows) started (look). The last book is let go of at once, so that
    // nothing pressed meanwhile acts on it: Now Playing is Jellyfin's own page until this one's book is known. Not a book
    // that a start of DogEar's on its way has shown: that one plays. The last book's speed and voice boost stay until this
    // one's are known (applySavedSound), plain if it turns out to be none (noBook).
    // known: the book's details, a newer answer after this file's look-up failed (a forced request would ask again).
    // Its answer acts only while its look-up is the last one, with no other file followed since (look; a Stop since is
    // no other file): a slow one (a weak network) for a file that another has replaced changes nothing. Its book is
    // shown only while the file is still the one followed too (followed; not after a Stop).
    function resolveNewFile(id, known) {
        state.pickedBook = state.bookless = null;
        state.resolving = id;
        hideUpNext();
        if (!startShown()) {
            letBookGo();
        }
        var pending = detailPending, cache = resolveCache; // the user's (forgetUser), as loadDetail's; a scan's (forgetUnknown)
        function mine() {
            return state.resolving === id && pending === detailPending;
        }
        function followed() {
            return mine() && state.itemId === id;
        }
        resolveItem(id).then(function (bookId) {
            if (!mine()) {
                return; // nor its book's details asked for
            }
            if (!bookId) {
                var unknown = bookId === null || cache !== resolveCache; // no answer, or one from before a scan's end
                noBook(unknown);
                if (unknown) {
                    retryResolve(id);
                }
                return;
            }
            if (!followed()) {
                return;
            }
            return (known ? Promise.resolve(known) : loadDetail(bookId, true)).then(function (d) {
                if (!followed()) {
                    return;
                }
                if (!startShown()) {
                    showDetail(d);
                    state.fileIndex = Math.max(0, fileIndexOf(id));
                    state.pos = 0; // not the last book's place, should the player let go of the file unread
                    state.playing = true;
                }
                soundKnown(detailIs(d.Book.Id) ? state.detail : d); // as such a start may have shown it
            });
        }).catch(function (err) {
            if (!mine()) {
                return;
            }
            if (notFound(err)) {
                noBook(false);
            } else {
                retryResolve(id);
            }
        }).then(function () {
            if (mine()) {
                state.resolving = null;
                tick(); // show the real position straight away
            }
        });
    }

    // Whether a start of DogEar's on its way has shown its book already (planAnswered, or a move in the book: startMove).
    function startShown() {
        return planPlaced() && !!state.detail;
    }

    // The file playing is no book's (unknown: or its look-up failed): the last book's sound goes, and, once that is sure and
    // no start of DogEar's is on its way, its sleep timer (lookUnknown). Not when such a start has shown its book: should
    // it fail, the file is looked up again (look).
    function noBook(unknown) {
        if (state.detail) {
            return;
        }
        plainSound();
        if (!unknown) {
            state.bookless = state.itemId;
        }
    }

    // The speed picked for the file playing before its book was known (pickRate).
    function rateHere() {
        var pick = state.ratePick;
        return pick && pick.id === state.itemId ? pick.rate : 0;
    }

    // The book of the file playing is known (d): a speed picked before that is the book's, as one picked now is.
    function soundKnown(d) {
        if (rateHere()) {
            keepSpeed(d, rateHere());
            state.ratePick = null;
        }
        applySavedSound();
    }

    // That file is left, or stopped, before its book was known: the speed picked is saved for it all the same, but for what
    // was picked since (another speed for the book, or for any: the default). For the user who picked it (forgetUser). With
    // no signal it is lost, as any setting picked then is when the page goes (dogear-bug-speed-no-signal-lost).
    function savePick() {
        var pick = state.ratePick, users = detailPending;
        state.ratePick = null;
        if (pick) {
            resolveItem(pick.id).then(function (bookId) {
                return bookId && users === detailPending ? loadDetail(bookId) : null;
            }).then(function (d) {
                var changes = {};
                ['Speed', 'DefaultSpeed'].forEach(function (name) {
                    var last = d && settingKnown(d, name).pick;
                    if (!last || last.made < pick.made) {
                        changes[name] = pick.rate;
                    }
                });
                if (d && users === detailPending && Object.keys(changes).length) {
                    saveSettings(detailIs(d.Book.Id) ? state.detail : d, changes, pick.made);
                    applySavedSound(); // played again since
                }
            }).catch(function () { /* its book can't be told: nothing to save it for */ });
        }
    }

    // ---- a change on its way: a start playBook planned, or Jellyfin changing items

    // Whether a start playBook asked for is still on its way: while the server works out where it starts (20 s at
    // most), then until its first file plays, as long as player.js says the change is under way (changing). A start in
    // the file playing (a bookmark, a place in it) is on its way for as long as the change is: the old stream plays on
    // meanwhile, until Jellyfin has the server's answer for the new one. Anything else asked for since has ended it
    // (overtakenBy).
    function planPending() {
        var p = state.planned;
        if (!p.over && !overtakenBy(p)
            && (p.file ? (p.same || playingId() !== p.file) && changing() : notYet(p.at + PLAN_MS))) {
            return true;
        }
        p.over = true; // once over it stays so (a later change of item isn't this start's)
        return false;
    }
    var PLAN_MS = 20000;

    // Whether that start is another book's than the one shown, whose details haven't come yet: the book shown is on its
    // way out, and a new start of it would replace that start. Not the next book of the series started at the book's
    // end (bookEnded, auto): the listener didn't ask for it, and a move back into the book that ended replaces it.
    function otherStart() {
        return planPending() && !state.planned.auto && !!state.detail && state.planned.book !== normId(state.detail.Book.Id);
    }

    // Whether that start is on its way with its place known: from the place it was asked for, in the book loaded, or
    // from the server's answer (playBook). Where the book is then is that place, not the old stream's (place).
    function planPlaced() {
        return planPending() && !!state.planned.placed;
    }

    // Whether what plays is what that start brought: a stream of its file, asked for since. Not after a start that failed,
    // nor a play of Jellyfin's own since.
    function planPlays() {
        var p = state.planned;
        return playingId() === p.file && hub.starts() > p.starts && !overtakenBy(p);
    }

    // A start on its way that the listener's Stop or the book's end overtook (bookId: only a start of that book): over
    // at once. Its plan, should the server answer afterwards, isn't played (playBook): one not answered yet (no file
    // known) is dropped after planPending's 20 s too (the book's end waits that long for it: creditsEnd). A play of it
    // already on its way to the player doesn't play either: the player refuses one a Stop overtook, and stopDropped
    // stops one no Stop reached. Timed by both clocks: performance.now, which a clock set back doesn't move, and Date.now, which moves on
    // while a phone sleeps (performance.now stands still then). dropped is well above 0 by any Stop, as playBook's
    // overtaken reads it as a flag.
    function dropPlan(bookId) {
        var p = state.planned;
        if ((planPending() || (p.at && !p.file)) && (!bookId || p.book === normId(bookId))) {
            p.over = true;
            p.dropped = performance.now();
            p.droppedAt = Date.now();
            p.watch = null; // nor sent again (startTimedOut): over what follows the book, with no Stop at its end
        }
    }

    // jellyfin-web plays what it was asked even after a Stop (a play on its way waits for the server's word on how to
    // stream the file, and nothing cancels it). The player refuses such a play (see "a stop between two items" in
    // player.js), once it watches playbackManager (from DogEar's first start in the page: startLocally); a start DogEar
    // dropped that lands all the same, within the 20 s such a play can take, is stopped: one the book's end dropped
    // without a Stop (bookEnded). Not once playbackManager was asked for another play of that file since DogEar sent
    // the start (playedSince): it may be the listener's own play of it, from Jellyfin's pages, which plays.
    function stopDropped() {
        var p = state.planned;
        if (p.dropped && performance.now() - p.dropped < 20000 && Date.now() - p.droppedAt < 20000 && p.file && playingId() === p.file
            && !playedSince(p)) {
            p.dropped = 0;
            diag('start after it was dropped: stopped');
            askStop();
        }
    }

    // What was asked of playbackManager since the start's own play was about to be (planned.sent): how many naming the
    // start's file (ofFile), how many the listener surely asked for since (since; stops: the Stops of them), and whether the first naming the file is
    // among those (own: 1 or 0). The first naming it is the start's own play: as it is asked, or later in a SyncPlay group
    // (its request runs jellyfin-web's play once the group's queue comes back: syncPlay/ui/players/NoActivePlayer.js lines
    // 46 and 64, core/QueueCore.js line 233, at 12.4).
    function picksOver(p) {
        var picks = hub.picksSince(p.sent || 0); // none counted before the page's first start
        var ofFile = function (pick) {
            return !!pick.ids && pick.ids.some(function (id) { return normId(id) === p.file; });
        };
        // Those the listener surely asked for since: not a play or move that came in a SyncPlay group (see picked in
        // player.js: it may be an earlier start's), a Stop always.
        var since = picks.filter(function (pick) { return !pick.ids || !pick.group; });
        return { ofFile: picks.filter(ofFile).length, since: since.length, own: since.some(ofFile) ? 1 : 0,
            stops: since.filter(function (pick) { return !pick.ids; }).length };
    }

    // Whether another play naming the start's file was asked since its own. A play of something else doesn't count: the
    // dropped start may still land after it.
    function playedSince(p) {
        return picksOver(p).ofFile > 1;
    }

    // Whether the listener asked for anything since the start (a Stop, a play, a pick in Jellyfin's queue, or, once the
    // server has answered, a Next or Previous that goes somewhere: hookPlayer), Jellyfin's own controls and pages
    // included: the start is over then, neither played nor sent again. Limit: in a SyncPlay group only a Stop ends it.
    function overtakenBy(p) {
        var picks = picksOver(p);
        return picks.since > picks.own;
    }

    // The start's own play is about to be asked (or the server asked where it starts): what is asked from now on counts.
    function countPicks(p) {
        hub.watch(); // from the page's first start on
        p.sent = hub.picks();
        p.starts = hub.starts();
    }

    // Whether jellyfin-web is changing items, as player.js tells (hub.changing: from playbackManager.play until it
    // settles, and from a stop that names a next item until playbackstart, playbackcancelled, playbackerror or a Stop
    // that ends it; looked at again when it gives up at the latest).
    function changing() {
        return notYet(hub.changing());
    }

    // A change of file or book on its way: DogEar's (playBook), or Jellyfin's while the book plays here (the next file,
    // an item replacing it). The player holds the old file, or nothing, until the new one plays.
    function switching() {
        return planPending() || (!!(state.playing || state.itemId) && changing());
    }

    // ------------------------------------------------------------------ when to look at the player

    // The player is looked at when something happens to the element (a file loaded or emptied, play, pause, a seek, a
    // speed change, the end) or to Jellyfin's playback (a start, a stop, a start that failed), and at the next moment
    // that matters: each check that waits names its moment (notYet), and nextMoment adds the timer's and the book's
    // (the next chapter, the sleep timer's end, the book's end, the up-next countdown). While credits are skipped the
    // book ends where its end credits start (that moment); otherwise its end is Jellyfin's stop at the end of its last
    // file. While the player is open on a shown page its time is shown each second of the stream (timeupdate), and its
    // sleep timer's each second of the clock; a hidden page catches up as it shows (onVisibility). Whatever else
    // changes what a look reads calls tickSoon, which looks again at once (the arrival of a book's details calls tick
    // itself); nothing else looks at the player.
    var MEDIA_EVENTS = ['loadstart', 'loadedmetadata', 'emptied', 'play', 'playing', 'pause', 'ended', 'seeked', 'ratechange', 'timeupdate'];
    var tickQueued = false, wakeTimer = null, wakeAt = 0, shownSecond = -1, wakeTimes = [];

    // Whether a moment hasn't come yet. One that hasn't is a moment to look again (the soonest is woken for).
    function notYet(t) {
        if (Date.now() < t) {
            wakeTimes.push(t);
            return true;
        }
        return false;
    }

    function tickSoon() {
        if (!tickQueued) {
            tickQueued = true;
            setTimeout(function () {
                tickQueued = false;
                if (cfg) {
                    tick();
                }
            }, 0);
        }
    }

    onPlayer(MEDIA_EVENTS.join(' '), function (a, name) {
        if (name === 'timeupdate') {
            // Only for a new second on the open player of a shown page, or when a moment that matters is due and its
            // timer hasn't fired (browsers hold timers back in pages in the background, not the element's events).
            var second = Math.floor(a.currentTime || 0);
            if (!((!document.hidden && playerScreen() && second !== shownSecond) || (wakeAt && Date.now() >= wakeAt))) {
                return;
            }
            shownSecond = second;
        }
        tickSoon();
    });

    // Jellyfin's own word on playback, sent as the player stops: whether something plays next (playbackmanager.js 12.4,
    // onPlaybackStopped and onPlaybackChanging). Something DogEar's player plays (the book's next file, or an item that
    // replaces the playing one) is a switch: look waits for it while player.js says the change is under way, and looks
    // again as it starts or fails (a Stop before the book's next file plays comes as a stop: player.js has jellyfin-web
    // stop, and keeps the file from playing, see "a stop between two items" there). Nothing to play next here (Stop,
    // the end of the queue, an error, or something DogEar's player doesn't play) is the book's stop, handled at once,
    // with what the player said of the file's end just before it stopped (onFileEnded). Either way, when what plays
    // next isn't one of the book's files (queuedAfter), the book's end only marks it finished: that item follows it,
    // not the next book of the series (a book that ends at its skipped end credits, before this stop, has the queue go
    // on to that item itself: creditsEnd). (When another player takes the next item, jellyfin-web sends this stop again
    // as it goes on, naming its queue entry, which has no Id: read as nothing next here, a stop already handled.)
    function hookPlaybackEvents(pm) {
        onEvents(pm, ['playbackstart', 'playbackcancelled', 'playbackerror'], tickSoon);
        onEvents(pm, ['playbackcancelled', 'playbackerror'], function () {
            coming = null;
        });
        onEvents(pm, ['playbackstart'], function (e, player) {
            upNextQueue = null; // a play can replace Jellyfin's queue without a word to the player (see upNextFree)
            stopDropped();
            passKeptMove(pm, player);
        });
        // Jellyfin's choice of device (its cast menu, autocast.js 12.4 at sign-in, the device controlled from here
        // gone): the device controlled from here follows at once, hidden page or not.
        onEvents(pm, ['playerchange'], function () {
            if (cfg) {
                watchRemote(true);
            }
        });
        onEvents(pm, ['playbackstop'], function (e, info) {
            var player = hub.player;
            if (player && info && info.player && info.player !== player) {
                return; // another player's (a video, music, a cast)
            }
            try {
                var queued = queuedAfter(info && info.nextItem);
                if (!nextHere(info)) {
                    fileEnded = false;
                    coming = null;
                    onStopped(queued);
                } else {
                    state.creditsRest = null; // Jellyfin goes on to another item here: the book no longer rests at its credits
                    if (queued && bookOver()) {
                        bookEnded(true); // it plays here (another book's file): the book that ended is only marked finished
                    }
                }
            } finally {
                state.endedBook = null; // the end the player told of belongs to this stop
                tickSoon();
            }
        });
    }

    // What Jellyfin plays next on DogEar's player, as its stop names it: null when nothing, or another player's item.
    function nextHere(info) {
        var next = info && info.nextItem, player = hub.player;
        return next && next.Id && (!player || player.canPlayItem(next)) ? next : null;
    }

    function scheduleWake() {
        clearTimeout(wakeTimer);
        var ms = nextMoment();
        wakeAt = ms < 0 ? 0 : Date.now() + ms;
        wakeTimer = ms < 0 ? null : setTimeout(function () {
            wakeTimer = null;
            wakeAt = 0;
            if (cfg) {
                tick();
            }
        }, ms);
    }

    // How long until the next moment that matters, in ms (-1: none): those the checks named (notYet), the sleep timer
    // (its fade, its end, its last minute, its label's seconds on the open player of a shown page), and while playing
    // the next chapter, the book's end and the up-next countdown (positions, at the element's speed; its label's
    // seconds on a shown page). A moment a check named can have come by now (its timer fired a little early, as a busy
    // machine's do, and the clock passed it while the player was looked at): it is due, and still woken for.
    function nextMoment() {
        var now = Date.now();
        var at = wakeTimes.map(function (t) {
            return Math.max(t, now + 1);
        });
        wakeTimes = [];
        if (sleep && sleep.mode === 'time' && sleep.pausedAt) {
            at.push(sleep.pausedAt + SLEEP_BREAK_MS);
        } else if (sleep && sleep.mode === 'time') {
            var left = sleep.endAt - now;
            // The fade steps five times a second (the player's own volume, unreported and unsaved).
            at.push(left > 10000 ? sleep.endAt - 10000 : now + 200, sleep.endAt, sleep.endAt - 60000);
            if (!document.hidden && playerScreen()) {
                at.push(now + (left > 0 ? left % 1000 || 1000 : 1000)); // the label's next second
            }
        }
        var d = state.detail;
        // A stream that broke off stands still, and so does the one that comes for it until it starts (lost, which a
        // start ends).
        if (d && state.playing && !state.paused && !hub.brokeOff() && !lost) {
            var pos = bookPos(), r = rate(), marks = [];
            var list = chapters();
            for (var i = 0; i < list.length; i++) {
                if (list[i].BookStartTicks > pos) {
                    marks.push(list[i].BookStartTicks); // the next chapter (they are in book order)
                    break;
                }
            }
            if (sleep && sleep.chapter) {
                marks.push(chapterEnd(sleep.chapter) - TICKS / 2);
            }
            var m = endMoments(d);
            marks.push(m.finish);
            if (autoNext(d)) {
                marks.push(m.upNext, m.reset);
                if (!document.hidden && upNextShown()) {
                    at.push(now + 1000); // its countdown's next second
                }
            }
            marks.forEach(function (m) {
                if (m > pos) {
                    at.push(now + (m - pos) / r / (TICKS / 1000) + 20);
                }
            });
        }
        var soonest = Infinity;
        at.forEach(function (t) {
            if (t > now && t < soonest) {
                soonest = t;
            }
        });
        return soonest === Infinity ? -1 : Math.max(20, Math.ceil(soonest - now));
    }

    // ------------------------------------------------------------------ where the player is in the book

    function chapters() {
        return (state.detail && state.detail.Chapters) || [];
    }

    function fileStart(fileIndex) {
        var f = state.detail && state.detail.Files[fileIndex];
        return f ? f.BookStartTicks : 0;
    }

    // Where the player DogEar follows is in the book at this moment: a file of the loaded book and the ticks into it.
    // The book's file playing here: where the player is in it (hub.position: right at any moment for every kind of
    // stream, and where a seek goes from the moment it is asked). The book playing on the device controlled from here:
    // its last report, moved on at its speed since. Otherwise the place last known (state.fileIndex and state.pos): the
    // start playBook planned, while it is on its way with its place known (planPlaced: the old stream plays on
    // meanwhile); the end of a file played to its end, until the next one plays (onFileEnded); else where the player was
    // when last read, kept at each reading for when it lets go of the file.
    function place() {
        var at = null;
        if (remoteOn()) {
            at = placeAt(movedOn(remote.last, remote.got));
        } else {
            var i = fileIndexOf(playingId());
            if (i >= 0 && !planPlaced()) {
                at = { file: i, pos: filePos(i) };
            }
        }
        if (at) {
            state.fileIndex = at.file;
            state.pos = at.pos;
        }
        return { file: state.fileIndex, pos: state.pos };
    }

    // The file and position a book position is at (kept short of the book's end, inBook).
    function placeAt(bookTicks) {
        var t = inBook(bookTicks), i = indexAt(state.detail.Files, t);
        return { file: i, pos: t - fileStart(i) };
    }

    // ... and back: a place in a file ({file, pos}) as one in the book.
    function bookAt(p) {
        return fileStart(p.file) + p.pos;
    }

    // A place in the playing book, kept short of its end (a seek to the very end would end it), where that is known: a file
    // Jellyfin hasn't measured counts for nothing in the book's length.
    function inBook(bookTicks) {
        var d = state.detail;
        return Math.max(0, d.Files.every(measured) ? Math.min(bookTicks, d.Book.DurationTicks - TICKS) : bookTicks);
    }

    function measured(f) {
        return f.RuntimeTicks > 0;
    }

    // The last of a book's chapters or files (in book order) that starts by a book position.
    function indexAt(list, bookTicks) {
        var idx = 0;
        for (var i = 0; i < list.length; i++) {
            if (list[i].BookStartTicks <= bookTicks) {
                idx = i;
            }
        }
        return idx;
    }

    // Where the player is in the book's file playing (its index), within the file's length.
    function filePos(i) {
        var len = state.detail.Files[i].RuntimeTicks, pos = Math.max(0, hub.position() || 0);
        return len > 0 ? Math.min(pos, len) : pos;
    }

    function bookPos() {
        var at = place();
        return bookAt(at);
    }

    function currentChapter() {
        return chapterAt(place());
    }

    // The chapter a place in a file ({file, pos}) is in: the loaded book's, or of the list given.
    function chapterAt(at, list) {
        list = list || chapters();
        var found = null;
        for (var i = 0; i < list.length; i++) {
            var c = list[i];
            if (c.FileIndex < at.file || (c.FileIndex === at.file && c.StartTicks <= at.pos + 5000)) {
                found = c;
            } else {
                break;
            }
        }
        return found || list[0] || null;
    }

    function chapterEnd(c) {
        return c.BookStartTicks + c.DurationTicks;
    }

    // The details of the book shown from now on. With its chapters edited since, "End of chapter" goes on with the chapter
    // that ends nearest the old one's end, of the one playing and those after it, unless it is due already (checkSleep). That
    // end is a place in its file: a file before it gone, or measured anew, moves it in the book.
    function showDetail(d) {
        var old = sleep && sleep.book === d.Book.Id && !chapterOver(sleep.chapter, TICKS / 2) && sleep.chapter;
        var file = old && detailIs(sleep.book) && state.detail.Files[old.FileIndex];
        state.detail = d;
        var list = chapters(), now = file ? fileIndexOf(normId(file.ItemId)) : -1;
        if (!old || !list.length || (list[old.Index] && now === old.FileIndex && chapterEnd(list[old.Index]) === chapterEnd(old))) {
            return;
        }
        var end = chapterEnd(old) + (now >= 0 ? d.Files[now].BookStartTicks - file.BookStartTicks : 0);
        var off = function (c) {
            return Math.abs(chapterEnd(c) - end);
        };
        sleep.chapter = list.slice(currentChapter().Index).reduce(function (best, c) {
            return off(c) < off(best) ? c : best;
        });
    }

    // The chapter playing and how far into it.
    function chapterInto() {
        var c = currentChapter();
        return c ? { c: c, into: Math.max(0, Math.min(c.DurationTicks, bookPos() - c.BookStartTicks)) } : null;
    }

    // The player played a file to its end (hub.ended, just before it stops: Jellyfin then goes on to the next file or
    // stops, see hookPlaybackEvents). A file played to its end counts as heard to its end (the chapter ticks, the
    // player's time), and the book's last file ends the book (bookOver), even short of the length Jellyfin measured: a
    // VBR file's real length can fall a minute or more short of it. The player tells a stream cut short (a transcode
    // stopped, the server restarting) from the end of the file, as the server does (PlaybackMonitor.LastFileEndTicks):
    // that one ends nothing.
    // fileEnded: jellyfin-web goes on to its queue's next entry with a nextTrack of its own (hookPlayer), until then.
    var fileEnded = false;
    // Jellyfin's own Next, Previous or pick in its queue (a headset's, the lock screen's) was passed on to jellyfin-web
    // (hookPlayer): the file that comes (look) wasn't reached by listening.
    var queueMoved = false;
    // The file last played to its end, until another comes (look) or it plays again: that one was reached by listening.
    var playedOut = null;

    function onFileEnded(info) {
        fileEnded = true;
        if (!planPending()) {
            noJump();
        } else if (heardAt) {
            heardAt.ended = true; // what comes is the start's, a jump, or if that fails the next file (noteHeard)
        }
        playedOut = normId(info.itemId);
        queueMoved = false; // it went nowhere: what comes now follows this file's end
        var d = state.detail, i = fileIndexOf(playedOut), f = d && d.Files[i];
        state.endedBook = null;
        if (!f || !info.full) {
            return;
        }
        if (measured(f) && !planPlaced()) {
            state.fileIndex = i;
            state.pos = f.RuntimeTicks; // the place kept until the next file plays (a start planned meanwhile wins)
        }
        if (i === d.Files.length - 1) {
            state.endedBook = d.Book.Id;
        }
    }
    onPlayer('playing', function () {
        state.endedBook = null; // playing again: the stop after that end has gone by, even one never heard
        fileEnded = false;
        if (playedOut === playingId()) {
            playedOut = null;
        }
    });

    // A seek landed (hub.seeked): the element's own in direct play, a transcode's new stream from there. From the moment
    // it was asked the player was already where it went (hub.position), and so the checks were; the landing is what
    // "End of chapter" waits for (checkSleep): a jump that got past its end moves it (sleepJumped). Called from inside the
    // player (a transcode's new stream being set up): the rest is for the look it brings straight after, at the place
    // landed. That look ends the book at skipped end credits even when no look came while the seek was on its way: the
    // Next of a device controlling this one is a seek to their start (nextChapter). A seek that lands while a start
    // playBook planned is on its way (one in the file playing: the plan's new stream can be sought before it starts) is
    // a jump too, tested once that start has played (look), where the player is then. Not one start's: a newer start
    // that never plays (refused, failed) leaves the first one's stream to play, where the jump still counts.
    var seekLandedInPlan = false;

    function onSeeked(seek) {
        state.creditsRest = null; // a move landed: look says where the book rests now
        if (!remoteOn() && fileIndexOf(playingId()) >= 0) {
            if (planPending()) {
                seekLandedInPlan = true;
            } else {
                sleepJumped();
            }
            backFromEnd(seek);
        }
        tickSoon();
    }

    // A move back into the book (seek: from where, to where) while its skipped end credits play unheard (bookEnded): it
    // plays on from there, heard, and the next book doesn't start over it. Not a seek asked for before the book ended (then
    // a Next into its credits). Once the next book's play was sent, which jellyfin-web can't take back, the move is a start
    // of its own (startMove).
    function backFromEnd(seek) {
        var d = state.detail, g = state.goingOn;
        if (!creditsUnheard() || g.book.Book.Id !== d.Book.Id) {
            return;
        }
        if (g.seeking) {
            g.seeking = false;
        } else if (seek.to < seek.from && bookPos() < endMoments(d).finish) {
            state.goingOn = null;
            endFade();
            endAgain(d);
            if (g.plan && g.plan.file) {
                startMove(placeStart(d, place()));
            } else {
                dropPlan();
            }
        }
    }

    // The loaded book's files by item id (normalized), built once per book: the player looks a file up on every event.
    var fileIds = { files: null, index: null };

    // Which of the loaded book's files the item is: -1 when none (or no book is loaded).
    function fileIndexOf(id) {
        if (!state.detail) {
            return -1;
        }
        var files = state.detail.Files;
        if (fileIds.files !== files) {
            var index = Object.create(null);
            files.forEach(function (f, i) {
                var key = normId(f.ItemId);
                if (!(key in index)) {
                    index[key] = i;
                }
            });
            fileIds = { files: files, index: index };
        }
        var i = fileIds.index[id];
        return i === undefined ? -1 : i;
    }

    // ------------------------------------------------------------------ the book's end: credits, up next, Jellyfin's queue

    // Within this of a file's end it counts as finished (the server's ResumeCalculator.EndToleranceTicks).
    var END_TOLERANCE_TICKS = 3 * TICKS;

    // Whether the book is at its end as its file stops on this device: the file look last saw (state.itemId) is one of
    // its files (not so for a book shown from another device, or for the last book while a new one's file is looked up),
    // and the player played its last file to the end just before (endedBook), or it stopped within the end tolerance.
    function bookOver() {
        var d = state.detail;
        return fileIndexOf(state.itemId) >= 0 && !remoteOn() && (state.endedBook === d.Book.Id || bookPos() >= d.Book.DurationTicks - END_TOLERANCE_TICKS);
    }

    // The book stopped, with nothing to play next here: as Jellyfin stopped (hookPlaybackEvents), or found by look (an
    // empty player, no change under way). queued: another player plays what Jellyfin queued after it (queuedAfter).
    function onStopped(queued) {
        if (remoteOn() || (!state.playing && !state.itemId)) {
            return; // no book played on this device (the one shown can be another device's), or its stop was handled
        }
        // A paused book waiting at its skipped end credits (to end at Play or at Next: nextChapter) is over at a Stop
        // too: nothing of it is left to hear (chosen 19 Dec; it was left unfinished at about 100%). Only once
        // look has seen it at rest there, paused, on its own file, and a Stop was asked for since (not Jellyfin
        // taking the player for something else, a stream lost, or a start that never came: nobody pressed Stop),
        // with the place still there (a move back within the file since: seekInFile, onSeeked), and no play or move
        // asked of playbackManager under way since it came to rest (hub.moving: Jellyfin's own play of one of its files
        // or pick in its queue, still on its way to its stop; past it, the stop names the next item and ends the rest
        // too: hookPlaybackEvents). One that failed or went elsewhere is over: the book never left. One asked before the
        // rest is what brought the book there (Jellyfin's own Next, taken as a chapter move: nextChapter).
        var d = state.detail, rest = state.creditsRest;
        var waited = !!d && !!rest && rest.book === d.Book.Id && hub.lastStop() > rest.at && fileIndexOf(state.itemId) >= 0
            && atSkippedCredits(skippedCreditsStart(d)) && !(hub.moving() > rest.at);
        state.creditsRest = null;
        state.playing = false;
        state.paused = true;
        state.planned.pause = null;
        state.bedtimeOwed = false;
        savePick();
        skipTried = null; // its start overtaken: not failed
        hideUpNext();
        // Only a book played to its very end goes on to the next one. Stopped just short of it (a Stop in its last seconds,
        // or waiting at its skipped end credits), or with "End of chapter" set (a last file shorter than measured ends
        // before that chapter does), it is only marked finished: the listener wants no next book.
        if (bookOver() || waited) {
            bookEnded(queued || state.endedBook !== d.Book.Id || (sleep && sleep.mode === 'chapter'));
        }
        var goesOn = !!state.goingOn && nextComing(state.goingOn); // from this stop, or its credits played out unheard
        state.endedBook = null;
        state.itemId = null;
        seekLandedInPlan = false; // a jump to test once a start plays: none will, here
        if (goesOn) {
            state.goingOn.stopped = true;
            pauseSleep(); // the timer waits for the next book (settleNext)
        } else {
            clearSleep();
        }
        heardAt = jump = null; // Play starts it at the place it was stopped at
        render();
        if (state.detail && state.detail.owed) {
            state.detail = null; // of a last user's book (anyones), stopped
            render();
        }
        updateBar();
        if (state.detail) {
            delete detailCache[state.detail.Book.Id];
        }
        refreshShelfSoon();
    }

    // Where the book ends: where its end credits start while they are skipped (skippedCreditsStart). Otherwise its
    // measured length, or, on its last file played directly, where the element ends that file: a VBR file's real length
    // can fall short of the one Jellyfin measured (see onFileEnded), and Up next counts down to the real end. A
    // transcoded stream doesn't know its file's length.
    function bookEnd(d) {
        var credits = skippedCreditsStart(d);
        if (credits >= 0) {
            return credits;
        }
        var last = d.Files.length - 1, len = audioEl() ? hub.fileLength() : 0;
        if (place().file === last && len > 0 && playingId() === normId(d.Files[last].ItemId)) {
            return fileStart(last) + len;
        }
        return d.Book.DurationTicks;
    }

    // Where skipping credits goes: the first chapter after the opening credits, which are the chapters before it (0 when
    // there are none, or credits aren't skipped).
    function skipCreditsTo(list) {
        for (var i = 0; cfg.SkipCredits && i < list.length; i++) {
            if (!list[i].IsCredits) {
                return i;
            }
        }
        return 0;
    }

    // Where the end credits start while credits are skipped, in book ticks: the book ends there. -1 when the book has
    // none, credits play, or the listener picked a credits chapter (then they play to the book's end).
    function skippedCreditsStart(d) {
        var list = chapters(), at = -1, picked = state.creditsAllowed && state.creditsAllowed.book === d.Book.Id;
        for (var i = list.length - 1; cfg.SkipCredits && !picked && i > 0 && list[i].IsCredits; i--) {
            at = list[i].BookStartTicks;
        }
        return at;
    }

    // Whether the book is at its skipped end credits (credits: skippedCreditsStart), or within a second of them: a
    // paused book waits there, to end at Play or at Next.
    function atSkippedCredits(credits) {
        return credits >= 0 && bookPos() >= credits - TICKS;
    }

    // The credits chapter picked on purpose, as long as it holds (null once it doesn't): it plays until the position is
    // in a chapter that isn't credits, other than a moment before the one picked (a stream from its start can begin at
    // the frame before, a transcode's). Where the book plays each look keeps it (checkCreditsAndUpNext), paused too;
    // on a device that controls another, where look doesn't run, watchRemote does, at the position reported from there.
    // Next keeps it first, on either: it can come before them.
    function creditsPick(d) {
        var allowed = state.creditsAllowed, pick = allowed && chapters()[allowed.index];
        var c = currentChapter(), pos = bookPos();
        var early = !!pick && pos < pick.BookStartTicks && pos >= pick.BookStartTicks - TICKS;
        if (allowed && (allowed.book !== d.Book.Id || (c && !c.IsCredits && !early))) {
            state.creditsAllowed = null;
        }
        return state.creditsAllowed;
    }

    // Credits skipped, and "Up next" in the book's last seconds. While credits are skipped the book ends where its end
    // credits start: it is marked finished there, then what Jellyfin's queue has after it plays, or the next book
    // starts, or playback stops (creditsEnd). Otherwise it ends with its last file, end credits included (the stop
    // there, onStopped). Up next counts down to the next book only while nothing else is queued after the book
    // (upNextFree). Paused, a seek back still hides and resets it; only a countdown waits for play.
    function checkCreditsAndUpNext() {
        var d = state.detail;
        if (!d) {
            return;
        }
        var allowed = creditsPick(d); // paused too: a seek can take the position out of the pick
        var c = currentChapter(), pos = bookPos();
        if (skipTried && !(c && skipTried.book === d.Book.Id && skipTried.index === c.Index)) {
            skipTried = null; // out of the chapter skipped from
        }
        var credits = skippedCreditsStart(d) >= 0, m = endMoments(d);
        if (pos < m.reset) {
            endAgain(d); // seeked back
            if (state.upNextCancelled === d.Book.Id) {
                state.upNextCancelled = null;
            }
            upNextQueue = null; // read again for the next countdown
        }

        var next = autoNext(d);
        if (next && !state.paused && !endHandled(d) && pos < m.end && pos >= m.upNext && upNextFree(d)) {
            showUpNext(next, Math.max(1, Math.ceil((m.end - pos) / rate() / TICKS)));
        } else if (!state.paused || pos < m.upNext) {
            hideUpNext();
        }
        if (state.paused) {
            return;
        }

        var to = skipCreditsTo(chapters());
        if (c && c.Index < to && !(allowed && allowed.index === c.Index)) {
            if (skipNow(d, c)) {
                if (heardAt && heardIn(heardAt) < chapters()[to].BookStartTicks) {
                    noJump(); // from a place in them
                }
                goChapter(to, 'auto'); // opening credits: on to the first real chapter
                skipTried.plan = state.planned;
            }
        } else if (credits && pos >= m.finish) {
            creditsEnd(d); // the end credits: the book is over
        }
    }

    var skipTried = null; // {book, index: the chapter skipped from, plan: its start, failed: when found still there, or 0}

    // Whether to skip the opening credits from chapter c now. A skip that left the player there failed (its start
    // refused, offline; looks come once it is over): tried again 10 s on, not at the look its failure brings at once (a
    // Play and a toast each look); after a newer start, or a stop, at once.
    function skipNow(d, c) {
        var t = skipTried;
        if (t && t.book === d.Book.Id && t.index === c.Index && t.plan === state.planned) {
            t.failed = t.failed || Date.now();
            if (notYet(t.failed + 10000)) {
                return false;
            }
        }
        skipTried = { book: d.Book.Id, index: c.Index, failed: 0 };
        return true;
    }

    // The book's end and the places before it that the loop wakes at (nextMoment) and acts on (checkCreditsAndUpNext):
    // where the book ends while end credits are skipped (just short of their start), where Up next starts counting
    // down, and before which a seek back resets Up next: 15 s of listening before it, at any speed (in book time, it
    // came after the countdown's start past 1 + 15/countdown, and each look between them read Jellyfin's queue again).
    function endMoments(d) {
        var end = bookEnd(d), upNext = end - countdownSeconds() * rate() * TICKS;
        return { end: end, finish: end - TICKS / 2, upNext: upNext, reset: upNext - 15 * rate() * TICKS };
    }

    // Seconds of "Up next" before the next book starts.
    function countdownSeconds() {
        return Math.max(0, cfg.AutoPlayCountdownSeconds || 0);
    }

    function autoNext(d) {
        return cfg.AutoPlayNextInSeries && d.NextBook && state.upNextCancelled !== d.Book.Id ? d.NextBook : null;
    }

    // The book is over (played to the end, at the start of skipped end credits, or "Start now" in Up next): mark it
    // finished, then start the next book of the series if there is one. If it still plays (at the end credits, not at
    // its stop: onStopped), with no next book, playback stops there, unless a start of another book is on its way (it
    // replaces the book, and a Stop would stop it too). markOnly: the book is only marked finished, as the listener
    // stopped it, or Jellyfin's queue goes on to an item that isn't one of its files (queuedAfter), at its stop or at its
    // skipped end credits (creditsEnd), which plays instead. (The server doesn't let Jellyfin's stop report that follows
    // reopen it, see BookService.JustFinished.)
    function bookEnded(markOnly) {
        var d = state.detail;
        if (!d || endHandled(d)) {
            return;
        }
        state.endHandledFor = d.Book.Id;
        dropPlan(d.Book.Id); // a start into the book on its way (a Next just before this one) mustn't play it again
        if (state.planned.creditsWait === d.Book.Id) {
            state.planned.creditsWait = null; // it has ended (creditsEnd)
        }
        // Nor the next book while another book's start is on its way: it would replace that start.
        var next = markOnly || otherStart() ? null : autoNext(d);
        hideUpNext();
        var going = state.goingOn = next && { book: d, picks: hub.picks(), planned: state.planned, plan: null, silent: false, stopped: false, paused: !!state.planned.creditsPaused, seeking: hub.seeking() };
        if (!markOnly && state.playing && audioEl() && !planPending()) {
            if (next) {
                // The credits play on unheard until it starts (the server answers twice first). Not paused: that would pass
                // for the listener's Pause. Not stopped: Jellyfin's Now Playing closes at a stop with nothing next
                // (remotecontrol.js:561-569 at 12.4). Limit: iOS keeps a page from setting the volume, and they are heard.
                going.silent = true;
                hub.setGain(0);
            } else {
                askStop();
                toast('Finished: ' + d.Book.Title);
            }
        }
        markFinished(d).catch(function () {
            // Not marked, and no longer playing (onStopped): Play or Next from its end may end it again.
            if (!playingBook(d.Book.Id)) {
                endAgain(d);
            }
        }).then(function () {
            if (!going || !nextStands(going)) {
                return false; // auto, below: see otherStart
            }
            // Paused since the book's end (the listener, the sleep timer), the next one waits, paused; paused before it
            // (then Start now, or Next), it plays.
            var sent = (going.paused ? playKeepingPause : playBook)(next.Id, { auto: true });
            going.plan = state.planned;
            return sent;
        }).then(function (sent) {
            if (sent) {
                toast('Now playing: ' + next.Title); // only when its start was sent (playBook): a failed one has told why
            } else if (going) {
                tickSoon(); // settleNext
            }
        }).then(refreshShelfSoon);
    }

    function markFinished(d) {
        return api.post('Books/' + d.Book.Id + '/Finished', { played: true });
    }

    // ---- Jellyfin's queue after the book (Up next, the end at skipped end credits)

    // Whether an item Jellyfin plays next (as its stop names it, or an entry of its queue) isn't one of the book's
    // files: an item added to its queue by hand (Add to queue, Play next; DogEar's own Play queues only the book's
    // files), or one started in the book's place. A video, music or another book, it follows the book whichever player
    // takes it (at the stop, a video only when the user has Jellyfin play the next episode automatically; otherwise
    // Jellyfin stops there, and so does DogEar: what comes after the book was the user's choice).
    function queuedAfter(next) {
        return !!(next && next.Id && fileIndexOf(normId(next.Id)) < 0);
    }

    // What Jellyfin's queue on this device plays after the book, once the book's files still to come have played: the
    // first entry after the one playing that isn't one of them (queuedAfter), in the order its queue goes on
    // (playqueuemanager.js 12.4, getNextItemInfo: the queue's order, shuffled or not, round to its start on repeat all;
    // repeat one plays the file again), or null. Read only at the moments it matters (upNextFree, creditsEnd).
    function queuedAfterBook() {
        var pm = localPlayer();
        var repeat = repeatOf(pm);
        return queueOf(pm).then(function (q) {
            if (!q || repeat === 'RepeatOne') {
                return null;
            }
            var list = q.list, at = q.at;
            for (var i = at + 1, end = repeat === 'RepeatAll' ? at + list.length : list.length - 1; i <= end; i++) {
                if (queuedAfter(list[i % list.length])) {
                    return list[i % list.length];
                }
            }
            return null;
        });
    }

    // Jellyfin's queue as Up next read it (upNextFree): {book, entry}, entry undefined until the read is in.
    var upNextQueue = null;
    // The last repeat mode set on DogEar's player ({mode}, a new one each time: putBackRepeat).
    var repeatSet = { mode: null };

    // Whether Up next may count down to the next book of the series: nothing but the book's files is queued after the
    // book in Jellyfin's queue (an item queued there plays instead at the book's end: creditsEnd, hookPlaybackEvents;
    // Up next then shows nothing). Read as the countdown would start, again after a seek back before it, whenever the
    // queue changes (watchQueue), and after each start (hookPlaybackEvents): no countdown until the answer is in, a
    // moment later. Nor on repeat, unless the book ends at its skipped end credits (creditsEnd): at the end of its last
    // file jellyfin-web plays that file, or its queue, again (playqueuemanager.js 12.4 lines 236-270).
    function upNextFree(d) {
        if (!upNextQueue || upNextQueue.book !== d.Book.Id) {
            var read = upNextQueue = { book: d.Book.Id };
            queuedAfterBook().then(function (entry) {
                read.entry = entry;
                tickSoon();
            });
        }
        return upNextQueue.entry === null && (skippedCreditsStart(d) >= 0 || !/One|All/.test(repeatOf(localPlayer())));
    }

    // jellyfin-web keeps the queue of DogEar's player, and tells the player each change to it: an item added (Add to
    // queue, Play next), removed or moved, the repeat or the shuffle mode changed. Up next reads it again then
    // (upNextFree), at once while it counts down; otherwise when it would start. Hooked as the player is ready (it is
    // made once a page). A repeat mode set is noted for a start's put-back too (putBackRepeat).
    function watchQueue(player) {
        onEvents(player, ['playlistitemadd', 'playlistitemremove', 'playlistitemmove', 'repeatmodechange',
            'shufflequeuemodechange'], function (e) {
            if (e && e.type === 'repeatmodechange') {
                var pm = playbackManager(); // the listener's or a put-back; a new queue's reset is silent
                repeatSet = { mode: pm && pm.getRepeatMode() };
            }
            upNextQueue = null;
            tickSoon();
        });
    }

    // The book's end at its skipped end credits: their start reached (checkCreditsAndUpNext), Next into them
    // (nextChapter), a seek into them in another file (seekBook). An item queued after the book (queuedAfterBook)
    // follows it, as at the end of its last file (hookPlaybackEvents): the book is only marked finished, and the queue
    // goes on to that entry, past the credits' own file. Otherwise the next book of the series starts, or playback
    // stops (bookEnded). The queue is read only where the book plays here (on a device controlled from here it is that
    // device's). A start DogEar asked for that is on its way (planPending) replaces Jellyfin's queue with its book's
    // files: the queue is read once that start has put back what was queued with the book (queueBack, startLocally,
    // which checks that the queue holds the book: meanwhile no file plays), 8 s at most (a start that hasn't played by
    // then is sent again: watchStart); with nothing to put back, the book ends then. A start of this book on the local
    // path with no answer yet keeps what is queued only once answered: its answer is waited for first (planned.answer,
    // 20 s from its request at most, as planPending), then all is decided again; with an answer that failed or carried
    // an error the queue is read as with no start; once its play has failed (planned.failed) it isn't waited for again.
    // A start of another book replaces the queue: not waited for. What the book does once a wait is over is read from what
    // plays then (stillEnds): it ends as asked, unless a newer start asked for in DogEar goes on instead (its details
    // loaded afresh are still the book), or Play was pressed for the start waited for (keepsStart), or another user signed
    // in (forgetUser). A Stop ends either wait at once (the play it overtook is never answered): the book is only marked
    // finished. So it is when another file has come in its place, from Jellyfin's pages or its queue: the next book would
    // replace that one. With something picked in Jellyfin that isn't there yet, the book is left as it is.
    // Limit: something else started during such a wait can leave this book unfinished, near its end: always when DogEar
    // starts it, otherwise when it is still loading, or over again, as the wait ends. What is asked for doesn't tell
    // whether the listener has gone back to this book (a folder's id, say), and rules that tried to tell could each mark
    // a book finished as it plays.
    function creditsEnd(d) {
        if (endHandled(d)) {
            return;
        }
        var pending = planPending(), planned = state.planned, back = pending && planned.queueBack, stopBefore = hub.lastStop();
        if (planned.creditsWait === d.Book.Id && (!overtakenBy(planned) || changing())) {
            return; // already waiting (a second Next into them, or the old file played on into them); not once something
            // picked since has come: then it's that one's end
        }
        var file = playingId(), player = otherPlayerHere();
        // A wait is over: whether the book still ends as asked. Otherwise it is marked here, if it is to be.
        function stillEnds() {
            if (planned.creditsWait !== d.Book.Id || state.planned !== planned) {
                return false;
            }
            planned.creditsWait = null;
            var over = picksOver(planned), picked = over.since - over.own > over.stops, loading = changing();
            var now = playingId(), other = now ? now !== file && !holdsFile(d, now) : !!otherPlayerHere() && otherPlayerHere() !== player;
            if (picked && (!other || loading)) {
                return false; // it's on its way
            }
            if (!over.stops && (!other || (loading && !picked))) { // loading: the start waited for
                return detailIs(d.Book.Id);
            }
            if (detailIs(d.Book.Id)) {
                bookEnded(true);
            } else { // what is kept of a book's end (endHandledFor, goingOn) may be the one's that came instead
                markFinished(d).then(refreshShelfSoon, function () { /* as unfinished as it was */ });
            }
            return false;
        }
        if (pending && !back && !planned.failed && planned.answer && planned.book === normId(d.Book.Id)) {
            planned.creditsWait = d.Book.Id;
            queueBackOrStop(planned.answer.then(null, function () {}), PLAN_MS - waited(planned, 'at')).then(function (came) {
                if (came === false) {
                    planned.over = true; // whatever the clock says (planPending)
                }
                if (stillEnds()) {
                    creditsEnd(d);
                }
            });
            return;
        }
        if (remoteOn() || (pending ? !back : fileIndexOf(playingId()) < 0)) {
            bookEnded();
            return;
        }
        planned.creditsWait = back ? d.Book.Id : null;
        var pm = localPlayer();
        (back ? queueBackOrStop(back, START_MS) : Promise.resolve(true)).then(function (inQueue) {
            return inQueue ? queuedAfterBook() : null;
        }).then(function (entry) {
            if ((back && !stillEnds()) || !detailIs(d.Book.Id) || endHandled(d) || state.planned !== planned) {
                return; // ended meanwhile, another book is loaded, or another start was asked for
            }
            if (hub.lastStop() !== stopBefore) { // not later than: the clock may have been set back
                bookEnded(true); // no next book after the Stop, and nothing to hand over to
                return;
            }
            bookEnded(!!entry);
            if (entry) {
                handOver(pm, entry);
            }
        });
    }

    // The other player of this device that plays, if one does: a video, or a song DogEar's own doesn't take.
    function otherPlayerHere() {
        var pm = localPlayer(), player = pm && currentPlayer(pm);
        return player && player !== hub.player && isHere(player) ? player : null;
    }

    function holdsFile(d, id) {
        return d.Files.some(function (f) { return normId(f.ItemId) === id; });
    }

    // creditsEnd's wait for a start's answer or put-back (back: a promise of whether what was queued is in the queue
    // again): false at a Stop, which can leave that promise unsettled for good (hub.stopAsked), or after `ms`, however
    // the clock is set meanwhile. The first of the three settles it; the others then change nothing. A locked phone's
    // book ends at its credits too: the timer isn't put off on a hidden page.
    var creditsWaits = []; // the waits a Stop ends (hub.stopAsked)
    function queueBackOrStop(back, ms) {
        return new Promise(function (resolve) {
            creditsWaits.push(resolve);
            setTimeout(resolve, ms, false);
            back.then(resolve);
        });
    }

    // Jellyfin's queue goes on to an item queued after the book, from its skipped end credits (creditsEnd). They aren't
    // heard meanwhile: the book is paused first, since jellyfin-web stops its file only once the item's start is under
    // way (after its interceptors and bitrate check: onPlaybackChanging, `playbackmanager.js:2646` at 12.4), and cancels
    // playback should that start fail (onPlaybackRejection, cancelPlayback 2419-2427). The book's files still to come
    // leave the queue: Play next puts the item ahead of them, and the credits' own file would play after it.
    var handingOver = false;
    function handOver(pm, entry) {
        if (hub.player && !hub.player.paused()) {
            hub.player.pause();
        }
        Promise.resolve(pm.getPlaylist()).then(function (list) {
            var later = (list || []).slice(pm.getCurrentPlaylistIndex() + 1).filter(function (e) {
                return !!(e && e.Id) && fileIndexOf(normId(e.Id)) >= 0;
            });
            if (later.length && typeof pm.removeFromPlaylist === 'function') {
                pm.removeFromPlaylist(later.map(function (e) {
                    return e.PlaylistItemId;
                }));
            }
        }).then(null, function () { /* the queue as it is */ }).then(function () {
            handingOver = true; // not the listener's pick (hookQueuePick)
            try {
                pm.setCurrentPlaylistItem(entry.PlaylistItemId);
            } finally {
                handingOver = false;
            }
        });
    }

    // ------------------------------------------------------------------ reaching the player reliably

    // A command goes to jellyfin-web's playbackManager on this page when there is one (DogEar's player is one of its
    // players). Only without it does it go through the server, which reaches this device over its live connection, and
    // Jellyfin drops those without a word when that connection is closed (phones after sleep, Wi-Fi/mobile switches, the
    // app coming back from the background): the connection is reopened first, and if the server says the device isn't
    // connected, reopened again and the command retried.
    var LOCAL_COMMANDS = { Seek: 'seek', Stop: 'stop' };

    // jellyfin-web's live connection (12.0 to 12.4) is the SDK's socket (ServerConnections.js 51-57: apiClient.subscribe
    // is apiClient._sdk's; WebSocketService.socketStatus is WebSocket.OPEN while open), and it never opens
    // jellyfin-apiclient's own (isWebSocketOpen false for good). Without an SDK, jellyfin-apiclient's.
    function sdkSocket(c) {
        return c && c._sdk ? c._sdk.webSocket || {} : null;
    }

    function connectionOpen() {
        var c = client(), ws = sdkSocket(c);
        return ws ? ws.socketStatus === 1 : !c || typeof c.isWebSocketOpen !== 'function' || c.isWebSocketOpen();
    }

    // A closed connection tried again now, without waiting for it.
    function redial() {
        var c = client();
        // The SDK reconnects on its own: a socket of jellyfin-apiclient's beside it could take this device's commands
        // from the server, which sends them to one socket (WebSocketController.cs 12.4 lines 98-128), unheard.
        var ws = sdkSocket(c), s = ws && ws.socket;
        if (ws) {
            // After a long outage the SDK waits up to 5 min between tries (websocket-service.js of its 1.0.2):
            // its socket closed, not still connecting, it tries now (Api.update, then updateUrl).
            if (s && s.readyState === 3 && c.accessToken()) {
                ws.reconnectionAttempts = Math.max(0, ws.reconnectionAttempts - 1); // one here doesn't lengthen the SDK's own waits
                safely('reconnect', function () { c._sdk.update({ accessToken: c.accessToken() }); });
            }
        } else {
            try {
                (c.ensureWebSocket || c.openWebSocket).call(c);
            } catch (e) {
                diag('reopen failed', String(e));
            }
        }
    }

    function ensureConnection() {
        if (connectionOpen()) {
            return Promise.resolve(true);
        }
        diag('connection closed, trying it again');
        redial();
        return new Promise(function (resolve) {
            var since = { at: Date.now() };
            (function check() {
                if (connectionOpen()) {
                    diag('connection open', { ms: waited(since, 'at') });
                    resolve(true);
                } else if (waited(since, 'at') > 4000) {
                    diag('connection still closed');
                    resolve(false);
                } else {
                    setTimeout(check, 200);
                }
            })();
        });
    }

    // A request the server passes on to this device over its live connection. The server answers "not connected" (a 409,
    // or a play plan with that error) when it has no live connection to the device: it is opened again and the request
    // retried once.
    function viaServer(send) {
        var retry = function () {
            diag('server: device not connected, retrying');
            return ensureConnection().then(send);
        };
        return ensureConnection().then(send).then(function (answer) {
            return answer && answer.Error === 'not-connected' ? retry() : answer;
        }, function (err) {
            if (err && err.status === 409) {
                return retry();
            }
            throw err;
        });
    }

    function control(command, positionTicks) {
        var ticks = positionTicks == null ? null : Math.max(0, Math.floor(positionTicks));
        var pm = localPlayer(), fn = pm && pm[LOCAL_COMMANDS[command]];
        diag('control', { c: command, t: ticks, local: typeof fn === 'function' });
        expectResponse(command);
        if (typeof fn === 'function') {
            try {
                fn.apply(pm, command === 'Seek' ? [ticks] : []);
                return Promise.resolve();
            } catch (e) {
                diag('local control failed', { c: command, e: String(e) });
            }
        }
        return viaServer(function () { return api.post('Control', null, { Command: command, PositionTicks: ticks }); });
    }

    // ---- how long the player takes to respond: logged, and reported when it's slow

    var SLOW_MS = 3000;
    var RESPONSE_EVENTS = { Seek: ['seeked'], Stop: ['emptied', 'pause'] };
    var STALE_MS = 30000;
    var awaiting = null; // {command, at}

    // Only while the player holds a file: with nothing loaded no event answers (a second tap on Stop), and the next
    // pause, minutes later, would be told as a slow stop.
    function expectResponse(command) {
        awaiting = RESPONSE_EVENTS[command] && audioEl() ? { command: command, at: Date.now() } : null;
    }

    // An event over 30 s after the command isn't its answer (the command had none): nothing is told.
    function responded(eventName) {
        if (!awaiting || RESPONSE_EVENTS[awaiting.command].indexOf(eventName) < 0) {
            return;
        }
        var ms = Date.now() - awaiting.at, command = awaiting.command;
        awaiting = null;
        if (ms > STALE_MS) {
            return;
        }
        diag('responded', { c: command, ms: ms });
        if (ms > SLOW_MS) {
            sendDiagnostics('slow ' + command.toLowerCase() + ': ' + Math.round(ms / 100) / 10 + ' s');
        }
    }

    // ------------------------------------------------------------------ starting a book

    // The Play request's query: where in the book, and who starts it.
    function playQuery(opts, here) {
        var q = {};
        if (opts.chapterIndex != null) {
            q.chapterIndex = opts.chapterIndex;
        }
        if (opts.file) { // counts before the others: see chapterStart and placeStart
            q.fileId = opts.file;
            q.positionTicks = Math.floor(opts.pos);
        }
        if (opts.bookPositionTicks != null) {
            q.bookPositionTicks = Math.max(0, Math.floor(opts.bookPositionTicks));
        }
        if (opts.fromStart) {
            q.fromStart = true;
        }
        if (opts.pressed) {
            q.pressed = true;
        }
        if (here) {
            q.deliver = false; // we start it here; the server only works out where
        }
        return q;
    }

    // Why a start was refused (the server's Error, or null for a request that failed), here or on the device named.
    function refusalText(error, name) {
        return error === 'not-connected' ? (name ? 'Could not start playback on ' + name + ': it' : 'This device') + ' lost its connection to the server. Please try again.'
            : error === 'chapters-changed' ? 'The book\'s chapters have changed. Please pick one again.'
            : error === 'chapters-unread' ? 'The chapters couldn\'t be read. Please try again.'
                : 'Could not start playback' + (name ? ' on ' + name : '') + (error ? ': ' + error : '');
    }

    // Nothing starts: the server refused it (error), or the request failed (none). changed: the book isn't as this page
    // loaded it (the chapter picked is gone: combined or converted since, say). Told here, and on
    // every device that controls this one.
    function startRefused(start, error, changed) {
        start.planned.at = 0; // nothing to wait for: where the player is counts again
        tickSoon();
        if (!start.overtaken()) { // else the listener has gone on to something else
            toast(refusalText(error));
            if (changed) {
                unshowPicked(start.planned);
            }
            tellRefused(start.planned.book, error, changed);
        }
        if (changed) {
            bookChanged(start.planned.book);
        }
        return false;
    }

    // A Play with no place of its own (DogEar's button, the book page's Play, a remote's) while a start of the same
    // book is on its way keeps that start, taking its Pause back: a start of its own would be the newest, and play
    // from the book's old place over the chapter or bookmark just picked (dogear-bug-start-shows-wrong-place).
    function keepsStart(bookId, opts) {
        if (opts.chapterIndex != null || opts.bookPositionTicks != null || opts.fromStart || opts.auto || remoteDogEar()
            || !planPending() || state.planned.book !== normId(bookId)) {
            return false;
        }
        state.planned.creditsWait = null; // nor does the book end as that start comes, whatever was pressed before
        if (state.planned.pause) {
            keepPause(false);
            hub.player.unpause();
        }
        return true;
    }

    function playBook(bookId, opts) {
        opts = opts || {};
        if (keepsStart(bookId, opts)) {
            return Promise.resolve(true);
        }
        // A Play of a stopped book with no place of its own (DogEar's button, the book page's Play) starts at the place
        // picked on its player since (seekBook). Any start takes the pick; it is let go once the start is placed
        // (planAnswered) or the book plays (look), so a Play again after one that failed still starts there.
        var here = detailIs(bookId);
        state.creditsRest = null; // a start asked for: the book no longer rests at its end credits
        dropPick(true);
        var pick = state.pickedBook;
        if (pick && pick.id === normId(bookId) && here && opts.chapterIndex == null && opts.bookPositionTicks == null && !opts.fromStart) {
            opts = placeStart(state.detail, { file: state.fileIndex, pos: state.pos });
        }
        if (remoteDogEar()) {
            state.pickedBook = null; // the device controlled from here has it
            // DogEar on the device controlled from here starts it, as it would from its own player, and reports it.
            var to = remote, name = to.name || 'the other device', asked = to.asked = { book: normId(bookId) }; // this press's own
            var sent = sendRemote(to.id, 'play', { tab: to.tab, book: bookId, opts: opts }).then(function (s) {
                if (s !== 'sent') {
                    if (remote === to) {
                        toast('Could not start playback on ' + name); // none once userChanged
                    }
                    return false;
                }
                setTimeout(function () {
                    if (remote === to && to.asked === asked && !(to.last && normId(to.last.book) === asked.book)) {
                        toast('The book didn\'t start on ' + name);
                        bookChanged(bookId); // it may have changed since this page loaded it (a chapter gone)
                    }
                }, 15000);
                return true;
            });
            return loadDetail(bookId).then(function () { return sent; }, function () {
                toast('Could not start playback');
                return false;
            });
        }
        var before = planPending() ? state.planned : null;
        // overPaused: asked while the player holds a file, paused (see startOverPaused)
        var planned = state.planned = { at: Date.now(), book: normId(bookId), file: null, auto: !!opts.auto, overPaused: hub.leftAt() > 0 }; // see planPending
        // A place picked in the book loaded is where the book is from now on (place), until the server's answer says.
        showPicked(planned, here ? pickedAt(opts) : null, before);
        var pm = localPlayer();
        var q = playQuery(opts, !!pm);
        // The player's sound path, wherever Android put it to sleep: woken while the tap still counts (the book plays
        // only once the server has answered). The player wakes it at every play too.
        hub.wake('play pressed');
        var pressedAt = Date.now();
        // Overtaken before the server has answered: by a newer start, by DogEar's Stop or the book's end (dropPlan), or
        // by anything asked of Jellyfin meanwhile (overtakenBy).
        countPicks(planned);
        var overtaken = function () {
            return state.planned !== planned || planned.dropped || overtakenBy(planned);
        };
        diag('play', { book: bookId, local: !!pm, q: q, online: navigator.onLine, connection: connectionOpen() });
        var send = function () { return api.post('Books/' + bookId + '/Play', q, undefined, true); };
        // The book's details don't depend on the Play request (it changes nothing they show): asked for alongside it.
        var detail = loadDetail(bookId, true);
        detail.catch(function () {});
        var start = { planned: planned, opts: opts, pm: pm, send: send, detail: detail, pressedAt: pressedAt,
            overtaken: overtaken };
        var answer = pm ? send() : viaServer(send);
        if (pm) {
            planned.answer = answer; // the local path's: creditsEnd waits for it
        }
        return answer.then(function (plan) {
            return planAnswered(start, plan);
        }, function (err) {
            return startRefused(start, null, notFound(err));
        });
    }

    // The book shown at the place a start goes to (there), before the server's answer; null: it goes where the server has
    // the book, which is no jump (planned.anew, for noteHeard). planned.from is the place it was at: the one before the
    // start this one overtakes (before), if that one had moved it too and wasn't answered.
    function showPicked(planned, there, before) {
        planned.anew = !there;
        planned.from = before && before.from && before.book === planned.book && !before.file ? before.from : null;
        if (!there) {
            return;
        }
        planned.from = planned.from || { file: state.fileIndex, pos: state.pos };
        state.fileIndex = there.file;
        state.pos = there.pos;
        planned.placed = true;
    }

    // Back at that place, for a start refused.
    function unshowPicked(planned) {
        if (planned.from && state.detail && normId(state.detail.Book.Id) === planned.book) {
            state.fileIndex = planned.from.file;
            state.pos = planned.from.pos;
        }
    }

    // The server's answer to a start playBook asked for (start: its record planned, opts, the local player pm or none,
    // send, the book's details on their way, pressedAt, overtaken): played here, or the error told. Its promise tells
    // whether the start was sent, as playBook's does (bookEnded).
    function planAnswered(start, plan) {
        var planned = start.planned, opts = start.opts, pm = start.pm, overtaken = start.overtaken;
        if (overtaken()) {
            return false; // a newer start was asked for meanwhile, or a Stop or the book's end overtook it
        }
        if (!plan || plan.Error || !plan.ItemIds) {
            var error = (plan && plan.Error) || null; // none: an answer with no files (DogEar's server always names them)
            if (error) {
                diag('play error', error);
                sendDiagnostics('play error: ' + error);
            }
            return startRefused(start, error, error === 'chapters-changed');
        }
        planned.file = normId(plan.ItemIds[plan.StartIndex || 0]);
        planned.same = planned.file === playingId();
        plan.pressedAt = start.pressedAt;
        diag('plan', { ms: Date.now() - start.pressedAt });
        if (pm) {
            startLocally(pm, plan, planned);
        }
        // A retry (the first attempt never started) asks again with the same options, "from the beginning" too: the
        // server clears the place only once the book really starts.
        watchStart(plan, {
            tried: false,
            run: function () {
                if (pm) {
                    startLocally(pm, plan, planned);
                    return Promise.resolve();
                }
                return viaServer(start.send).catch(function () {});
            }
        });
        // Details that failed to load: the book's own already loaded stand in (a start within it), else none.
        return start.detail.then(null, function () {
            return state.detail && normId(state.detail.Book.Id) === planned.book ? state.detail : null;
        }).then(function (d) {
            if (overtaken() || planned.failed) {
                return false; // a newer start was asked for meanwhile (the place and the sleep timer are its own), a Stop,
                // or the start's play failed (what plays is still the last book's: look shows it again)
            }
            if (!d) {
                return true; // sent all the same: the book is shown once it plays (look)
            }
            d.Settings = d.owed ? d.Settings : settingsNow(d); // a speed picked since they came included (setRate, with no file yet)
            showDetail(d);
            state.playing = state.playing || !!state.itemId; // a file whose book isn't known, heard until this one's comes
            state.fileIndex = plan.StartIndex || 0;
            state.pos = plan.StartPositionTicks || 0;
            planned.placed = true;
            // Another device may have changed them, and look applies them only to a file that is new in the player.
            applySavedSound();
            state.pickedBook = null;
            // Only a chapter picked sets or clears a pick of credits: a skip within them since keeps it (creditsPick drops
            // it once the place leaves them).
            if (opts.chapterIndex != null) {
                var picked = chapterPicked({ file: state.fileIndex, pos: state.pos });
                if (picked) {
                    state.creditsAllowed = picked.IsCredits ? { book: d.Book.Id, index: picked.Index } : null;
                }
                retargetSleep(picked);
            } else {
                sleepJumped(); // a start at another place (a seek across files, a bookmark)
            }
            render();
            return true;
        });
    }

    var playsSent = 0; // see planned.number

    // Jellyfin's own bugs that reach a book here (a leftover player after a video, a sleeping sound path, Now Playing's
    // stop on phones, a Stop between two files or while one loads) are worked around in player.js (see "Jellyfin's
    // bugs" there), which wraps some of playbackManager's functions too (its opening comment names them).
    // planned: the start's (state.planned). What it keeps of Jellyfin's queue (queuedWithBook) goes back once it plays:
    // planned.queueBack, set at once, a promise of whether it did (falsy with nothing kept), which the book's end at
    // skipped end credits waits for meanwhile (creditsEnd). planned.number: the start's, that of its first play, which its
    // plays carry to the player before their own (see "a start given up on" in player.js).
    function startLocally(pm, plan, planned) {
        var files = (plan.ItemIds || []).map(normId);
        var queued = queuedWithBook(pm, files); // read before the play replaces Jellyfin's queue
        // Its new queue resets the repeat mode too (`playqueuemanager.js:42` at 12.4, setPlaylist): read now, put back below.
        var repeat = repeatOf(pm), setBefore = repeatSet;
        try {
            countPicks(planned);
            planned.number = planned.number || playsSent + 1;
            var r = pm.play({ ids: plan.ItemIds, serverId: client().serverId(), startIndex: plan.StartIndex || 0, startPositionTicks: plan.StartPositionTicks || 0, aspectRatio: 'dogear-' + planned.number + '-' + (++playsSent) });
            var played = Promise.resolve(r).then(function () { return true; }, function (e) {
                playFailed(e);
                return false;
            });
            planned.queueBack = Promise.resolve(queued).then(function (kept) {
                if (kept && repeat) {
                    played.then(function () { return putBackRepeat(pm, files, repeat, setBefore); }).then(null, function () {});
                }
                return kept && kept.length && played.then(function (ok) {
                    return ok && putBackQueued(pm, files, kept); // not after a failed play: told above
                });
            }).then(null, function (e) {
                diag('queue not put back', String(e && e.message || e));
                return false;
            });
        } catch (e) {
            playFailed(e);
        }
        // Its answer then shows nothing (planAnswered, planned.failed): the old book plays on.
        function playFailed(e) {
            planned.failed = true;
            diag('local play failed', String(e && e.message || e));
            tickSoon(); // what plays is still the old file: look sees it (another book's: shown again)
        }
    }

    // ---- the connection test a light file doesn't need
    //
    // Before every play and every change of file, jellyfin-web measures the connection and waits for the answer
    // (`playbackmanager.js` 12.4 lines 2407 and 2606-2633, detectBitrate; `utils/bitrateTest.ts`). An answer is kept an
    // hour, but under about 800 kbps the first test (500 KB) ends at its 5 s limit with none, so on a weak signal every
    // one waits again. The answer only says from what bitrate on the server converts a file, and no finished test answers
    // less than 560 kbps, 70% of those 800 (but by the mistake in Android's limit, jellyfin-web #8554, which has files
    // converted that needn't be): it can't matter to a file under that. Heavier ones (FLAC) keep the test: on a weak
    // signal they need it.
    // jellyfin-web asks its plugins of type preplayintercept before each play, just before the test, with the item about
    // to play (runInterceptors, lines 2400 and 2458-2496), however the play came: DogEar's start, Next, a file's end, a
    // card of Jellyfin's. One of DogEar's notes there whether it is a light file for DogEar's player. jellyfin-web's
    // setting for automatic quality then says no, once, and the quality it reads instead is the one it has for music on
    // the server's network. The settings themselves stay as they are, and a quality the listener set by hand counts.
    var LIGHT_BITRATE = 500000; // above any MP3 (320 kbps), under what a test can answer
    // jellyfin-web's own number for "always play the file as it is" (appSettings.js 12.4 line 85). Not 0, none: it keeps the
    // number for the file's next streams (a seek in a converted one), and for 0 reads the settings' then
    // (playbackmanager.js lines 1383 and 1741), an old one maybe.
    var NO_LIMIT = 150000000;
    var untested = ''; // 'test': the play on its way needs no test; 'limit': it had none, and reads its limit next

    // Whether an item is a file for DogEar's player here that no answer of the test could have converted. One from
    // Jellyfin's lists (a playlist's) comes without its sources: not known, so it has the test. (Asking the server for
    // them first was tried: one more request before each such file, in which another play or a Stop could come between.)
    function isLight(item) {
        var sources = item.MediaSources || [];
        return playingHere() && !!hub.player && hub.player.canPlayItem(item) && sources.length > 0 && sources.every(function (s) {
            return s.Bitrate > 0 && s.Bitrate <= LIGHT_BITRATE; // the server's own number, which it compares with the limit
        });
    }

    // Last among them (jellyfin-web's own have priorities up to 10, and one can wait for the listener). It lets every play
    // through: a refusal, or an error, would cancel it.
    function StartWatch() {
        this.name = 'DogEar Start Watch';
        this.type = 'preplayintercept';
        this.id = 'dogearstartwatch';
        this.priority = 100;
        // The note is made once jellyfin-web knows the server's network, which it asks for just before the test and keeps
        // (getEndpointInfo): from there to its two settings read it waits for nothing, so another play at the same time
        // can't read this one's note.
        this.intercept = function (options) {
            untested = ''; // a play before it that was refused never read its note
            return Promise.resolve(safely('connection test', function () {
                return isLight(options.item) && jellyfin('ServerConnections').getApiClient(options.item.ServerId).getEndpointInfo();
            })).then(function (network) {
                untested = network ? 'test' : '';
            }, function () { /* no answer from the server: the play goes on, with the test */ });
        };
    }

    // pluginManager loads a plugin given as a promise of its module (pluginManager.js 12.4, loadPlugin).
    function addStartWatch(pluginManager) {
        pluginManager.loadPlugin(Promise.resolve({ default: StartWatch }));
    }

    function hookConnectionTest() {
        var settings = jellyfin('appSettings');
        if (!settings || settings.__abpHooked || typeof settings.enableAutomaticBitrateDetection !== 'function' || typeof settings.maxStreamingBitrate !== 'function') {
            return;
        }
        settings.__abpHooked = true;
        var automatic = settings.enableAutomaticBitrateDetection, limit = settings.maxStreamingBitrate;
        settings.enableAutomaticBitrateDetection = function (inNetwork, mediaType, value) {
            var answer = automatic.apply(this, arguments);
            if (untested !== 'test' || mediaType !== 'Audio' || value !== undefined) {
                return answer;
            }
            untested = answer ? 'limit' : '';
            return false;
        };
        settings.maxStreamingBitrate = function (inNetwork, mediaType, value) {
            if (untested !== 'limit' || mediaType !== 'Audio' || value !== undefined) {
                return limit.apply(this, arguments);
            }
            untested = '';
            return NO_LIMIT;
        };
    }

    // ---- what is queued with the book: kept through a start within it

    // A start of DogEar's in the book that plays here (playBook: a chapter or a seek in another file, a bookmark, start
    // over, a resume, the skip past opening credits in another file) is a new play of the book's files, and
    // jellyfin-web's play makes the items it plays its whole queue once the first of them starts (playWithIntros:
    // `playbackmanager.js:2370` at 12.4). An item added to the queue by hand (Add to queue at its end, Play next after the entry
    // playing: queueAll, `playbackmanager.js:3335` at 12.4) would be gone, and at the book's end the next book of the series
    // start instead of it, or playback stop. So the queue is read as the start is sent (getPlaylist copies it at once),
    // and once the play has replaced it, every entry that isn't one of the book's files goes back where it was among
    // them, in the same order: after the same file of the book; after the book's last file if it came after every file
    // of the book in the queue (the queue can hold only some of them: a file played on its own in Jellyfin); before
    // them all if it came before. Only while Jellyfin's queue here holds the book (the entry playing is one of its
    // files): a start of another book, or one with nothing queued beside the book, replaces the queue as before. (On a
    // device controlled from here, the queue is that device's.)
    // files: the book's (normalized ids), as the start plays them. Resolves with [{entry, after: the index of the book's
    // file it goes after, -1 before them}] (empty with nothing beside the book), or null when the queue doesn't hold it.
    function queuedWithBook(pm, files) {
        if (!playingHere() || typeof pm.queue !== 'function') {
            return null;
        }
        return queueOf(pm).then(function (q) {
            if (!holdsBook(q, files)) {
                return null;
            }
            var after = -1, kept = [], tailFrom = 0;
            q.list.forEach(function (e) {
                var file = files.indexOf(normId(e.Id));
                if (file >= 0) {
                    after = file;
                    tailFrom = kept.length;
                } else if (e.PlaylistItemId) {
                    kept.push({ entry: e, after: after });
                }
            });
            kept.slice(tailFrom).forEach(function (k) {
                k.after = files.length - 1; // after every file of the book in the queue: after the book
            });
            return kept;
        });
    }

    // A start within the book keeps the repeat mode (Repeat all, Repeat one) that its play reset, once the play has settled
    // (jellyfin-web resets it in the play's own callback, which runs before, whether the player's play went or failed:
    // `playbackmanager.js` 2369-2373 and 2770-2777 at 12.4): only while the queue still holds the book and the mode is still the
    // reset's RepeatNone, whatever happened since, so a newer start's own put-back leaves the mode already back. A mode
    // set since the start read it (the stream's load: before the reset, which tells nobody, `playqueuemanager.js:42`
    // at 12.4, while setRepeatMode tells the player, `playbackmanager.js:4258`) is the one put back, Repeat off
    // included (dogear-bug-repeat-set-during-start-lost). setBefore: the last mode set (repeatSet) as the start read
    // it.
    function putBackRepeat(pm, files, mode, setBefore) {
        return queueOf(pm).then(function (q) {
            var latest = repeatSet !== setBefore ? repeatSet.mode : mode; // once the queue is in: one set during its read too
            if (holdsBook(q, files) && pm.getRepeatMode() === 'RepeatNone' && latest !== 'RepeatNone') {
                pm.setRepeatMode(latest);
            }
        });
    }

    // The entry Jellyfin's queue plays is one of the book's files.
    function holdsBook(q, files) {
        var playing = q && q.list[q.at];
        return !!playing && files.indexOf(normId(playing.Id)) >= 0;
    }

    // The entries kept go back once the play has replaced the queue: none of them is in it, and the entry playing is one
    // of the book's files. Not after a play that failed or never replaced it, nor twice (a newer start of the book put
    // them back already). They are queued as they are (asQueued; jellyfin-web keeps an entry's PlaylistItemId), at the
    // end, then moved among the book's files (movePlaylistItem, `playbackmanager.js:3139` at 12.4); should the queue's end not be
    // them, they stay where jellyfin-web put them. Resolves with whether they are in the queue.
    function putBackQueued(pm, files, kept) {
        var idOf = function (e) { return e.PlaylistItemId; };
        var ids = kept.map(function (k) { return idOf(k.entry); });
        return queueOf(pm).then(function (q) {
            if (!holdsBook(q, files)) {
                return false;
            }
            if (q.list.some(function (e) { return ids.indexOf(idOf(e)) >= 0; })) {
                return true; // put back already
            }
            var order = asQueued(kept);
            if (!order) {
                diag('queue not put back', { n: kept.length, type: kept[0].entry.Type, mediaType: kept[0].entry.MediaType });
                return false;
            }
            diag('queue put back', { n: kept.length });
            return Promise.resolve(pm.queue({ items: order.map(function (k) { return k.entry; }) })).then(function () {
                return pm.getPlaylist();
            }).then(function (now) {
                var rest = now.slice(0, now.length - kept.length);
                if (now.slice(rest.length).map(idOf).join() !== order.map(function (k) { return idOf(k.entry); }).join()
                    || typeof pm.movePlaylistItem !== 'function') {
                    return true;
                }
                // Each entry kept goes after the book's file it goes after (at the end if that file is no longer in the
                // queue), placed from the front: the rest keep their order, so each of them is in place when reached,
                // and an entry kept is moved to the next place (a move to where it is already does nothing:
                // playqueuemanager.js 12.4 movePlaylistItem, 'noop').
                var byFile = {}, i = 0;
                kept.forEach(function (k) {
                    (byFile[k.after] = byFile[k.after] || []).push(k.entry);
                });
                var place = function (after) {
                    (byFile[after] || []).forEach(function (e) {
                        pm.movePlaylistItem(idOf(e), i++);
                    });
                    delete byFile[after];
                };
                place(-1);
                rest.forEach(function (e) {
                    i++;
                    place(files.indexOf(normId(e.Id)));
                });
                Object.keys(byFile).forEach(place);
                return true;
            });
        });
    }

    // jellyfin-web's queue goes by the first item it is given, and may queue others in place of all of them
    // (translateItemsForPlayback, `playbackmanager.js:1824` at 12.4; getPlaybackPromise, 1852): a Photo becomes its folder's
    // photos and videos (getNonItemTypePromise, 1928), a lone Episode the series' episodes from it on
    // (getEpisodePlaybackPromise, 2056), a folder, playlist, artist, genre, series or season what it holds. The entries
    // kept are moved into place once queued, so the order they are queued in doesn't matter: one that stays as it is
    // goes first. With none (a lone episode, photos alone), null: they aren't put back.
    var QUEUED_AS_OTHERS = ['Program', 'Playlist', 'MusicArtist', 'PhotoAlbum', 'MusicGenre', 'Genre', 'Studio', 'Person', 'Series', 'Season'];
    function asQueued(kept) {
        for (var i = 0; i < kept.length; i++) {
            var e = kept[i].entry;
            if (QUEUED_AS_OTHERS.indexOf(e.Type) < 0 && e.MediaType !== 'Photo' && !e.IsFolder
                && !(e.Type === 'Episode' && kept.length === 1)) {
                return [kept[i]].concat(kept.slice(0, i), kept.slice(i + 1));
            }
        }
        return null;
    }

    // ---- watching the start until it plays: sent again once, or reported

    // A start playBook asked for is watched (its record's watch, state.planned.watch) from its plan until the player
    // has told how it went (onStarted), a minute at most: {plan, retry, file (the one it starts in),
    // until, loaded, told, started}. One the listener stopped, paused or left for something else meanwhile
    // (overtakenBy) isn't watched, nor one a newer start replaced (the newer start has a record of its own).
    var START_MS = 8000, START_WATCH_MS = 60000;
    var addedTold = false; // the player's reason for adding itself (hub.added) has been reported

    // A book that hasn't reached the player 8 s after its plan is sent again once, then reported; but not while
    // jellyfin-web is still on its way to it (it waits for the server's word on how to stream the file): a start under
    // way isn't stuck. How a book that reached the player starts is the player's: it wakes the sound path wherever
    // Android put it to sleep, starts at the next tap a book the Android app refused, and tells DogEar (hub.started).
    // One there whose start it still hasn't told 8 s on (its stream sends nothing, and no error) is reported.
    function watchStart(plan, retry) {
        if (!plan.ItemIds || !plan.ItemIds.length) {
            return;
        }
        if (!hub.player) {
            // Neither jellyfin-web nor the player itself made DogEar's player (see "when jellyfin-web leaves it out"
            // in player.js): the book plays in Jellyfin's own, which this page can't follow, so it isn't sent again
            // either.
            var why = typeof window.DogEarPlayer !== 'function' ? 'player.js didn\'t run' : hub.added
                || (hub.asked ? 'jellyfin-web asked for it but didn\'t make it' : 'jellyfin-web never asked for it');
            diag('DogEar player not loaded', why);
            sendDiagnostics('player not loaded: ' + why);
            return;
        }
        if (hub.added && !addedTold) {
            // The player had to add itself: why, once a page, so the server log shows what jellyfin-web was missing.
            addedTold = true;
            diag('DogEar added its player', hub.added);
            sendDiagnostics('DogEar added its player: ' + hub.added);
        }
        var w = state.planned.watch = { plan: plan, retry: retry, file: normId(plan.ItemIds[plan.StartIndex || 0]), until: Date.now() + START_WATCH_MS, loaded: false, told: false, started: false };
        setTimeout(function () { startTimedOut(w); }, START_MS);
    }

    function startTimedOut(w) {
        if (state.planned.watch !== w || w.told) {
            return;
        }
        if (overtakenBy(state.planned)) {
            state.planned.watch = null; // stopped, or something else picked since: not sent over it
            return;
        }
        if (!playingHere()) {
            // Jellyfin sent the book to the device this page controls (Cast to device): it never reaches this page's
            // player, so sending it again would only restart it there.
            diag('playing on another device; not watched');
            state.planned.watch = null;
            return;
        }
        // Only a stream of the start's own file asked for since is it arriving: not the old play (of the same file, of the
        // file it moves from, or of the next, played on into). A start that played on past its own file has been told as
        // it began to play (w.told).
        if (planPlays()) {
            if (!w.loaded) {
                w.loaded = true; // there, its start not settled yet: the player tells how it goes
                setTimeout(function () { startTimedOut(w); }, START_MS);
                return;
            }
            diag('loaded, not started', { ms: Date.now() - w.plan.pressedAt, webAudio: hub.contextState() });
            sendDiagnostics('book loaded but not started');
            return;
        }
        if (w.loaded) {
            state.planned.watch = null; // there, then gone before it started: stopped, not sent again
            return;
        }
        var underWay = hub.changing() - Date.now(); // until jellyfin-web gives up at the latest
        if (underWay > 0) {
            setTimeout(function () { startTimedOut(w); }, underWay);
            return;
        }
        diag('not started', { ms: Date.now() - w.plan.pressedAt, retry: w.retry.tried });
        // After a song, jellyfin-web stopped its player for this start, which never came: left current with nothing
        // loaded, it would have the start sent again, and every later play, throw (playbackmanager.js 12.4 line 3617).
        hub.letGo();
        if (!w.retry.tried) {
            w.retry.tried = true;
            w.retry.run().then(function () {
                if (state.planned.watch === w) {
                    watchStart(w.plan, w.retry); // unless stopped, paused or replaced meanwhile
                }
            });
            return;
        }
        state.planned.watch = null;
        hub.giveUp(state.planned.number); // it doesn't start by itself later
        tickSoon(); // settleNext
        toast('Playback didn\'t start on this device. Please try again.');
        sendDiagnostics('book did not start');
    }

    // How the watched start went, as the player tells it (hub.started, see tellStart in player.js): timed from Play once
    // it plays (and reported when slow), and, should Android keep its sound path asleep through the player's wakes, the
    // listener told. Only a stream of the file it starts in, asked for since, is this start's: not the stream it
    // replaces (jellyfin-web stops it as it changes items, which interrupts it if it was still starting), nor a stream
    // change of the file still playing while this start waits for the server.
    function onStarted(info) {
        if (info && (info.outcome === 'started' || info.outcome === 'refused')) {
            endLost(false, info.outcome === 'started'); // the stream that broke off is back, or a tap away
        }
        var w = state.planned.watch, id = info && normId(info.itemId);
        if (coming && id && id === coming.file && info.outcome === 'started') {
            coming.plays = true; // see passKeptMove
        }
        if (info && info.outcome === 'passed over' && !planPending()) {
            onStopped(); // as when jellyfin-web stops the book for a song: the pick on its way isn't a change of file
        }
        if (!w || id !== w.file || !(info.start > state.planned.starts) || Date.now() > w.until) {
            return;
        }
        var ms = Date.now() - w.plan.pressedAt;
        diag('start ' + info.outcome, { ms: ms, webAudio: hub.contextState() });
        w.told = true;
        if (info.outcome === 'asleep') {
            state.planned.watch = null;
            toast('The audio on this device is stuck. Tap play, or reopen the app if it stays silent.');
            sendDiagnostics('book started, sound path asleep');
        } else if (info.outcome === 'started' && !w.started) {
            w.started = true;
            if (ms > SLOW_MS + 1000) {
                sendDiagnostics('slow start: ' + Math.round(ms / 100) / 10 + ' s');
            }
        }
    }

    // ------------------------------------------------------------------ commands: seek, skip, chapters, play and pause, stop

    // ---- seeks and skips

    // Seek to a place in a chapter (kept within it).
    function seekInChapter(c, intoTicks) {
        return seekBook(c.BookStartTicks + Math.max(0, Math.min(c.DurationTicks, intoTicks)));
    }

    // Seek anywhere in the book; crosses files when needed. A file Jellyfin hasn't measured has no known end: as the book's
    // last (or only) one it holds every place from its start on; before another, those are the next one's, which starts at
    // the same place, as the server has it (Book.Locate). own: not the listener's going there (seekInFile).
    function seekBook(targetBookTicks, own) {
        if (!state.detail) {
            return;
        }
        targetBookTicks = inBook(targetBookTicks);
        if (remoteDogEar()) {
            remoteDo('seek', { n: targetBookTicks }, { pos: targetBookTicks });
            return;
        }
        if (stoppedHere()) {
            var to = placeAt(targetBookTicks); // where Play starts it (playBook), in skipped end credits too
            nextOff();
            state.pickedBook = state.pickedBook || { id: normId(state.detail.Book.Id), file: state.fileIndex, pos: state.pos };
            state.fileIndex = to.file;
            state.pos = to.pos;
            render();
            return;
        }
        // While a start is on its way with its place known (planPlaced) the place is where it goes, not the old stream
        // still playing: a seek then is a new start, as one into another file is.
        var at = place(), start = fileStart(at.file);
        var f = state.detail.Files[at.file], credits = skippedCreditsStart(state.detail);
        var endless = !!f && !measured(f) && at.file === state.detail.Files.length - 1;
        var inFile = !!f && targetBookTicks >= start && (endless || targetBookTicks < start + f.RuntimeTicks);
        // A start of the book on its way to Jellyfin's player here, which holds another item meanwhile (a song after the
        // book's end): a seek is a new start too, not that item's.
        if (inFile && !planPlaced() && (audioEl() || !planPending() || !playingHere())) {
            seekInFile(targetBookTicks - start, own); // into skipped end credits: the book ends as it lands (onSeeked)
        } else if (credits >= 0 && targetBookTicks >= credits && !pauseKept()) {
            // Skipped end credits in another file: a start there would play them until the first look. Not a paused
            // book's: its start there stays paused (startMove), and the book ends at Play, as in the file playing.
            creditsEnd(state.detail);
        } else {
            startMove(placeStart(state.detail, placeAt(targetBookTicks)));
        }
    }

    // The book shown is stopped on this device: not playing, DogEar's player holding no file (none being looked up), no
    // start of DogEar's on its way, Jellyfin's player this device's (none counts), and no device controlled from here.
    // Its player page's slider and skips then pick where Play starts it, during Jellyfin's change to an item after the
    // book's end too (a song: not DogEar's to move); Stop sends nothing once no change is under way (stop): Jellyfin's
    // player then holds no file of the book. Jellyfin's Cast to a receiver without DogEar isn't here: those reach the
    // cast book, as before.
    function stoppedHere() {
        return !!state.detail && !state.playing && !state.resolving && !playingId() && !planPending() && playingHere()
            && !remoteDogEar();
    }

    // A place picked on a stopped book is the listener's choice of the moment: it lapses as the page is hidden, so Play
    // there later resumes at the place the server keeps, which another device may have moved on meanwhile.
    // The player shows the place it had before the pick again. A start on its way when the page hides has taken the
    // pick, and keeps it if it fails (playBook): marked lapsed, it is let go by the next Play or the page shown again
    // (lapsed true: only a pick so marked).
    function dropPick(lapsed) {
        var p = state.pickedBook;
        if (!p || (lapsed && !p.lapsed)) {
            return;
        }
        if (planPending()) {
            p.lapsed = true;
        } else {
            state.pickedBook = null;
            if (detailIs(p.id)) {
                state.fileIndex = p.file;
                state.pos = p.pos;
                render();
            }
        }
    }

    // A seek or a chapter that starts the book again (seekBook, goChapter). A paused book stays paused, in the file or
    // into another (the rule of 14 Dec): the Pause kept for a start on its way, or the book's own, holds for this one,
    // its stream paused as it comes (holdPause, pauseAsTapped), unless Play is pressed meanwhile. A stopped book's move
    // plays (state.playing is false). None is made while another book's start is on its way (otherStart): Next, Previous,
    // a chapter, a skip or a seek out of the file playing is dropped, from DogEar's controls, Jellyfin's or the device
    // that controls this one. Not one into skipped end credits, which starts nothing: it ends the book as ever
    // (creditsEnd marks it finished, and the other book plays: bookEnded).
    function startMove(opts) {
        if (otherStart()) {
            // It would replace that start, and the other book never play (dogear-bug-next-during-other-start-replaces-it).
            return;
        }
        playKeepingPause(state.detail.Book.Id, opts);
    }

    function playKeepingPause(bookId, opts) {
        var kept = pauseKept(), was = state.planned, sent = playBook(bookId, opts);
        if (kept && state.planned !== was) {
            state.planned.pause = kept;
        }
        return sent;
    }

    // The listener went to another place (ticks) in a file, the one playing. No Play tells the server: just marked listened,
    // the file would stay so (BookService.PickedAsItPlays). Not into skipped end credits: the book is finished as the player
    // lands there, and told after that, the move would take it back.
    function tellMoved(id, ticks) {
        var file = fileIndexOf(id), credits = file >= 0 ? skippedCreditsStart(state.detail) : -1;
        if (id && !(credits >= 0 && fileStart(file) + ticks >= credits - TICKS)) {
            postPicked(id, { playing: true, page: hub.page }); // of its tabs, the one that plays it (askElsewhere)
        }
    }

    // A seek of jellyfin-web's asked for (a slider, a media key's skip, a command from another device), or the element moved
    // by its page (Plasma's slider): the listener's, in the file playing, of whatever book. Not in a SyncPlay group.
    function onSought(ticks) {
        var pm = playbackManager();
        if (pm && forOurPlayer(pm)) {
            tellMoved(playingId(), ticks);
        }
    }

    // own: DogEar's own move, not the listener's.
    function seekInFile(ticks, own) {
        var file = state.detail && state.detail.Files[place().file];
        if (!own && file) {
            tellMoved(file.ItemId, ticks);
        }
        if (audioEl()) {
            if (hub.player.seekable()) {
                expectResponse('Seek'); // the element's own seek (a transcode gets a new stream instead, with no seeked)
            }
            hub.seek(ticks); // instant in direct play; in a transcode the player asks Jellyfin for a new stream from there
        } else {
            control('Seek', ticks);
        }
        state.pos = ticks; // the place last known, while the player isn't read (a start on its way, another player)
        render();
    }

    function skip(seconds) {
        if (remoteDogEar()) {
            remoteDo('skip', { n: seconds }, { pos: Math.max(0, bookPos() + seconds * TICKS) }); // from where it really is there
            return;
        }
        var was = bookPos();
        seekBook(was + seconds * TICKS);
        if (heardAt) {
            heardAt.skipped += bookPos() - was; // no jump, however many in a row (noteHeard)
        }
    }

    // A skip from Jellyfin's controls (the lock screen, a headset, the keyboard), back (way -1) or forward (1): DogEar's
    // own, by the book and with its lengths, while the player's file is the book's. Jellyfin's stays inside the file.
    // False: that one, for a file of no book known here, and in a SyncPlay group, whose skips move every device.
    function skipAsked(way) {
        if (!cfg || !forOurPlayer(playbackManager(), hub.player) || fileIndexOf(playingId()) < 0) {
            return false;
        }
        skip(way < 0 ? -cfg.SkipBackSeconds : cfg.SkipForwardSeconds);
        return true;
    }

    // ---- play and pause

    // want: paused (true) or playing (false), as a remote asks: nothing to do when it is so already. None: the other of the
    // two.
    function togglePlay(want) {
        if (remoteOn()) {
            var asked = { paused: !state.paused };
            remoteDo('playpause', asked, asked);
            return;
        }
        if (remoteDogEar()) {
            if (!remote.last.book && state.detail) {
                playBook(state.detail.Book.Id); // nothing plays there: the book shown here starts there
            }
            return; // or another book does, still loading here
        }
        if (!audioEl() || (state.playing && planPending())) {
            if (state.playing && switching()) {
                if (want !== state.paused) {
                    pauseBetween();
                }
            } else if (state.detail && want !== true) {
                playBook(state.detail.Book.Id);
            }
            return;
        }
        var paused = hub.player.paused();
        if (want === paused) {
            return;
        }
        // Through the player, as Jellyfin's own controls: it wakes the sound path as the book plays and logs a play the
        // browser refuses (in the Android app a book whose start was refused plays at the next tap).
        if (paused) {
            hub.player.unpause();
        } else {
            state.planned.watch = null; // paused on purpose: no start-up retry
            hub.player.pause();
        }
    }

    // Play or pause while the book changes files, the player holding none or the old file (a start of DogEar's on its
    // way): a Pause is kept for the file that comes, a Play takes it back. Not a new start of the book: its start
    // replaced Jellyfin's, and the book played on. The player keeps it between two files, where Jellyfin's controls
    // see it and can take it back (see "a pause between two files" in player.js).
    function pauseBetween() {
        keepPause(!state.paused);
        hub.player[state.paused ? 'pause' : 'unpause']();
        render();
    }

    // A start of DogEar's on its way has its Pause kept in its record too (state.planned.pause), as the start's play
    // makes the player forget its own. held: the player holds the stream it paused (until it empties, below).
    function keepPause(paused) {
        setPaused(paused);
        state.planned.pause = paused && planPending() ? { held: !!audioEl() } : null;
        if (paused) {
            state.planned.watch = null; // paused on purpose: no start-up retry
        }
    }

    // Jellyfin's own Pause or Play between two files (its bar, the lock screen, a headset) reaches only the player, which
    // keeps it for the next file and fires its pause or unpause event (player.js betweenFiles); no element event follows
    // to wake look, so the button and the sleep timer would wait for the next file (dogear-bug-pause-between-button).
    // Taken here while no element holds a file and a change is under way, from the player's state (it fires pause on
    // every element pause too, which look follows), and kept for a start of DogEar's on its way, as pauseBetween's.
    function watchPauseBetween(player) {
        onEvents(player, ['pause', 'unpause'], function () {
            if (audioEl() || !switching()) {
                return; // look follows the element
            }
            var paused = !!player.paused(), starting = planPending();
            // A start can play over a book shown paused: its own Pause counts too.
            if (paused !== state.paused || (starting && paused !== !!state.planned.pause)) {
                (starting ? keepPause : setPaused)(paused);
                render();
            }
        });
    }

    // While a start of DogEar's is on its way (look), the listener's last Pause or Play of the file playing meanwhile
    // stands, from DogEar's button or Jellyfin's controls (the element's own, unless it ended or failed), and a Pause holds on
    // the streams that come meanwhile (the book's next file, the start's): each is paused as it plays. A Pause is kept
    // in its start's record (state.planned.pause), so one kept for an older start doesn't hold: a start asked for since
    // plays (pauseAsTapped), its stream read as it plays, unless it took the Pause along (playKeepingPause).
    function holdPause(a) {
        var kept = state.planned.pause;
        if (kept && !kept.held) {
            kept.held = true;
            hub.player.pause();
        } else if (a.paused !== state.paused && !a.ended && !hub.brokeOff()) {
            keepPause(a.paused);
        }
    }

    // A new stream is told by the element emptying first, not by its URL (a start in the file playing can load the
    // same one).
    onPlayer('emptied', function () {
        if (state.planned.pause) {
            state.planned.pause.held = false;
        }
    });

    // That Pause, as the file that comes starts (look; a start's file, or its end), once no start is on its way: a start
    // asked for since has a record of its own, which holds no Pause unless it is a move that took it along.
    function pauseAsTapped() {
        if (!state.planned.pause || planPending()) {
            return;
        }
        state.planned.pause = null;
        hub.player.pause();
    }

    // ---- Play after a long pause

    // A book left paused here may have gone on on another device meanwhile: Play then goes on from there, not from the
    // old place still loaded here, which would also become the book's place (dogear-bug-paused-device-play-old-place). The
    // server says whether it did, by who moved it: a device that played on with no network is ahead of the server's place.
    // The Play waits for that answer, a second and a half at most; with none, it plays on here as before. An answer that
    // comes far later (a page the phone froze meanwhile) starts nothing: nobody waits for the sound any more.
    var LONG_PAUSE_MS = 30 * 1000, ELSEWHERE_WAIT_MS = 1500, ELSEWHERE_LATE_MS = 10 * 1000;
    var waitingPlay = null; // the Play that waits: {book, file, leftAt, at, sent, starts}; read through waiting

    // The last question answered with a Play here (none in time included): the book left at leftAt, answered at.
    var answered = { leftAt: 0, at: 0 };

    // The Play that waits, or null: a Pause took it back (pauseAsked), or anything else asked for since overtook it (a Stop,
    // another item, a start of DogEar's, the book's end), or it is far too old. Not a place picked in the file.
    function waiting() {
        var p = waitingPlay;
        if (p && (askedSince(p) || elapsed(p.at) > ELSEWHERE_LATE_MS)) {
            waitingPlay = null;
        }
        return waitingPlay;
    }

    // Whether anything was asked for since p was noted ({file, sent, starts}: countPicks), for its file: a Stop, another
    // item, a start of DogEar's, the book's end. For a Play that waits (waiting), and for whether a break is
    // the one before still (streamLost).
    function askedSince(p) {
        return leftSince(p) || planPending();
    }

    // The same without DogEar's starts: a break that stands (reconnecting) outlives one the server hasn't answered.
    function leftSince(p) {
        return picksOver(p).since || playingId() !== p.file || endHandled(state.detail);
    }

    // A start of DogEar's the server hasn't answered yet: it may be refused.
    function startUnanswered() {
        return planPending() && !state.planned.file;
    }

    // The player's Play, from any control, the book left at that time (hub.leftAt): whether it waits here. A second one
    // waits with the first; and any waits for a start of DogEar's on its way whose old file is still loaded, paused
    // (the start its answer led to, a chapter or a bookmark picked): played, the old file would be heard from its old
    // place until the start's comes (dogear-bug-start-over-paused-book-plays-old). Not in a SyncPlay group,
    // whose devices start together, nor while another start of DogEar's is on its way, nor just after a question: a
    // browser that plays only within a tap refused the Play that waited, and plays this one (asked again with no answer
    // from the server, it would never play). A pause of under half a minute asks nothing. When the server said, while
    // the book's stream was away, that it went on elsewhere (wentOn), the Play goes there with no more asked, however
    // short the pause and whatever was asked just before: an answer that comes late, on a connection just back, would
    // have the old place played here.
    function playAsked(leftAt) {
        if (startOverPaused()) {
            state.planned.pause = null;
            setPaused(true); // as the old file is, until the start's plays
            return true;
        }
        var first = waiting();
        if (first && first.leftAt === leftAt) {
            return true;
        }
        waitingPlay = null;
        var awayMs = hub.clock() - leftAt, pm = localPlayer(), file = playingId();
        var justAnswered = answered.leftAt === leftAt && elapsed(answered.at) < LONG_PAUSE_MS, known = leftAt === wentOn;
        if (((awayMs < LONG_PAUSE_MS || justAnswered) && !known) || fileIndexOf(file) < 0 || !navigator.onLine || !pm || pm.syncPlayEnabled
            || planPending() || endHandled(state.detail) || remoteDogEar()) {
            return false;
        }
        var play = { book: state.detail.Book.Id, file: file, leftAt: leftAt, at: Date.now() };
        hub.wake('play pressed'); // while the tap still counts, as playBook does
        countPicks(play);
        waitingPlay = play;
        if (known) {
            elsewhereAnswered(play, true); // the server said so already
        } else {
            askElsewhere(play.book, awayMs, function (moved) { elsewhereAnswered(play, moved); });
        }
        return true;
    }

    // A Pause takes that Play back, or holds for such a start.
    function pauseAsked() {
        waitingPlay = null;
        held = null;
        endLost();
        if (startOverPaused()) {
            keepPause(true);
        }
    }

    // Whether a start asked over a file the player held paused is on its way. A place picked in the old file meanwhile
    // doesn't stop it: a skip there is from the old place, which would become the book's.
    function startOverPaused() {
        return !!state.planned.overPaused && planPending();
    }

    // Whether the book went on elsewhere in the last awayMs: done(true) or done(false), once, no answer in time included
    // (waitMs, or a second and a half); its second argument tells whether the server is there, a refusal included (the book
    // gone since, the sign-in over). DogEar's own 503, with its Message, can't say yet whether the book moved: done(null,
    // true). A proxy answers for a server that is away, with 502 to 504 or any other code, in JSON too, and Jellyfin
    // answers 503 as it starts, with a page: another refusal is Jellyfin's when it names the time it took, in a header
    // Jellyfin puts on every answer (ResponseTimeMiddleware.cs 12.4 line 17; not readable from a page of another address),
    // or the request, as ASP.NET's own do (traceId).
    // Elsewhere is another device, or another tab of this one: hub.page names this tab, as its player's plays do.
    // With the request's own timeout, not a timer of the page's, which a browser runs late on a locked phone. Signed as
    // ApiClient's own requests are, device id included: the token alone can name another (the Android app's sign-in).
    function askElsewhere(bookId, awayMs, done, waitMs) {
        var xhr = new XMLHttpRequest(), headers = {};
        client().setRequestHeaders(headers);
        xhr.open('GET', api.url('Books/' + bookId + '/Elsewhere', { pausedMs: Math.round(awayMs), page: hub.page })); // whole: the server's is a long
        Object.keys(headers).forEach(function (name) { xhr.setRequestHeader(name, headers[name]); });
        xhr.timeout = waitMs || ELSEWHERE_WAIT_MS;
        xhr.onloadend = function () {
            var body = null, s = xhr.status;
            try {
                body = JSON.parse(xhr.responseText);
            } catch (e) { /* not JSON: a proxy's page, or no body */ }
            var said = s === 200 && !!body && typeof body.Moved === 'boolean';
            if (s === 503 && body && typeof body.Message === 'string') {
                done(null, true);
                return;
            }
            done(said && body.Moved, said || ([401, 403, 404, 500].indexOf(s) >= 0 && !!(body && body.traceId || xhr.getResponseHeader('X-Response-Time-ms'))));
        };
        xhr.send();
    }

    // Its answer. A place picked in the file since is the listener's own: the Play goes on from there.
    function elsewhereAnswered(play, moved) {
        if (waiting() !== play) {
            return;
        }
        waitingPlay = null;
        if (!moved || hub.leftAt() !== play.leftAt) {
            answered = { leftAt: play.leftAt, at: Date.now() };
            hub.playOn();
            return;
        }
        diag('went on elsewhere');
        toast('This book went on elsewhere, so it continues from there. Here it was at ' + fmt(bookPos()) + '.');
        playBook(play.book);
    }

    // ---- a stream that broke off

    // A book whose stream breaks off (the connection lost, the server starting again) goes on by itself once the server
    // answers, for five minutes. jellyfin-web asks for a new stream once, and does nothing when that request fails
    // (changeStream, playbackmanager.js 12.4 line 1757, has no handler for it); and when the server answers but the
    // stream fails as it starts, it would stop the book (line 1817), which the player keeps from it (player.js
    // startFailed). So 5 s after the break, 15 s after it and every 15 s from then on, and as the browser comes back online, DogEar's server is asked whether the book went
    // on elsewhere meanwhile:
    // - no answer: the server is still away;
    // - moved: the book stands paused, and Play goes on from there (see "Play after a long pause");
    // - not moved: the player reports the break again (hub.askAgain), and jellyfin-web asks for the stream. Three times
    //   in a row at most while the server answers: an answer that carries an error opens a dialog each time (line 1758).
    // A file that ends waits the same way, before jellyfin-web is told of it (player.js, ended): refused what comes next, it
    // would drop the book. It is asked about at once, then every 5 s: a question costs nothing here.
    // Meanwhile the player says it plays (hub.lost), and so does the button here: a press on any control is a Pause,
    // which ends this as a Stop or anything else picked does. Given up on, the book is paused, as by the listener.
    // dogear-bug-broken-stream-silent.
    var LOST_MS = 5 * 60 * 1000, LOST_EVERY_MS = 15 * 1000, LOST_TRIES = 3, LOST_WAIT_MS = 9 * 1000, LOST_END_EVERY_MS = 5 * 1000;
    // The first two waits. LOST_WAIT_MS, what an answer gets, is under the second: a server that takes the question and
    // says nothing would have that look skipped (r.asking).
    var LOST_FIRST_MS = [5 * 1000, 10 * 1000];
    var LOST_SAME_MS = 60 * 1000; // a break this soon after a new stream's start is the same break still (streamLost)
    // The break, read through reconnecting: {book, file, sent, starts, timer, asking, told; at: when it was noted (the
    // five minutes' start), left: when the sound stopped, asked: the player's last ask, tries: asks answered in a
    // row, looks: how often it was looked at (lostAsk), ended: a file at its end,
    // pressed: when a held press was made there (makeHeld)}; at, tries and told go on from the break before, when it is that one still (streamLost). Its times are
    // hub.clock's, which a device's clock set back doesn't take back: the five minutes neither end for it nor start
    // again, and the time away the server is asked about stays whole. It stands for what is shown and asked, until
    // the new stream starts or stands paused; what the stream itself does is the player's to say (hub.brokeOff).
    var lost = null;
    // The last one a new stream's start ended, with when (back), until anything is asked for: see streamLost.
    var lostBefore = null;
    var wentOn = 0;  // the book, left then (hub.leftAt), went on elsewhere while its stream was away: Play goes there

    // The break that still counts, or null. One rule, as waiting() is for a Play: anything asked for since ends it (a
    // Stop, another item, a start of DogEar's once the server has answered it, the book's end), and so do five minutes
    // with the stream still broken off, by the clock: a page the phone froze asks nothing hours later. Not while the
    // stream asked for last is loading: its start, or its failure, settles it. A new stream that stands paused does too
    // (the browser paused it as it loaded: a call, the headphones unplugged): the book is paused.
    function reconnecting() {
        // The player says it plays for as long as it is broken off. A file's end is over once jellyfin-web heard of it, or
        // the listener went back from it: no new stream is to come.
        if (lost && (leftSince(lost) || (planPending() && !startUnanswered()) || hub.player.paused() || (lost.ended && !hub.brokeOff()))) {
            endLost();
        } else if (lost && hub.brokeOff() && hub.clock() - lost.at > LOST_MS && !startToCome(lost)) {
            endLost(true);
        }
        return lost;
    }

    // Over: the player says what its element does again. Given up on (gaveUp; 'moved': the book went on elsewhere):
    // paused, as by the listener, so that a Play long after asks where the book is first. plays: its new stream does.
    // With no break too, for the one before: a Pause or a new stream's start since is the end of it (streamLost).
    function endLost(gaveUp, plays) {
        var r = lost;
        lostBefore = plays ? r : null;
        if (!r) {
            return;
        }
        lost = null;
        r.back = hub.clock();
        clearTimeout(r.timer);
        diag('reconnect over', { gaveUp: !!gaveUp });
        hub.lost(false);
        if (gaveUp) {
            hub.player.pause();
            if (r.told && gaveUp !== 'moved') {
                toast('Still no connection. Press Play to try again.');
            }
        }
        tickSoon();
    }

    // The player's stream broke off (hub.streamLost: {left, at, ended}), of a file that has played here. By hub.clock,
    // the sound stopped at left (see the player's broke), and this break, or a Play's ask for it, was at `at`. Answers
    // whether the break is DogEar's: the player then keeps from jellyfin-web what it would stop the book for. Not in a
    // SyncPlay group, whose devices go on together, nor of a file DogEar doesn't follow.
    // DogEar asks for it (a record stands), unless the book stands paused (the player says so: hub.brokeOff), by the
    // listener or given up on: that one waits for a Play, which asks.
    // A break of the stream that ended the last one, under a minute after its start and with nothing asked for
    // since, is that break still: its tries and its message go on, and its five minutes from the time it was
    // broken off before. Streams that start and break off again seconds in would be asked for without end
    // (jellyfin-web alone stops the book at the third).
    // ended: the file is at its end, and waits for the server (player.js, ended). Not one whose end goes no further: a
    // start of DogEar's is on its way, or the book ended already, at its skipped end credits.
    function streamLost(how) {
        var at = how.at, ended = !!how.ended, pm = localPlayer(), file = playingId(), r = reconnecting();
        if (!r) {
            if (fileIndexOf(file) < 0 || !pm || pm.syncPlayEnabled || remoteDogEar() || (ended && (planPending() || endHandled(state.detail)))) {
                return false;
            }
            if (!hub.brokeOff()) {
                return true;
            }
            var b = lostBefore, same = !!b && !ended && !askedSince(b) && at - b.back < LOST_SAME_MS;
            r = lost = { book: state.detail.Book.Id, file: file, asked: 0, left: how.left,
                at: same ? at - (b.back - b.at) : at, tries: same ? b.tries : 0, looks: same ? b.looks : 0, told: same && b.told };
            countPicks(r);
            diag('stream lost', { ended: ended });
            hub.lost(true);
            lostSoon(r);
            tickSoon();
        }
        if (ended || r.ended) { // the last break's new stream can find nothing left to play, or a place before the end be picked
            r.ended = ended;
            lostSoon(r); // an end's wait is another
        }
        if (ended) {
            lostQuestion(r); // at once
        }
        return true;
    }

    // On a hidden page too: a book plays on with the phone locked.
    function lostSoon(r) {
        clearTimeout(r.timer);
        r.timer = setTimeout(function () { lostAsk(r); }, r.ended ? LOST_END_EVERY_MS : LOST_FIRST_MS[r.looks] || LOST_EVERY_MS);
    }

    function lostAsk(r) {
        if (reconnecting() !== r) {
            return;
        }
        r.looks++;
        lostSoon(r);
        if (startToCome(r)) {
            return;
        }
        if (!hub.brokeOff() || r.asking) {
            return; // a stream is on its way, or an answer is
        }
        if (!r.told && (r.looks > 1 || r.ended)) {
            r.told = true; // not at the break, nor at the first look: the stream is often back in a moment
            toast('Connection lost. The book goes on by itself when it is back.');
        }
        if (r.tries >= LOST_TRIES) {
            endLost(true);
            return;
        }
        if (navigator.onLine || r.ended) { // a server on this very device answers with no network
            lostQuestion(r);
        }
    }

    // Whether a file is still to come that a press asked for: a start the server hasn't answered, or a press made at the
    // file's end (makeHeld), which gets 15 s, as a kept one does.
    function startToCome(r) {
        return startUnanswered() || (!!r.pressed && hub.clock() - r.pressed < 15000);
    }

    function lostQuestion(r) {
        if (r.asking) {
            return;
        }
        r.asking = true;
        askElsewhere(r.book, hub.clock() - r.left, function (moved, there) {
            r.asking = false;
            if (reconnecting() !== r || !hub.brokeOff() || startToCome(r)) {
                return;
            }
            if (!there || moved === null) {
                r.tries = 0;
            } else if (moved) {
                diag('went on elsewhere meanwhile');
                endLost('moved');
                wentOn = hub.leftAt();
            } else if (r.ended && holding(localPlayer())) {
                makeHeld(localPlayer());
            } else {
                goOn(r);
            }
        }, LOST_WAIT_MS);
    }

    function goOn(r) {
        r.tries++;
        r.asked = hub.clock();
        hub.askAgain();
    }

    // Back online: a look at once, which puts the timer's next one 15 s off. Not when the player was asked within the
    // last 15 s: the server was there by then, and jellyfin-web's request for the stream may still be on its way (a
    // phone between two networks says "online" again and again).
    window.addEventListener('online', function () {
        var r = reconnecting();
        if (r && hub.clock() - r.asked > LOST_EVERY_MS) {
            lostAsk(r);
        }
    });

    // ---- chapters and stop

    // A chapter as a start names it (playBook's opts, and a remote's message): by its place, the file it is in and where
    // in it. Its number alone is another chapter's once the chapters were edited elsewhere since this page, or the
    // device controlled from here, loaded them. chapterIndex: for a DogEar loaded before this one, which reads only that.
    function chapterStart(c) {
        return { chapterIndex: c.Index, file: c.ItemId, pos: c.StartTicks };
    }

    // Any other place in book d as a start names it ({file, pos}). bookPositionTicks, the place in
    // the book, is for a DogEar loaded before this one, and for a file the book no longer has (combined since). It can't
    // stand alone: a file Jellyfin hasn't measured counts for nothing in it, so its places are the next file's there
    // (dogear-bug-bookmark-unmeasured-file).
    function placeStart(d, at) {
        var f = d.Files[at.file];
        return { file: f && f.ItemId, pos: at.pos, bookPositionTicks: (f ? f.BookStartTicks : 0) + at.pos };
    }

    // Where such a start is in the book loaded, as {file, pos}; null: nowhere in its files, as this page has them (a file
    // since replaced, or shorter: a seek past its end would end the book), nor by its place in the book. A chapter that names
    // no place, from such an older DogEar, goes by its number.
    function pickedAt(start) {
        var s = start.file ? start : chapterStart(chapters()[start.chapterIndex] || {});
        var file = fileIndexOf(normId(s.file)), f = file >= 0 && state.detail.Files[file];
        if (f && !(measured(f) && s.pos >= f.RuntimeTicks)) {
            return { file: file, pos: s.pos };
        }
        return start.bookPositionTicks != null ? placeAt(start.bookPositionTicks) : start.fromStart ? { file: 0, pos: 0 } : null;
    }

    // The chapter picked at that place: the one that starts there (of two, the later, which is the one that plays), or, moved
    // a moment later since, within the second creditsPick allows.
    function chapterPicked(at) {
        return chapters().filter(function (c) { return c.FileIndex === at.file && c.StartTicks === at.pos; }).pop()
            || chapterAt({ file: at.file, pos: at.pos + TICKS });
    }

    // how: 'auto', a skip made by the player itself (credits), or 'pressed', by Next or Previous, which can be a mistake: for
    // the first seconds of another file, the server keeps the book's place where it was then. Neither for a chapter the
    // listener picked.
    function goChapter(index, how) {
        var c = chapters()[index];
        if (c) {
            goTo(chapterStart(c), how);
        }
    }

    // The same for a chapter of any list (a page's, or that of the device controlling this one), as chapterStart names it.
    function goTo(start, how) {
        var at = pickedAt(start), c = at && chapterPicked(at);
        if (how !== 'auto' && c && c.IsCredits) {
            state.creditsAllowed = { book: state.detail.Book.Id, index: c.Index };
        }
        if (remoteDogEar()) {
            // credits picked there are allowed there too
            remoteDo('chapter', { n: start.chapterIndex, file: start.file, at: start.pos, pressed: !!how }, at && { pos: bookAt(at) });
            return;
        }
        if (at && at.file === place().file && audioEl() && !planPlaced()) { // see seekBook
            seekInFile(at.pos, how === 'auto');
            retargetSleep(c);
        } else {
            start.pressed = !!how;
            startMove(start); // in none of the files known here: the server knows, or says the chapters have changed
        }
    }

    function prevChapter() {
        goChapter(prevTarget(), 'pressed');
    }

    // Where Previous goes (a chapter's index, -1 for none): the chapter's start, or the chapter before near its start.
    function prevTarget() {
        var c = currentChapter();
        if (!c) {
            return -1;
        }
        var into = bookPos() - c.BookStartTicks;
        // 0 turns the restart off: Previous always goes to the chapter before (the first chapter restarts).
        var threshold = (cfg && cfg.PreviousChapterThresholdSeconds != null ? cfg.PreviousChapterThresholdSeconds : 5) * TICKS;
        return threshold > 0 && into > threshold ? c.Index : Math.max(0, c.Index - 1);
    }

    function nextChapter() {
        var d = state.detail;
        if (!d) {
            return;
        }
        creditsPick(d);
        var c = currentChapter(), next = c && chapters()[c.Index + 1], credits = skippedCreditsStart(d);
        var there = atSkippedCredits(credits); // a paused book waiting at their start
        if (there || (credits >= 0 && next && next.BookStartTicks >= credits)) {
            // The end credits, skipped: the book ends there. On a device controlled from here DogEar ends it as the
            // seek to their start lands, before any of them plays (the look that each landing brings, onSeeked). A
            // paused book goes to their start and stays paused, to end at Play (the next book would start playing:
            // dogear-bug-paused-move-into-credits-plays-next), or at Next again from there: on a device controlled from
            // here that Next is passed on as one (a seek to where it waits would leave it waiting), once it is at
            // their start (the place it reports can come a tick short of it: currentChapter's allowance): from the
            // second before them it is still the seek to their start.
            if (remoteOn() && bookPos() >= credits - 5000) {
                remoteDo('next');
            } else if (remoteDogEar() || (pauseKept() && !there)) {
                seekBook(credits, true);
            } else {
                creditsEnd(d);
            }
        } else if (next) {
            goChapter(next.Index, 'pressed');
        }
    }

    function stop() {
        if (remoteDogEar()) {
            remoteDo('stop');
            return;
        }
        var idle = stoppedHere() && !changing(); // read before dropPlan ends a start on its way
        nextOff(); // no Stop is sent then for nextStands to see
        clearSleep();
        state.planned.watch = null; // the listener stopped it: no start-up retry
        dropPlan();
        if (!idle) {
            askStop();
        }
        refreshShelfSoon();
    }

    // Stop, or at least pause when the player can't be told.
    function askStop() {
        return control('Stop').catch(function () {
            var a = audioEl();
            if (a) {
                a.pause();
            }
        });
    }

    // ------------------------------------------------------------------ smart rewind

    // How far to step back on resuming after a pause: more the longer you were away, in the server's steps
    // (SmartRewindSteps: from how many seconds away each applies). The player asks (hub.rewindSeconds) whenever the book
    // goes on after a pause, however it was resumed.
    function rewindSeconds(awayMs) {
        if (!cfg.SmartRewind) {
            return awayMs > 5 * 60 * 1000 ? (cfg.ResumeRewindSeconds || 0) : 0;
        }
        var seconds = 0;
        (cfg.SmartRewindSteps || []).forEach(function (step) {
            if (awayMs >= step[0] * 1000) {
                seconds = step[1];
            }
        });
        return seconds;
    }

    // ------------------------------------------------------------------ voice boost

    // A compressor plus make-up gain that lifts quiet narration and tames loud passages, on the player's own sound path
    // (player.js): built from a tap, the first time it is turned on (a context created without one would start silent),
    // never on iOS (Web Audio breaks speed and pitch there).
    function boostSupported() {
        return !!(cfg && cfg.EnableVoiceBoost && hub.boostAvailable());
    }

    // A file of no book DogEar knows: plain sound and speed, or the one picked for it.
    function plainSound() {
        if (hub.boostOn()) {
            hub.boost(false);
        }
        hub.setRate(rateHere() || 1);
    }

    function boostOn() {
        if (remoteOn()) {
            return !!remote.last.boost;
        }
        return hub.boostOn();
    }

    // Per book, like speed, and the same on every device (see saveSettings).
    function savedBoost(d) {
        return !!(d.Settings && d.Settings.Boost);
    }

    // Voice boost on or off on this device, kept for the book when it took.
    function applyBoost(on, fromTap) {
        if (!audioEl() || !boostSupported() || !hub.boost(on, fromTap)) {
            return false;
        }
        saveSettings(state.detail, { Boost: on });
        tickSoon(); // remotes watching hear of it (no event of the element's tells, the book paused or not)
        return true;
    }

    function toggleBoost() {
        var on = !boostOn(), ok = true;
        if (remoteDogEar()) {
            if (!remoteDo('boost', { on: on }, { boost: on })) { // its report says if it couldn't
                return;
            }
        } else {
            ok = applyBoost(on, true);
        }
        // Refused with the book loaded: its stream can't be read (another site, no CORS), or the sound path failed.
        var why = !boostSupported() ? 'Voice boost isn\'t available in this browser'
            : audioEl() ? 'Voice boost couldn\'t be turned on' : 'Voice boost works once the book plays';
        toast(!ok ? why : on ? 'Voice boost on' : 'Voice boost off');
        render();
    }

    // ------------------------------------------------------------------ speed

    var SPEEDS = hub.speeds || [1]; // the player's (Jellyfin's own speed menu offers the same)

    // The speed in effect: the controlled device's, as it last reported, else the player's here while it plays a file;
    // 1 otherwise.
    function rate() {
        if (remoteOn()) {
            return remote.last.rate || 1;
        }
        // With no file in the player (a stopped book, between two files), the speed kept for the book shown: the
        // one it plays at next (applySavedSound). Not while Jellyfin plays on a device DogEar can't control (setRate).
        return audioEl() ? hub.rate() : (playingHere() && state.detail && savedSpeed(state.detail)) || 1;
    }

    // The book's own speed, else the last one picked for any book; 0 for none.
    function savedSpeed(d) {
        var s = d.Settings || {};
        return s.Speed > 0 ? s.Speed : s.DefaultSpeed > 0 ? s.DefaultSpeed : 0;
    }

    // The speed and the boost the book is kept with, for its file in the player, which keeps both from file to file; at 1
    // and plain for a book with none. With no file in it (between two streams), for the one that comes. Not for a file
    // that isn't the book's: a new item loads before the player knows whether it is one.
    // Never builds the sound path on its own (see above): a book whose boost was turned on elsewhere plays plain here
    // until it is turned on here.
    function applySavedSound() {
        var id = playingId();
        if (id ? fileIndexOf(id) < 0 : !state.detail || !playingHere()) {
            return;
        }
        var saved = savedSpeed(state.detail) || 1;
        if (Math.abs(hub.rate() - saved) > 0.001) {
            setRate(saved, true);
        }
        if (boostSupported()) {
            hub.boost(savedBoost(state.detail), false);
        }
    }

    function setRate(r, silent) {
        if (remoteDogEar()) {
            remoteDo('speed', { n: r }, { rate: r }); // saved for the book there
            return;
        }
        // With no file in the player (a stopped book's player page, between two streams) the speed is kept for the
        // book, and by the player for the file that comes (dogear-bug-speed-without-file-dropped: it was dropped, the
        // menu still at 1×). Not while Jellyfin plays on a device DogEar can't control: nothing would play at it.
        if (!audioEl() && !playingHere()) {
            return;
        }
        hub.setRate(r);
        if (state.detail && !silent) {
            keepSpeed(state.detail, r);
        } else if (!silent) {
            pickRate(r); // from a menu still open as its book went
        }
        render();
    }

    // The speed picked, for the book and as the default for books with none.
    function keepSpeed(d, r) {
        saveSettings(d, { Speed: r, DefaultSpeed: r });
    }

    // A speed picked while the playing file's book isn't known: kept for that book, should it turn out to have one
    // (soundKnown, savePick).
    function pickRate(r) {
        state.ratePick = playingId() && { id: playingId(), rate: r, made: ++settingsTurn };
    }

    // Jellyfin's own speed controls (its menu, the speed keys, a remote's command), through the player: kept as DogEar's own.
    function onRateChosen(r) {
        var d = state.detail, id = playingId();
        if (fileIndexOf(id) < 0) {
            pickRate(r);
        } else if (Math.abs(((d.Settings || {}).Speed || 0) - r) > 0.001) {
            keepSpeed(d, r);
        }
        tickSoon();
    }

    // ------------------------------------------------------------------ sleep timer

    // Puts back the volume the timer's fade-out turned down (a fade cut short: stop, pause, +5, a new timer, off); the
    // fade picks up again from there. The fade is the player's own share of the listener's volume, never saved as theirs.
    // Not while a book plays its skipped end credits unheard (bookEnded).
    function endFade() {
        hub.setGain(creditsUnheard() ? 0 : 1);
    }

    function clearSleep() {
        endFade();
        sleep = null;
    }

    // The timer pauses with the book (a break doesn't use up the listening time left), and is over once the book has
    // been paused this long: a timer found the next day would pause it at noon. A pause from before the clock was set
    // back isn't over: dropped by mistake, the timer would let the book play all night.
    var SLEEP_BREAK_MS = 15 * 60000;

    // The user's last timer (minutes, or 'chapter'), offered first in the timer's menu, and bedtime hour, the same on every
    // device: a bedtime set or turned off on another one reaches a page left open for days (a TV, the desktop app) with the
    // next details of any book (settingsArrived).
    function lastSleep() {
        return settingNow(null, 'SleepTimer');
    }

    function bedtimeHour() {
        return settingNow(null, 'BedtimeHour');
    }

    function sleepChoiceName(choice) {
        return choice === 'chapter' ? 'End of chapter' : choice + ' minutes';
    }

    function setSleep(option, how, book) {
        var bedtime = how === 'bedtime', d = state.detail || book;
        if (option === 'chapter') {
            if (!currentChapter()) {
                toast('Sleep timer: no chapter is playing');
                return;
            }
        }
        var there = remoteDogEar();
        if (there) {
            // The timer runs there, with its fade, and is saved there as the last one picked.
            if (!remoteDo('sleep', { option: option }, { sleep: sleepReport(timerFor(option)) })) {
                return;
            }
        } else {
            clearSleep();
            sleep = timerFor(option, bedtime);
            state.bedtimeOwed = false;
        }
        toast(option === 'off' ? 'Sleep timer off'
            : (bedtime ? 'Bedtime: p' : 'P') + (option === 'chapter' ? 'ausing at the end of this chapter' : 'ausing in ' + option + ' minutes'));
        if (option !== 'off' && !bedtime && d) {
            if (there) {
                settingPicked(d, 'SleepTimer', option); // saved by the device it runs on
            } else {
                saveSettings(d, { SleepTimer: option });
            }
        }
        render();
        tickSoon(); // its moments are woken for (its last minute, its fade, its end), and remotes watching hear of it
    }

    // The chapter "End of chapter" set now ends with: the first, from the one playing on, whose end isn't upon us. For
    // bedtime's timer, set again at every Play, an end within the largest smart rewind is: the timer has often just paused
    // the book there, and stepped back a little (by the server too, when the page was loaded again since) it would pause
    // again at each Play. After the last chapter there is none, and it never ends.
    function sleepChapter(bedtime) {
        var near = TICKS * (1 + (bedtime ? rewindSeconds(Infinity) : 0));
        return chapters().slice(currentChapter().Index).find(function (c) {
            return !chapterOver(c, near);
        });
    }

    // Whether the book is past a chapter, or within `near` of its end; for one of no known length (in a file Jellyfin
    // hasn't measured), only once a later one plays.
    function chapterOver(c, near) {
        var playing = currentChapter();
        return !!c && !!playing && (playing.Index > c.Index || (c.DurationTicks > 0 && bookPos() >= chapterEnd(c) - near));
    }

    // The timer an option sets ("End of chapter": sleepChapter). Minutes set while the book is paused start paused.
    function timerFor(option, bedtime) {
        var now = Date.now();
        if (option === 'off') {
            return null;
        }
        if (option === 'chapter') {
            return { mode: 'chapter', book: state.detail.Book.Id, chapter: sleepChapter(bedtime), bedtime: bedtime };
        }
        var t = { mode: 'time', loose: timerLoose(), endAt: now + option * 60000 };
        return state.paused ? Object.assign(t, { left: option * 60000, pausedAt: now }) : t;
    }

    // Whether a timer set now is for what plays, not for the book shown: none is, or a start has shown it already (then
    // the book's id: the timer is that book's once it plays, look).
    function timerLoose() {
        return !state.detail || (!!playingId() && fileIndexOf(playingId()) < 0 && state.detail.Book.Id);
    }

    // A timer as a report carries it to remotes (remoteReport, and what a remote shows until the next report); shownSleep
    // turns it back.
    function sleepReport(s) {
        return !s ? null : s.mode === 'chapter' ? { mode: 'chapter' }
            : { mode: 'time', left: Math.max(0, Math.round(sleepLeft(s))), paused: !!s.pausedAt };
    }

    // A paused timer keeps the time it had left (pausedAt set), with the volume back meanwhile.
    function pauseSleep() {
        if (sleep && sleep.mode === 'time' && !sleep.pausedAt) {
            sleep.left = Math.max(0, sleep.endAt - Date.now());
            sleep.pausedAt = Date.now();
            endFade();
        }
    }

    function resumeSleep() {
        if (sleep && sleep.mode === 'time' && sleep.pausedAt) {
            if (Date.now() - sleep.pausedAt > SLEEP_BREAK_MS) {
                clearSleep();
            } else {
                sleep.endAt = Date.now() + sleep.left;
                sleep.pausedAt = 0;
            }
        }
    }

    // Time left on a timer (this device's, or one shown from another device's), running or paused.
    function sleepLeft(s) {
        return s.pausedAt ? s.left : s.endAt - Date.now();
    }

    // "+5 min", in the timer's last minute (a button on the player, or a shake of the phone): from now if it ran out,
    // with the volume its fade-out turned down put back.
    function extendSleep() {
        var shown = shownSleep();
        if (!shown || shown.mode !== 'time') {
            return;
        }
        var more = shown.pausedAt ? { left: shown.left + 5 * 60000 } : { endAt: Math.max(shown.endAt, Date.now()) + 5 * 60000 };
        if (remoteDogEar()) {
            remoteDo('sleepmore', {}, { sleep: sleepReport(Object.assign({}, shown, more)) });
        } else {
            endFade();
            Object.assign(sleep, more, { loose: sleep.loose || timerLoose() });
        }
        toast('Sleep timer: 5 more minutes');
        if (navigator.vibrate) {
            try {
                navigator.vibrate(60);
            } catch (e) { /* not allowed */ }
        }
        render();
        tickSoon(); // its new moments are woken for
    }

    function sleepEndsSoon(s) {
        return !!(s && s.mode === 'time' && !s.pausedAt && sleepLeft(s) <= 60000);
    }

    // A shake (three jolts within 1.5 s) in the timer's last minute extends it, where the browser passes on the phone's
    // motion (no permission prompt is asked for: where one is needed, the button stays the way).
    var shake = { on: false, jolts: [] };

    function onMotion(e) {
        var g = e.acceleration, x, y, z, strength;
        if (g && g.x != null) {
            x = g.x; y = g.y; z = g.z;
            strength = Math.sqrt(x * x + y * y + z * z);
        } else if (e.accelerationIncludingGravity && e.accelerationIncludingGravity.x != null) {
            g = e.accelerationIncludingGravity;
            strength = Math.abs(Math.sqrt(g.x * g.x + g.y * g.y + g.z * g.z) - 9.81);
        } else {
            return;
        }
        var now = Date.now();
        if (strength < 12 || (shake.jolts.length && elapsed(shake.jolts[shake.jolts.length - 1]) < 150)) {
            return;
        }
        shake.jolts = shake.jolts.filter(function (t) { return elapsed(t) < 1500; }).concat(now);
        if (shake.jolts.length >= 3 && sleepEndsSoon(shownSleep())) {
            shake.jolts = [];
            extendSleep();
        }
    }

    // Listened for only while a shake would do something: in the last minute of the timer shown.
    function updateShake() {
        listenForShake(sleepEndsSoon(shownSleep()));
    }

    function listenForShake(on) {
        if (shake.on === on || !('ondevicemotion' in window)) {
            return;
        }
        shake.on = on;
        shake.jolts = [];
        window[on ? 'addEventListener' : 'removeEventListener']('devicemotion', onMotion);
    }

    // Bedtime: from the user's hour until 6:00, a book starting (or going on after a pause) with no timer set starts
    // their last one.
    function inBedtime(hour) {
        var h = new Date().getHours();
        return hour >= 6 ? h >= hour || h < 6 : h >= hour && h < 6;
    }

    function bedtimeSleep() {
        state.bedtimeOwed = !state.detail; // a file whose book isn't known yet: once it is (look)
        if (!sleep && state.detail && lastSleep() && bedtimeHour() != null && inBedtime(bedtimeHour())) {
            setSleep(lastSleep(), 'bedtime');
        }
    }

    // "End of chapter": with the chapter playing now (a chapter picked, or a jump past the old one's end).
    // picked: that chapter; none: the one the place is in.
    function retargetSleep(picked) {
        var c = sleep && sleep.mode === 'chapter' && (picked || currentChapter());
        if (c) {
            sleep.chapter = c;
        }
    }

    // After a jump (a seek landed, a start at another place): "End of chapter" passed by a jump (Next, a skip, Jellyfin's
    // own slider), not by listening, ends with the chapter it landed in. So does one set after the last chapter, at a jump
    // back further than smart rewind's.
    function sleepJumped() {
        if (!sleep || sleep.mode !== 'chapter' || !currentChapter()) {
            return;
        }
        if (!sleep.chapter) {
            sleep.chapter = sleepChapter(true);
        } else if (chapterOver(sleep.chapter, TICKS / 2)) {
            retargetSleep();
        }
    }

    function sleepLabel(s) {
        if (!s) {
            return 'Sleep';
        }
        if (s.mode === 'chapter') {
            return 'End of ch.';
        }
        var left = Math.max(0, sleepLeft(s));
        return Math.floor(left / 60000) + ':' + String(Math.floor((left % 60000) / 1000)).padStart(2, '0');
    }

    function checkSleep() {
        updateShake();
        if (!sleep) {
            return;
        }
        // Paused past a break: over. "End of chapter" was the end of a chapter of the book it was set on.
        if ((sleep.mode === 'time' && sleep.pausedAt && Date.now() - sleep.pausedAt > SLEEP_BREAK_MS) || (sleep.mode === 'chapter' && sleep.book !== state.detail.Book.Id)) {
            clearSleep();
            if (!state.paused) {
                bedtimeSleep(); // the book playing on from another's end is a start too
            }
            render();
            return;
        }
        if (state.paused) {
            return;
        }
        if (!audioEl()) {
            return;
        }
        var due = false;
        if (sleep.mode === 'time') {
            var left = sleepLeft(sleep);
            if (left < 10000 && left > 0 && !creditsUnheard()) {
                hub.setGain(Math.max(0.05, left / 10000)); // fade out over the last 10 s
            }
            due = left <= 0;
        } else if (sleep.mode === 'chapter') {
            // Past the end by listening. A seek on its way counts once it lands, where a jump past the end moves it
            // (onSeeked): until then the player is already where the seek goes.
            due = !hub.seeking() && chapterOver(sleep.chapter, TICKS / 2);
        }
        if (due) {
            clearSleep();
            hub.player.pause(); // the player's, not the element's: it holds for the file a move just before is bringing, too
            setPaused(true); // for the rest of this look: at skipped end credits it would end the book
            listenForShake(false);
            toast('Sleep timer: paused');
        }
    }

    // ------------------------------------------------------------------ next, previous and seeks by chapter

    // Next/previous jump chapters in books whose chapters live inside a file (e.g. one big m4b).
    function chapterNavActive() {
        return !!(state.playing && state.detail && state.detail.HasEmbeddedChapters);
    }

    // The book shown plays here, paused (its own Pause or one kept for a start of it on its way: pauseKept), and no
    // other book's start is on its way (pausedChapterNav, hookQueuePick).
    function pausedShown() {
        return !!(state.playing && state.detail && pauseKept() && !otherStart());
    }

    // A paused book's Next and Previous are DogEar's chapter moves in any book, so they keep the Pause across files
    // (startMove). They go where the same press goes while the book plays (jellyfin-web's, to the queue's entry beside
    // the file): Previous to the start of the chapter before (past skipped opening credits, as checkCreditsAndUpNext
    // takes the book on from them while it plays), not DogEar's restart of the chapter (prevTarget;
    // chosen 15 Dec). Not Next at its last chapter: Jellyfin's own goes on through its queue, as after the book's end.
    // Nor Previous at its first chapter: Jellyfin's own, as while the book plays, goes back to an entry queued before
    // the book (a song), or with none does nothing (`playbackmanager.js:3241` at 12.4; chosen 15 Dec: not the
    // chapter's start, a place lost to a press on a locked phone), here and on the device controlled from here. While a
    // start of the book is on its way, a press at either edge is dropped (null): jellyfin-web's own would be a move of
    // its own to player.js (watchMoves), which lets the start's Pause go; others move on from where the start goes once
    // it is placed, else from the place playing. Nor while another book's start is on its way: the book shown is still the old one until its details come, and a move
    // of it would replace that start.
    // Returns true for DogEar's move, false for Jellyfin's own, null for none.
    function pausedChapterNav(next) {
        var c = pausedShown() && currentChapter();
        if (!c) {
            return false; // none, or another book's start on its way, its details not yet shown: not the shown book's
        }
        if (next && atSkippedCredits(skippedCreditsStart(state.detail))) {
            return true; // waiting at its skipped end credits: Next ends the book there (nextChapter)
        }
        if (next ? !chapters()[c.Index + 1] : !c.Index) {
            return planPending() ? null : false;
        }
        return true;
    }

    // Whether a paused book's Next or Previous (pausedChapterNav) stays in the book, as the same press while it plays
    // would (jellyfin-web's, to the queue's entry beside the file: `playbackmanager.js:3235` at 12.4): the chapter it
    // goes to (to) is in the file playing, or the queue's entry beside it (after it for Next) is the file of the
    // chapter beside, where jellyfin-web's own goes (to may be past it: skipped opening credits). Otherwise (the book's
    // other files not queued there: a song after one of its files) the press is jellyfin-web's own. A start on its
    // way, or the device controlled from here, has no queue here to keep to.
    function inQueueOrder(pm, next, to) {
        var list = chapters(), c = list[to], file = state.detail.Files[c.FileIndex];
        if (!audioEl() || planPending() || !file || c.FileIndex === place().file) {
            return Promise.resolve(true);
        }
        var by = state.detail.Files[list[currentChapter().Index + (next ? 1 : -1)].FileIndex];
        return queueOf(pm).then(function (q) {
            var beside = q && q.list[q.at + (next ? 1 : -1)];
            return !q || (!!beside && !!by && normId(beside.Id) === normId(by.ItemId));
        });
    }

    // ---- a press held until the server answers

    // A Next, a Previous or a file picked in the queue that goes to jellyfin-web has it stop the file that plays, and only
    // then ask the server for the next one (playAfterBitrateDetect, `playbackmanager.js` 12.4 lines 2635-2646). Refused,
    // it drops the player (onPlaybackRejection, 2436-2452): the book was gone. So such a press is held until DogEar's
    // server has answered, as a file's end is (see "a stream that broke off"). With no answer in PRESS_WAIT_MS the file
    // plays on, and a message says so: a press made minutes later would come out of nowhere.
    // - Pressed again meanwhile: Nexts count up and Previouses down (three at most, as kept ones below), so that one
    //   takes the other back, also where it would have gone nowhere. A file picked is where it goes, whatever is
    //   pressed before or after it.
    // - Dropped with anything else asked meanwhile (a Stop, a play, a start of DogEar's, the book's end), or another file
    //   playing. A Pause drops it too, the system's as well (headphones unplugged): made after it, the coming file would
    //   play. The book stays paused where it is, and pressed then, Next is DogEar's own move.
    // - At a file's end that waits for the server, a Previous or a pick takes the place of going on (lostQuestion).
    // Not held: DogEar's own moves (chapters, a paused book's), which ask first themselves, and a press while a change is
    // on its way (a Next passed on just before: the server was there) or a Play waits (waiting). dogear-bug-next-server-away.
    var PRESS_WAIT_MS = 5000;
    // { file, picks, planned, ended, paused: as it was pressed; at; steps: Nexts less Previouses; pick: the queue entry's
    // id, or null; clicked }
    var held = null; // read through holding

    // The press held, or null. One rule, as waiting() is for a Play.
    function holding(pm) {
        if (held && !pressStands(pm, held)) {
            held = null;
        }
        return held;
    }

    // Not hours on, from a page the phone froze.
    function pressStands(pm, h) {
        return nothingAskedSince(h) && h.ended === endHandled(state.detail) && !(pausedNow() && !h.paused)
            && playingId() === h.file && forOurPlayer(pm, hub.player) && elapsed(h.at) < ELSEWHERE_LATE_MS;
    }

    // Whether the press is held: step (1 or -1, with its click: clickOf) or pick (the queue entry's id).
    function holdPress(pm, player, step, click, pick) {
        var file = playingId(), h = holding(pm);
        if (!forOurPlayer(pm, player) || !audioEl() || fileIndexOf(file) < 0 || waiting() || (!h && (switching() || moveComes()))) {
            return false;
        }
        var first = !h;
        if (first) {
            h = held = { file: file, picks: hub.picks(), planned: state.planned, at: Date.now(),
                ended: endHandled(state.detail), paused: pausedNow(), steps: 0, pick: null, clicked: false };
        }
        if (pick) {
            h.pick = pick;
        } else if (click < 2 || !h.clicked) { // one double click is one press (keepMove)
            h.steps = Math.max(-3, Math.min(3, h.steps + step));
        }
        h.clicked = h.clicked || click > 0;
        if (first) {
            askElsewhere(state.detail.Book.Id, 0, function (moved, there) {
                if (holding(pm) !== h) {
                    return;
                }
                if (there && !(moved === null && reconnecting())) { // a break waits for the book's place (lostQuestion)
                    makeHeld(pm);
                } else {
                    held = null;
                    toast('No connection to the server. Press again when it is back.');
                }
            }, PRESS_WAIT_MS);
        }
        return true;
    }

    // The server has answered: the press is made, as if pressed now.
    function makeHeld(pm) {
        var h = held, r = reconnecting();
        held = null;
        if (r && r.ended) {
            if (!h.pick && !(h.steps < 0 && pm.getCurrentPlaylistIndex() > 0)) {
                goOn(r); // a Next is that, and nothing else goes anywhere
                return;
            }
            r.pressed = hub.clock();
        }
        if (h.pick) {
            passingKept = true;
            pm.setCurrentPlaylistItem(h.pick, hub.player);
        } else if (h.steps) {
            passMove(pm, h.steps, h.clicked);
        }
    }

    // ---- a Next or Previous while the last one's file comes

    // jellyfin-web's Next and Previous read where they go from the queue's place, which moves only once the file has
    // started (`playbackmanager.js` 12.4 lines 3216, 3229 and 3241): pressed again before, on a slow connection, they
    // loaded the same file again, one short. So while a press passed on has a file coming to DogEar's player, the next
    // ones are kept (owed: Next 1, Previous -1, together; two at most, as a key held down sends many) and passed on, one
    // at a time, each as the file before it has started. Dropped with anything else asked meanwhile (a Stop, a play, a
    // pick, a start of DogEar's), a Pause, or a file that doesn't start. A press that leaves the book for the next one
    // queued goes no further on (min, max): its first file isn't skipped by presses meant for this book.
    var coming = null; // the press whose file is coming: { file, at, picks, planned, owed, min, max, moved, plays, clicked }
    var passingKept = false; // the move being called is a kept or a held one passed on

    // Whether the last press passed on still has its file to come: only until a file starts (moved: jellyfin-web goes on
    // from there itself), and for 15 s, as long as player.js takes a file to be coming (PLAY_SETTLES).
    function moveComes() {
        return !!coming && !coming.moved && nothingAskedSince(coming) && elapsed(coming.at) < 15000;
    }

    // Whether a Next (step 1) or Previous (-1) is kept; with nothing coming any more, a press asks again.
    function keepMove(pm, player, step) {
        var m = coming;
        if (!moveComes() || !forOurPlayer(pm, player)) {
            return false;
        }
        var click = clickOf(step);
        if (click < 2 || !m.clicked) {
            m.owed = Math.max(m.min, Math.min(m.max, m.owed + step));
        }
        m.clicked = m.clicked || click > 0;
        return true;
    }

    // The click a Previous comes from: 0 none, 1 the first, 2 a double click's second or the double click itself. All of
    // one double click on Jellyfin's Previous are one press: which of them it sends depends on what plays
    // (nowPlayingBar.js 12.4 lines 180-209).
    function clickOf(step) {
        var e = step < 0 && window.event;
        return !e || !/click$/.test(e.type) ? 0 : e.type === 'dblclick' || e.detail > 1 ? 2 : 1;
    }

    // A Next or Previous passed on, told (tellMove) first, as that can count as a pick; to: where it goes in a queue.
    function noteMove(pm, player, step, to) {
        coming = null;
        if (!forOurPlayer(pm, player)) {
            return;
        }
        var m = coming = {
            file: null, at: Date.now(), picks: hub.picks(), planned: state.planned,
            owed: 0, min: -2, max: 2, moved: false, plays: false, clicked: clickOf(step) > 0
        };
        queueOf(pm).then(function (q) {
            var entry = q && to(q);
            m.picks = hub.picks();
            if (entry && hub.player.canPlayItem(entry)) {
                m.file = normId(entry.Id);
                if (q.list[q.at] && !queuedAfter(q.list[q.at]) && queuedAfter(entry)) {
                    m[step > 0 ? 'max' : 'min'] = 0;
                    m.owed = Math.max(m.min, Math.min(m.max, m.owed)); // those passed on with it (passKeptMove)
                }
            } else if (coming === m) {
                coming = null; // it goes nowhere, or to another player
            }
        });
    }

    // At each start jellyfin-web reports: the queue's place has moved, so no more presses are kept. Those kept go on from
    // the press's own file, once it plays: with another's start (an older play's) they wait on for it. Dropped when it
    // didn't play: its play() failed, reported as started too (2774-2777; jellyfin-web may try the file again, and tells
    // no start of that), or gave way to another. The player's own word is asked for (plays, onStarted).
    function passKeptMove(pm, player) {
        var m = coming;
        if (!m || player !== hub.player) {
            return;
        }
        if (playingId() !== m.file) {
            m.moved = true;
            return;
        }
        coming = null;
        if (!m.owed || !m.plays || !nothingAskedSince(m) || player.paused()) {
            return;
        }
        Promise.resolve().then(function () { // once jellyfin-web is done with the start (onPlaybackStarted, 3398)
            if (!forOurPlayer(pm, player)) {
                return; // in a SyncPlay group since: the move would be everyone's
            }
            passMove(pm, m.owed);
        });
    }

    // Nexts (owed above 0) or Previouses passed on, to the queue's entries, as pressed: not to a chapter of the file they go
    // on from. The first goes now, the others are kept until its file has started. clicked: from a click (keepMove).
    function passMove(pm, owed, clicked) {
        var step = owed > 0 ? 1 : -1;
        passingKept = true;
        pm[step > 0 ? 'nextTrack' : 'previousTrack'](hub.player);
        if (coming) {
            coming.owed = owed - step;
            coming.clicked = !!clicked;
        }
    }

    // ---- the hooks

    // Seeking to a percentage (the now-playing bar's slider) seeks in the chapter while the bar shows the chapter.
    function hookBarSeek(pm) {
        var seekPercent = pm.seekPercent;
        if (typeof seekPercent === 'function') {
            pm.seekPercent = function (percent, player) {
                if (prevPress) {
                    prevPress = false;
                    return prevChapter(); // the bar's Previous (see below)
                }
                var b = barChapters() && (remoteOn() || isHere(player)) && chapterInto();
                if (b) {
                    return seekInChapter(b.c, Math.floor(b.c.DurationTicks * percent / 100));
                }
                return seekPercent.apply(pm, arguments);
            };
        }
    }

    // Jellyfin's Next or Previous (name), jumping chapters. Only while the book's file plays or is paused (here, or on the
    // device controlled from here), or DogEar's own start of another of its files is on its way (planPending: the player
    // holds nothing until it plays). Otherwise, between two items, a nextTrack is jellyfin-web's own, going on through its
    // queue (onPlaybackStopped), to the book's next file or to an item queued after the book.
    function hookMove(pm, name) {
        var orig = pm[name];
        if (typeof orig !== 'function') {
            return;
        }
        pm[name] = function () {
            prevPress = false;
            var next = name === 'nextTrack', args = arguments, move = next ? nextChapter : prevChapter;
            var to = function (q) { return next ? nextInQueue(q, repeatOf(pm)) : q.list[q.at - 1]; };
            var step = next ? 1 : -1, click = clickOf(step), kept = passingKept;
            passingKept = false;
            var pass = function (atEnd) {
                if (!atEnd && (keepMove(pm, args[0], step) || (!kept && holdPress(pm, args[0], step, click)))) {
                    return;
                }
                // While the server answers a start of DogEar's, a Next or Previous doesn't overtake it: the start plays.
                if (!startUnanswered()) {
                    queueMoved = !atEnd;
                    tellMove(pm, args[0], to, next && normId(hub.stoppedFor()));
                }
                if (atEnd) {
                    coming = null; // the file playing ended first: jellyfin-web's own move takes the press's place
                } else {
                    noteMove(pm, args[0], step, to);
                }
                return orig.apply(pm, args);
            };
            if (kept) {
                return pass();
            }
            // jellyfin-web's own, at a file's end (onPlaybackStopped, `playbackmanager.js:3599` at 12.4), isn't the
            // listener's Next: with a start of DogEar's on its way it went on a chapter from there, one too far. Once
            // that start's play is sent nothing is played for it (it would replace the start's file); before, or with
            // no start, the queue goes on.
            if (next && fileEnded) {
                fileEnded = false;
                return planPending() && state.planned.file ? undefined : pass(true);
            }
            if (next && audioEl() && creditsUnheard()) {
                return; // the book has ended, the next one on its way (bookEnded): not on into its credits' own file
            }
            if (holding(pm) && holdPress(pm, args[0], step, click)) {
                return; // with the one held, whatever it would do by itself (after a pick, say, a chapter's move)
            }
            if (audioEl() || remoteOn() || planPending()) {
                if (chapterNavActive()) {
                    return move();
                }
                var nav = pausedChapterNav(next);
                if (nav === null) {
                    return;
                }
                if (nav) {
                    if (next && atSkippedCredits(skippedCreditsStart(state.detail))) {
                        return nextChapter(); // waiting at its skipped end credits: the book ends, whatever is queued
                    }
                    var at = currentChapter().Index, goes = next ? at + 1 : Math.max(at - 1, skipCreditsTo(chapters()));
                    return inQueueOrder(pm, next, goes).then(function (ours) {
                        return !ours ? pass() : next ? nextChapter() : goChapter(goes, 'pressed');
                    });
                }
            }
            return pass();
        };
    }

    // Jellyfin's playbackManager, hooked once: its playback events, and next and previous (the lock screen and the
    // notification on Android, media keys and the now-playing bar everywhere) jumping chapters.
    function hookPlayer() {
        var pm = playbackManager();
        if (!pm || pm.__abpHooked) {
            return;
        }
        pm.__abpHooked = true;
        hookPlaybackEvents(pm);
        hookBarSeek(pm);
        // Seeking to a time (the lock screen's seekto in a browser, the Android app's notification) seeks in the
        // chapter while they show the chapter.
        hookControlsSeek(pm);
        hookMove(pm, 'nextTrack');
        hookMove(pm, 'previousTrack');
        hookQueuePick(pm);
        hookListPick(pm);
    }

    // The listener picked this item in Jellyfin's lists or queue, to play from that place on, here or on the device
    // controlled from here (there: remotePlayer's): the server tells a play left before it loads by the place. A file of a
    // book so picked is the book's place from its first seconds, which one Next or Previous comes to isn't (as a chapter
    // picked: goChapter). Not in a SyncPlay group, whose moves come as picks on every device (`syncPlay/core/QueueCore.js`
    // 12.4 lines 70-91, 249-258). Untold, the file is the place 10 s on. item: an id alone when a play by ids doesn't tell
    // its type.
    function tellPicked(pm, item, from, there) {
        if (item && (!item.Id || item.Type === 'AudioBook' || item.IsFolder) && !pm.syncPlayEnabled) {
            postPicked(item.Id || item, there ? { from: from, sessionId: there.id } : { from: from });
        }
    }

    function postPicked(id, query) {
        api.post('Picked/' + id, query).then(null, function () { /* untold, then */ });
    }

    // A file picked in one of Jellyfin's lists, or played by itself from its page or card: a play of one item, or of a
    // list from the item picked, which alone names a startIndex (`shortcuts.js` 12.4 lines 20-72). A folder's play is told
    // too: the server knows a disc's from the book's, whose Play ends a pick that never started. Not a play that names more than that: a command to
    // this device (`serverNotifications.js` 152-160), DogEar's own (its aspectRatio), a theme song (`themeMediaPlayer.js`
    // 41-46).
    function hookListPick(pm) {
        var play = pm.play;
        if (typeof play !== 'function') {
            return;
        }
        pm.play = function (o) {
            var list = o && (o.items || o.ids), at = o && o.startIndex || 0, there = remotePlayer();
            if (list && (o.startIndex != null || list.length === 1) && !o.aspectRatio && o.enableRemotePlayers !== false
                && !(o.ids && 'mediaSourceId' in o) && (there || playingHere())) {
                tellPicked(pm, list[at], o.startPositionTicks || 0, there);
            }
            return play.apply(this, arguments);
        };
    }

    // A move in Jellyfin's queue passed on to jellyfin-web is told to the player as a pick (hub.picked) when it goes to an
    // item (to: the queue's entry it goes to, or none, as jellyfin-web decides: `playbackmanager.js` 12.4 lines 3097, 3216,
    // 3241), here and not on a device controlled from here. stoppedFor: for a Next, the item the change past its stop goes
    // to (hub.stoppedFor): a Next to it is jellyfin-web's own, going on at an item's end.
    function tellMove(pm, player, to, stoppedFor) {
        if (!(state.planned.at || state.goingOn || waitingPlay) || !isHere(player || currentPlayer(pm))) {
            return; // no start or waiting Play of DogEar's to overtake, on its way or to come (bookEnded), or another device's move
        }
        queueOf(pm).then(function (q) {
            var entry = q && to(q);
            // With a queue that can't be read, a move is taken to go somewhere, and a Next with a change past its stop to
            // be jellyfin-web's own.
            if (q ? entry && normId(entry.Id) !== stoppedFor : !stoppedFor) {
                hub.picked(entry ? [entry.Id] : []);
            }
        });
    }

    // The queue's entry jellyfin-web's Next goes to (playqueuemanager.js 12.4 lines 236-270, getNextItemInfo).
    function nextInQueue(q, repeat) {
        var at = repeat === 'RepeatOne' ? q.at : q.at + 1;
        return q.list[repeat === 'RepeatAll' && at >= q.list.length ? 0 : at];
    }

    // A file of the paused book picked in Now Playing's queue (`playbackmanager.js` setCurrentPlaylistItem, 12.4 line
    // 3091: jellyfin-web plays the entry from its start, the one the queue was started with from where that play was to
    // start, its playOptions, lines 668 and 2353) is DogEar's move to that file's start, by its place in the book
    // (seekBook), which keeps the Pause, as Jellyfin's Next does while the book is paused (pausedChapterNav): its opening
    // credits skipped at Play, as they come, and its skipped end credits ending the book there at Play. Only a pick for
    // DogEar's player here (Now Playing passes the player it controls: another device's goes there), outside SyncPlay
    // (its NoActivePlayer keeps this function as its local one, `syncPlay/ui/players/NoActivePlayer.js` 47), with the
    // queue's entry playing still in it: removeFromPlaylist, the entry playing removed, picks the queue's first
    // (line 3133), jellyfin-web's own as with no plugin. While the book plays, or for an entry of no file of the book (a
    // song queued after it), jellyfin-web's own too (dogear-bug-paused-queue-pick-plays). A pick while DogEar's paused
    // start of the book is on its way goes on from it, still paused (pausedShown counts the Pause kept for it), as Next
    // does, also once jellyfin-web has stopped the old file for it and the player holds none.
    function hookQueuePick(pm) {
        var orig = pm.setCurrentPlaylistItem;
        if (typeof orig !== 'function') {
            return;
        }
        var ours = function (player) {
            return forOurPlayer(pm, player) && pausedShown()
                && (!!audioEl() || planPending()); // its file, or DogEar's start of another on its way (none held between)
        };
        pm.setCurrentPlaylistItem = function (playlistItemId, player) {
            var args = arguments, own = handingOver, kept = passingKept; // read now: a paused book's pick waits for the queue
            passingKept = false;
            var picked = function (q) { return q.list.filter(function (e) { return e.PlaylistItemId === playlistItemId; })[0]; };
            var hold = function () { return !own && !kept && holdPress(pm, player, 0, 0, playlistItemId); };
            if (holding(pm) && hold()) {
                return undefined;
            }
            var pass = function () {
                if (hold()) {
                    return undefined;
                }
                queueMoved = true;
                coming = null;
                tellMove(pm, player, picked);
                // Not for a device controlled from here, whose player hands its queue over once for each item, for Now
                // Playing (`sessionPlayer/plugin.js` 12.4 lines 586-599), nor with the entry playing gone (above).
                if (!own && isHere(player || currentPlayer(pm))) {
                    queueOf(pm).then(function (q) {
                        var entry = q && q.at >= 0 && picked(q);
                        tellPicked(pm, entry, entry && entry.playOptions && entry.playOptions.startPositionTicks || 0);
                    });
                }
                return orig.apply(pm, args);
            };
            if (!ours(player)) {
                return pass();
            }
            return queueOf(pm).then(function (q) {
                var entry = q && picked(q);
                // ours read again once the queue is in: another plugin's getPlaylist may take its time
                var file = q && q.at >= 0 && entry && ours(player) ? fileIndexOf(normId(entry.Id)) : -1;
                if (file < 0) {
                    return pass();
                }
                seekBook(fileStart(file));
            });
        };
    }

    // ------------------------------------------------------------------ lock screen and notification

    // While the now-playing bar shows the chapter of a book playing here (barChapters), so do the system's media
    // controls: the browser's lock screen and media hub (navigator.mediaSession), and the Android app's notification,
    // which jellyfin-web fills through NativeShell.updateMediaSession (mediaSessionSubscriber.ts). Their title is the
    // chapter's and their album the book's, their position and length are the chapter's, and a seek there seeks within
    // the chapter: both reach playbackManager.seekMs (the browser's seekto handler, the notification's seek bar), hooked
    // by hookControlsSeek (from hookPlayer). jellyfin-web writes them only at its playback events (start, pause, a new
    // item), so DogEar writes them again when the chapter changes, the position jumps, the speed changes or playback
    // pauses (syncMediaControls, after each look).
    //
    // A browser takes the chapter's position with the speed (setPositionState) and moves it on itself. Reading the
    // session's metadata gives jellyfin-web, its only reader, its own back, so it writes again only when its item's text
    // changes. The Android app moves its notification on at 1x and takes a new title and length only with a new item id
    // (RemotePlayerService, notify): it gets the chapter in listening time at the book's speed, so its bar keeps up and
    // ends with the chapter, under an id made of the file's, the chapter's and the speed.
    //
    // When the notification shows the file instead (no chapters, or the bar set to the book), jellyfin-web's data for it
    // has the same faults, which no plugin fixes for this player but DogEar: at a speed other than 1x it goes in listening
    // time under an id made of the file's and the speed (fileAtSpeed), and a seek from its bar is multiplied back; after a
    // seek or a speed change here, the position is sent again (jellyfin-web sends it only at its playback events).
    var controlsShown = null; // the chapter the media controls show: { c, pos (into it), at, rate, paused }
    var jellyfinMeta = null;  // jellyfin-web's own metadata for the browser's session, the last it set
    var nativeInfo = null;    // jellyfin-web's own data for the app's notification, the last it sent (null once hidden)
    var nativeUpdate = null;  // the app's NativeShell.updateMediaSession, hooked
    var nativeOurs = false;   // the app's notification shows what DogEar sent, not jellyfin-web's
    var nativeSpeed = 1;      // the speed the notification shows the file at (1: as jellyfin-web sent it)
    var fileAgainQueued = false;

    // Only while their seeks reach DogEar (jellyfin-web's playbackManager hooked): otherwise a seek there would be taken
    // as the file's time.
    function controlsChapters() {
        var pm = playbackManager();
        return !!(pm && pm.seekMs && pm.seekMs.__abpChapters) && barChapters() && !remoteOn();
    }

    // Their seeks, through playbackManager.seekMs (hooked once, from hookPlayer): in the chapter while they show it,
    // and multiplied back while the notification shows the file at a speed (fileAtSpeed). The mark on the wrapper is
    // how controlsChapters knows the seeks reach DogEar.
    function hookControlsSeek(pm) {
        var seekMs = pm.seekMs;
        if (typeof seekMs === 'function') {
            pm.seekMs = function (ms, player) {
                var s = controlsShown;
                if (s && typeof ms === 'number' && controlsChapters() && isHere(player)) {
                    // The app's notification has the chapter in listening time (see above).
                    var t = Math.round(ms * (TICKS / 1000) * (nativeInfo ? s.rate : 1));
                    return seekInChapter(s.c, t);
                }
                if (typeof ms === 'number' && nativeSpeed !== 1 && nativeInfo && !nativeOurs && isHere(player)) {
                    // The app's notification has the file in listening time too (fileAtSpeed).
                    var args = Array.prototype.slice.call(arguments);
                    args[0] = Math.round(ms * nativeSpeed);
                    return seekMs.apply(pm, args);
                }
                return seekMs.apply(pm, arguments);
            };
            pm.seekMs.__abpChapters = true;
        }
    }

    function sessionHooked() {
        return !!(navigator.mediaSession && navigator.mediaSession.__abpChapters);
    }

    // A browser's metadata accessor is on MediaSession's prototype; a page shim's is the session's own (the Plasma
    // Browser Integration's, which can't be redefined: that session keeps the file's). Without setPositionState the
    // browser shows the file's position and seek bar, so it keeps the file's title too.
    function hookMediaControls() {
        var ms = navigator.mediaSession;
        if (ms && !ms.__abpChapters && typeof window.MediaMetadata === 'function' && typeof ms.setPositionState === 'function') {
            var own = Object.getOwnPropertyDescriptor(ms, 'metadata'), proto = Object.getPrototypeOf(ms);
            var d = own || (proto && Object.getOwnPropertyDescriptor(proto, 'metadata'));
            if (d && d.get && d.set && (!own || own.configurable)) {
                try {
                    var current = d.get.call(ms);
                    Object.defineProperty(ms, 'metadata', {
                        configurable: true,
                        get: function () { return jellyfinMeta; },
                        set: function (m) {
                            jellyfinMeta = m;
                            d.set.call(ms, (m && controlsShown && controlsChapters() && chapterMeta(m, controlsShown.c)) || m);
                        }
                    });
                    jellyfinMeta = current;
                    ms.__abpChapters = true;
                } catch (e) { /* left as it is */ }
            }
        }
        var shell = window.NativeShell;
        if (shell && typeof shell.updateMediaSession === 'function' && !shell.__abpChapters) {
            shell.__abpChapters = true;
            nativeUpdate = shell.updateMediaSession;
            shell.updateMediaSession = function (info) {
                nativeInfo = info;
                if (info && info.action !== 'playbackstop' && controlsChapters() && syncMediaControls(true, !!info.isPaused)) {
                    return; // sent as the chapter
                }
                nativeOurs = false;
                return nativeUpdate.call(shell, fileAtSpeed(info));
            };
            var hide = shell.hideMediaSession;
            if (typeof hide === 'function') {
                shell.hideMediaSession = function () {
                    nativeInfo = null; // nothing to put back once playback stopped
                    nativeOurs = false;
                    nativeSpeed = 1;
                    return hide.apply(shell, arguments);
                };
            }
            onPlayer('seeked ratechange', fileAgain);
        }
    }

    // jellyfin-web's data for the notification: for the file playing here at a speed other than 1x, in listening time
    // (divided by the speed) under the file's id with the speed after it ('<id>@1.5'); anything else as it is. A speed of
    // jellyfin-web's own (playbackRate), should it send one someday, is taken out: the figures are listening time already.
    function fileAtSpeed(info) {
        var r = info && audioEl() ? rate() : 1;
        var file = !!info && info.isLocalPlayer && info.action !== 'playbackstop' && !remoteOn() && normId(info.itemId) === playingId();
        nativeSpeed = file && r > 0 && r !== 1 ? r : 1;
        if (nativeSpeed === 1) {
            return info;
        }
        var sent = Object.assign({}, info, {
            itemId: info.itemId + '@' + r,
            position: Math.round((info.position || 0) / r),
            duration: Math.round((info.duration || 0) / r)
        });
        delete sent.playbackRate;
        return sent;
    }

    // After a seek or a speed change here, while the notification shows the file: its position again, once for the
    // events of one change, after jellyfin-web's own handlers.
    function fileAgain() {
        if (fileAgainQueued || !nativeInfo || nativeOurs || controlsShown) {
            return;
        }
        fileAgainQueued = true;
        setTimeout(function () {
            fileAgainQueued = false;
            if (nativeInfo && !nativeOurs && !controlsShown) {
                sendFilePosition();
            }
        }, 0);
    }

    function chapterMeta(m, c) {
        try {
            return new window.MediaMetadata({ title: c.Title, artist: m.artist, album: state.detail ? state.detail.Book.Title : m.album, artwork: m.artwork });
        } catch (e) {
            return null;
        }
    }

    // jellyfin-web's last data for the app's notification, with these changes.
    function nativeData(changes) {
        return Object.assign({}, nativeInfo, { action: 'timeupdate' }, changes);
    }

    // jellyfin-web's data for the file playing here again, at the position now (at its speed: fileAtSpeed).
    function sendFilePosition() {
        var a = audioEl(), i = fileIndexOf(playingId());
        if (a && playingId() === normId(nativeInfo.itemId)) {
            var pos = i >= 0 ? filePos(i) : hub.position() || 0;
            nativeUpdate.call(window.NativeShell, fileAtSpeed(nativeData({ position: Math.round(pos / (TICKS / 1000)), isPaused: !!a.paused })));
        }
    }

    // Writes the chapter into the media controls when it changed, the position jumped from where they would have moved
    // it, the speed changed or playback paused or went on; puts jellyfin-web's own back when they no longer show it.
    // force: jellyfin-web is writing them now (paused: what it says). Returns whether they show the chapter.
    function syncMediaControls(force, paused) {
        if (!sessionHooked() && !nativeUpdate) {
            return false;
        }
        var b = controlsChapters() && chapterInto();
        if (!b || !(b.c.DurationTicks > 0)) {
            if (controlsShown) {
                controlsShown = null;
                restoreMediaControls();
            }
            return false;
        }
        var r = rate(), p = paused == null ? !!state.paused : paused, s = controlsShown;
        if (!force && s && (!audioEl() || switching())) {
            return true; // between two files: left as they are until the next one plays (look waits for it)
        }
        var newChapter = !s || s.c !== b.c; // a book's details loaded again are new chapters too (an edit can rename them)
        if (!force && !newChapter && s.rate === r && s.paused === p && Math.abs(movedOn(s, s.at) - b.into) < JUMP_TICKS) {
            return true;
        }
        controlsShown = { c: b.c, pos: b.into, at: Date.now(), rate: r, paused: p };
        if (sessionHooked()) {
            var ms = navigator.mediaSession;
            if (newChapter && jellyfinMeta) {
                ms.metadata = jellyfinMeta; // written as the chapter's (the hooked setter)
            }
            try {
                ms.setPositionState({ duration: b.c.DurationTicks / TICKS, playbackRate: r, position: b.into / TICKS });
            } catch (e) { /* not supported, or a value the browser refuses */ }
        }
        if (nativeInfo) {
            var perMs = TICKS / 1000 * r; // listening time at the book's speed (see above)
            nativeSpeed = 1; // the chapter's figures are in listening time already
            nativeUpdate.call(window.NativeShell, nativeData({
                itemId: nativeInfo.itemId + '#' + b.c.Index + '@' + r,
                title: b.c.Title,
                album: state.detail.Book.Title,
                duration: Math.round(b.c.DurationTicks / perMs),
                position: Math.round(b.into / perMs),
                isPaused: p
            }));
            nativeOurs = true;
        }
        return true;
    }

    // jellyfin-web's own again: the file's position (the browser's from the element, the app's from it too) and title.
    // When the app plays something else, or nothing, jellyfin-web's own for it is on its way (or it hides the notification).
    function restoreMediaControls() {
        if (sessionHooked()) {
            var ms = navigator.mediaSession;
            try {
                ms.setPositionState(); // the element's own again
            } catch (e) { /* not supported */ }
            if (jellyfinMeta) {
                ms.metadata = jellyfinMeta;
            }
        }
        if (nativeInfo && nativeOurs) {
            sendFilePosition();
            nativeOurs = false;
        }
    }

    // ------------------------------------------------------------------ another device (Cast to device)
    //
    // While Jellyfin controls another device from here (Cast to device: a browser, or the Android app), DogEar on that
    // device plays the book as it does on its own: chapters, speed, voice boost, the sleep timer and its fade, credits
    // and up next. DogEar here is its remote: the player and the now-playing bar show what that device reports, and what
    // the listener presses here is sent to it to do. The two talk through Jellyfin's remote-control commands, session to
    // session through the server: SendKey, which jellyfin-web leaves alone, with Arguments naming DogEar's message (Abp),
    // who it is from and for (From, To) and its data (Json). A device that can't take SendKey (Chromecast, TV apps) or
    // never answers has no DogEar and keeps Jellyfin's own remote page. Only the signed-in user's own devices are
    // listened to.
    //
    // Messages go only when something changes: jellyfin-web takes every command it gets as the listener's input
    // (inputManager.notify), which puts its screensaver off, so messages on a timer would keep it away for good. The
    // remote says hello when Jellyfin starts controlling the device, and again only when Jellyfin shows a book playing
    // there that DogEar hasn't reported (a page reloaded there forgets its remotes), and when reports may have been lost:
    // once its page shows again or its connection is back (helloAgain). The playing device reports when the
    // book, pause, speed, voice boost or the sleep timer change or the position jumps (a seek), and after each action,
    // until the remote says bye (it answers a report with one if it no longer controls that device). In between, the
    // remote moves the position on at the book's speed, and Jellyfin's own session data for the device (its progress
    // reports to the server, about every 10 seconds) keeps that right, from file to file too.
    //
    // Several pages can share a session (browser tabs): each has an id (tab), and a remote follows one. Jellyfin's server
    // gives a message to one of them alone, whichever spoke to it last (WebSocketController.cs 12.4 lines 98-128), so that
    // page hands it to this browser's others (tellPages). Who acts on one for a single page is that page's to say, by what
    // the others answer (askPages).
    //
    // A device can control another and be controlled itself. What it is asked to play, it plays itself: passed on, a Play
    // between two devices that control each other never ended. Two may stay so: nothing is guessed about which control is the
    // newer, as the next book played settles it (playHere). Only when the listener surely picked this device on the one
    // controlled from here (takenByHand) does this one let go at once, for what plays there to move here.
    var JUMP_TICKS = 3 * TICKS;    // a position this far off where it was heading has jumped (a seek)
    var SESSION_SETTLE_MS = 3000;  // Jellyfin's session data this soon after a report or an action can be from before it
    var HELLO_WAIT_MS = 8000;      // a book playing there this long that DogEar hasn't reported: hello again
    var REMOTE_GONE_MS = 10000;    // Jellyfin's session data showing nothing playing there this long: it stopped
    var TAB = Math.random().toString(36).slice(2, 10);
    var remote = null;   // here, controlling another device (see watchRemote)
    var remoteTimer = null; // watchRemote's next run while it controls one, on a shown page
    var watchers = {};   // there, controlled from other devices: their session id -> {me: what they call this one}, new at each message
    var reported = { key: null, at: 0, owed: false }; // the report last sent to them, when, and one held back
    var observed = null; // the position at the last look, to see a jump
    var byeAt = {};      // devices told bye from here, or asked about, and when (see byeUnlessHeld)
    var asks = {};       // what this page has asked this browser's others and waits on, by its number (askPages)
    var autoCastDue = true; // jellyfin-web's auto cast, which runs at a page's load and a sign-in, may still pick its device
    var mySession = null; // this session's id, which a remote signs its messages with

    function hookRemote() {
        var c = client();
        if (c && !c.__abpRemote) {
            c.__abpRemote = onServerMessage(['GeneralCommand'], onRemoteMessage);
            var ws = sdkSocket(c);
            if (ws && typeof ws.onStatusChange === 'function') {
                ws.onStatusChange(function (status) {
                    if (status === 1) { // WebSocket.OPEN
                        safely('remote', reconnected);
                    }
                });
            }
            window.addEventListener('storage', onPagesMessage);
        }
    }

    // This device's connection to the server was down, on either end. A phone's goes as it is locked, and a page's as the
    // browser freezes it (Chromium, seen live): Jellyfin ends its session, a report to it gets a 404, and the playing device
    // forgets it (reportToWatchers).
    function reconnected() {
        helloAgain(true);
        reportToWatchers(true); // what changed here meanwhile may not have gone out
    }

    // To this browser's other pages, by a storage event, which every browser has (BroadcastChannel came to iOS with 15.4).
    // One that is frozen gets them all once it thaws.
    function tellPages(m) {
        store('remote.pages', JSON.stringify(m));
        store('remote.pages', null);
    }

    // From another page: a message the server gave to that page (msg, with a number when it asks who acts on it), a page's
    // bid for what this one asked (bid, tab), or its choice of the page that acts (act). By keys of their own, which pages
    // of an older DogEar know too: whether this page controls a device (byeUnlessHeld).
    function onPagesMessage(e) {
        if (e.key === 'abp.remote.ask' && e.newValue) {
            var p = signedIn() && remotePlayer(); // not remote: a hidden page keeps that one when it is signed out
            if (p && p.id === e.newValue) {
                store('remote.' + p.id, Date.now()); // an older DogEar goes by its time
            }
        }
        if (e.key !== 'abp.remote.pages' || !e.newValue) {
            return;
        }
        var m = JSON.parse(e.newValue);
        if (m.bid) {
            if (asks[m.n]) {
                asks[m.n](m.bid, m.tab);
            }
        } else if (!m.act || m.act === TAB) {
            var bid = onRemoteMessage(m.msg, m.act ? 'chosen' : 'passed');
            if (bid && m.n) {
                tellPages({ n: m.n, bid: bid, tab: TAB });
            }
        }
    }

    // Asks this browser's other pages who acts on msg, and gives the best bid and its page (0 when none bids): 4, the page
    // meant, at once; less, once all have had 0.8 s to answer. That a page is gone can't be told (a closed one says
    // nothing), so the one that asks goes by who answers, and it alone chooses: one that answers too late does nothing.
    function askPages(msg, then) {
        var n = TAB + Date.now() + Math.random(), best = 0, tab = null, timer = setTimeout(done, 800);
        asks[n] = function (bid, from) {
            if (bid > best) {
                best = bid;
                tab = from;
            }
            if (bid === 4) {
                done();
            }
        };
        tellPages({ n: n, msg: msg });

        function done() {
            clearTimeout(timer);
            delete asks[n];
            then(best, tab);
        }
    }

    // A device no longer controlled from here, whose reports go to all this browser's pages: told bye when none of them
    // says within a second that it controls it. At most once a minute; one that another page controls is asked about again
    // after 10 s.
    function byeUnlessHeld(id) {
        var forUser = knownUser, key = 'remote.' + id;
        byeAt[id] = Date.now();
        store(key, null);
        store('remote.ask', id);
        store('remote.ask', null); // so that the next ask is a change again
        setTimeout(function () {
            if ((remote && remote.id === id) || store(key)) {
                byeAt[id] -= 50000;
            } else if (knownUser === forUser) {
                byeAt[id] = Date.now();
                sendRemote(id, 'bye');
            }
        }, 1000);
    }

    // Another user signed in since start() last looked (each second, or at jellyfin-web's localusersignedin, which comes
    // after its own work): forgotten now, so no Cast message goes or is taken for the last one meanwhile.
    function userChanged() {
        var c = client(), uid = knownUser && c && typeof c.getCurrentUserId === 'function' && safely('start', function () { return normId(c.getCurrentUserId()); });
        if (uid && uid !== knownUser) {
            safely('start', start);
            return true;
        }
    }

    // how: 'given' to this page by the server, or by another page here (onPagesMessage): 'passed' on to them all, or
    // 'chosen', for this page to act on. Gives this page's bid for one it doesn't act on. The page it was given to asks the
    // others about one for another page, or for another user than the one signed in there.
    function onRemoteMessage(msg, how) {
        var cmd = msg && msg.Data, args = cmd && cmd.Arguments, op = args && args.Abp, data = null, bid = 0;
        if (!op || cmd.Name !== 'SendKey' || !args.From) {
            return 0;
        }
        try {
            data = JSON.parse(args.Json || '{}');
        } catch (e) { /* not DogEar's */ }
        if (!data || typeof data !== 'object') {
            return 0;
        }
        how = how || 'given';
        var mine = !userChanged() && normId(cmd.ControllingUserId) === knownUser;
        var other = how === 'given' && op !== 'state' && (!mine || (data.tab && data.tab !== TAB));
        if (how === 'given' && !other) {
            tellPages({ msg: msg });
        }
        if (mine) {
            if (op === 'state') {
                fromRemote(args.From, data, how);
            } else {
                bid = remoteOp(args.From, args.To, op, data, how);
            }
        }
        if (other) {
            askPages(msg, function (best, tab) {
                if (best > bid) {
                    tellPages({ act: tab, msg: msg });
                } else {
                    onRemoteMessage(msg, 'chosen');
                }
            });
        }
        return bid;
    }

    // A message for DogEar on another session, signed with this session's id, or on the playing device with the id the
    // remote knows it by (from). Resolves to 'sent', 'failed', or 'gone' (the server has no such session).
    function sendRemote(to, op, data, from) {
        var c = client();
        if (!c || !to || !signedIn() || userChanged()) {
            return Promise.resolve('failed'); // signed out: no token to send it with (and Jellyfin ends the session)
        }
        return (from ? Promise.resolve(from) : ownSessionId()).then(function (me) {
            if (!me) {
                return 'failed';
            }
            return c.sendCommand(to, { Name: 'SendKey', Arguments: { Abp: op, From: me, To: to, Json: JSON.stringify(data || {}) } }).then(function () {
                return 'sent';
            });
        }).catch(function (e) {
            diag('remote: not sent', { op: op, e: String((e && (e.status || e.message)) || e) });
            return e && e.status === 404 ? 'gone' : 'failed';
        });
    }

    function ownSessionId() {
        var c = client(), forUser = knownUser;
        if (mySession || !c || typeof c.getSessions !== 'function' || typeof c.deviceId !== 'function') {
            return Promise.resolve(mySession);
        }
        return request(function () { return c.getSessions({ DeviceId: c.deviceId() }); }).then(function (list) {
            // This user's: an admin is given every user's session on this device (SessionManager.cs 12.4 lines
            // 2154-2158), and an answer for the last user (signed out since) isn't kept.
            var mine = (Array.isArray(list) ? list : []).filter(function (s) { return normId(s.UserId) === forUser; })[0];
            if (knownUser !== forUser) {
                return null;
            }
            return (mySession = mine ? mine.Id : null);
        }, function () {
            return null;
        });
    }

    // A position, moved on at its speed since it was taken; held there while the clock is behind that time (set back
    // since), which would otherwise move it back. The next report, or Jellyfin's session data, puts it right.
    function movedOn(r, since) {
        return (r.pos || 0) + (r.paused ? 0 : Math.max(0, Date.now() - since) * (TICKS / 1000) * (r.rate || 1));
    }

    // ---- on the playing device

    // A remote's message (how, and the bid it gives: see onRemoteMessage): every page here listens to that remote from then
    // on (until its bye). One for no page in particular (a hello) is answered by each with a book, and by the page it was
    // given to. One for a page that is gone (closed, or loaded again since) goes to the one a book plays in, else one with a
    // paused book, else the one it was given to, or any of this user's when another is signed in there. The remote follows that one from then on.
    function remoteOp(from, me, op, d, how) {
        var mine = d.tab === TAB, active = activity(remoteReport());
        if (op === 'bye') {
            delete watchers[from];
            return 0;
        }
        watchers[from] = { me: me };
        if (op === 'hello' && remote && remote.id === from) {
            if (d.picked !== false) { // an older DogEar doesn't say, and says hello mostly as it is picked
                playHere();
            } else if (!remote.last) {
                remote.helloDue = Date.now(); // it has DogEar after all: this page's hello came before that, or was lost
            }
        }
        if (how === 'chosen' || (how === 'given' && (mine || !d.tab)) || (!d.tab && active)) {
            act();
            return 0;
        }
        return mine ? 4 : active + 1; // one with no book too: the page asking may be another user's

        // For a page that is gone, only a Play is still done: anything else was meant for the book there.
        function act() {
            var gone = d.tab && !mine;
            if (gone) {
                tellRemote(from, { gone: d.tab });
            }
            if (!gone || op === 'play') {
                doForRemote(from, op, d);
            }
        }
    }

    // What a page does, by its report: a book playing there goes before one paused, and that before none.
    function activity(r) {
        return !r || !r.book ? 0 : r.paused ? 1 : 2;
    }

    // Jellyfin plays on this device again, whatever it controls from here.
    function playHere() {
        var pm = localPlayer();
        if (!playingHere() && typeof pm.setDefaultPlayerActive === 'function') {
            pm.setDefaultPlayerActive();
            watchRemote(); // playerchange has it run already, unless another listener threw before it
        }
    }

    // Actions are for one book: one meant for another (it changed meanwhile) is answered with a report at once.
    function doForRemote(from, op, d) {
        var n = Number(d.n), at = Date.now(), b = state.detail;
        var mine = op === 'play' || (op !== 'hello' && state.playing && b && playingHere() && normId(d.book) === normId(b.Book.Id));
        if (op === 'play') {
            playHere();
            playBook(String(d.book || ''), d.opts && typeof d.opts === 'object' ? d.opts : {});
        } else if (mine) {
            switch (op) {
                case 'seek': if (isFinite(n)) { seekBook(n); } break;
                case 'skip': if (isFinite(n)) { skip(n); } break;
                case 'chapter': if (isFinite(n)) { goTo({ chapterIndex: n, file: d.file, pos: Number(d.at) || 0 }, d.pressed === true && 'pressed'); } break;
                case 'next': nextChapter(); break;
                // Which of the two (its own Pause can cross the remote's); an older DogEar's message doesn't say.
                case 'playpause': togglePlay(d.paused); break;
                case 'stop': stop(); break;
                case 'speed': if (n > 0) { setRate(n); } break;
                case 'boost':
                    applyBoost(!!d.on, false); // only on a sound path Jellyfin built: a new one would start silent without a tap
                    render();
                    break;
                case 'sleep': setSleep(String(d.option)); break;
                case 'sleepmore': extendSleep(); break;
            }
        }
        // An action once it has taken effect (a seek, a new book), unless a report has gone since (the player's own
        // events send one); a hello, or an action that doesn't apply, straight away.
        setTimeout(function () { reportToWatchers(!mine || reported.at < at); }, mine ? 400 : 0);
    }

    // Whether voice boost can be switched on this device from elsewhere: once its sound path is built (from a tap here).
    function boostSwitchable() {
        return boostSupported() && hub.contextState() !== 'none';
    }

    // A start here was refused: every remote is told why, where the book is, and whether it has changed since. Whoever
    // asked for it: a start can come long after the press that led to it (a Play after a long pause, the next book at the
    // end of one), or with no press at all, and a remote's listener waits for what plays here.
    function tellRefused(bookId, error, changed) {
        if (userChanged() || !playingHere()) {
            return; // the last user's remotes, or a start meant for a third device (a Chromecast)
        }
        Object.keys(watchers).forEach(function (id) {
            tellRemote(id, { refused: { error: error, changed: changed, book: bookId } });
        });
    }

    // A report to one remote alone, with more to say (extra).
    function tellRemote(id, extra) {
        var r = Object.assign(remoteReport(), extra);
        if (r.book) {
            reported.key = reported.key || 'told'; // so that it is told too when that book goes (reportToWatchers)
        }
        sendRemote(id, 'state', r, watchers[id].me);
    }

    // What the playing device tells its remotes: which page it is, the book, the position in it (where a seek goes, from
    // the moment it is asked: the player knows), pause, speed, voice boost and the sleep timer.
    function remoteReport() {
        var d = state.detail;
        if (!state.playing || !d || !playingHere()) {
            return { tab: TAB, book: null };
        }
        return {
            tab: TAB, book: d.Book.Id, pos: Math.max(0, Math.floor(bookPos())), paused: !!state.paused, rate: rate(),
            boost: boostOn(), boostOk: boostSwitchable(), sleep: sleepReport(sleep)
        };
    }

    // After each look at the player: to every remote, when something changed, or the position isn't where the last look
    // had it heading (a seek; a new file isn't a change), or forced (an action). While a book switches the old file is
    // still loaded: the report waits until it has.
    function reportToWatchers(force) {
        var ids = Object.keys(watchers);
        if (!ids.length || userChanged()) {
            reported.key = null; // what the last of them was told says nothing of what the next one knows
            return;
        }
        if (switching()) {
            reported.owed = reported.owed || !!force;
            return;
        }
        var now = Date.now(), r = remoteReport(), sl = r.sleep, was = observed;
        observed = r.book ? { book: r.book, pos: r.pos, paused: r.paused, rate: r.rate, at: now } : null;
        var key = JSON.stringify([r.book, r.paused, r.rate, r.boost, r.boostOk, sl && sl.mode, sl && sl.paused,
            sl && sl.mode === 'time' ? Math.round((sl.paused ? sl.left : now + sl.left) / 2000) : 0]);
        var jumped = !!(was && r.book === was.book && Math.abs(r.pos - movedOn(was, was.at)) > JUMP_TICKS);
        if (!force && !reported.owed && !jumped && (key === reported.key || (!r.book && !reported.key))) {
            return; // nor has a page with no book, which never told of one, anything to take back
        }
        reported = { key: key, at: now, owed: false };
        ids.forEach(function (id) {
            var w = watchers[id];
            sendRemote(id, 'state', r, w.me).then(function (s) {
                if (s === 'gone' && watchers[id] === w) { // it may have said hello again since, on a new connection
                    delete watchers[id];
                }
            });
        });
    }

    // ---- on the remote

    // The device Jellyfin controls from here when it is another session that takes SendKey (web sessions and the Android
    // app list it; Chromecast and TV apps don't, and never answer): its session id and name.
    function remotePlayer() {
        var pm = localPlayer();
        if (playingHere() || typeof pm.getPlayerInfo !== 'function') {
            return null;
        }
        var info = pm.getPlayerInfo();
        var reachable = info && info.id && (info.supportedCommands || []).indexOf('SendKey') >= 0;
        return reachable ? { id: String(info.id), name: info.deviceName || info.name || '' } : null;
    }

    // DogEar's state follows a book playing on the device Jellyfin controls from here.
    function remoteOn() {
        return !!(remote && remote.last && remote.last.book && detailIs(remote.last.book));
    }

    // Jellyfin controls another device from here, and DogEar there answers (whether or not a book plays there).
    function remoteDogEar() {
        return !!(remote && remote.last);
    }

    // The player DogEar's state follows: this device's, or the one controlled from here while DogEar there reports.
    function followsPlayer() {
        return playingHere() || remoteOn();
    }

    // At Jellyfin's change of player (playerchange), once the settings come and each second of a shown page: follows
    // Jellyfin's choice of device (hello to DogEar on a new one), shows the book playing there (on a shown page), keeps
    // its position by Jellyfin's session data and a credits pick by it. While it controls a device it runs each second
    // on a shown page, on a timer of its own (a run that throws doesn't end it), and on a hidden one as Jellyfin's data
    // on that device changes (hookSessionPlayer). Signed out (Jellyfin keeps its choice of device then), it lets the
    // device go. changed: run by playerchange.
    function watchRemote(changed) {
        try {
            followRemote(changed);
        } finally {
            clearTimeout(remoteTimer); // this run's own, or one set by a run within this one
            if (remote && !document.hidden) {
                remoteTimer = setTimeout(watchRemote, 1000);
            }
        }
    }

    function followRemote(changed) {
        var p = signedIn() ? remotePlayer() : null, now = Date.now();
        if (remote && (!p || p.id !== remote.id)) {
            leaveRemote();
        }
        if (!p) {
            return;
        }
        if (!remote) {
            remote = { id: p.id, name: p.name, picked: takenByHand(p.id, changed), tab: null, last: null, got: 0, sleepAt: 0, helloDue: now, helloFor: null, asked: null,
                session: null, sessionAt: now, tries: 0, dialedAt: 0, item: null, itemAt: now, checked: null, sawItem: false, loading: null, failedAt: 0 };
            hookSessionPlayer(currentPlayer(localPlayer()));
        }
        remote.name = p.name || remote.name;
        // Nothing of that device comes without this one's connection, and the SDK waits longer before each try, up to 5 min.
        if (!connectionOpen() && elapsed(remote.dialedAt) > 10000) {
            remote.dialedAt = now;
            redial();
        }
        // Only over an open connection: no answer comes without one.
        if (remote.helloDue && now >= remote.helloDue && connectionOpen()) {
            remote.helloDue = remote.tries > 1 ? now + 3000 : 0;
            remote.tries--;
            hello(remote, remote.tab);
        }
        if (!remote) {
            return; // another user signed in, seen as that hello went out (userChanged)
        }
        followSession(now);
        if (remote.last && remote.last.book && !remoteOn() && !remote.loading && elapsed(remote.failedAt) > 5000) {
            showRemoteBook(); // its book didn't load: again
        }
        if (remoteOn()) {
            syncRemotePause();
            creditsPick(state.detail);
            if (document.hidden) {
                return; // nothing to redraw until it shows (onVisibility runs this again then)
            }
            var page = topScreen();
            if (page && (page.kind === 'player' || (page.kind === 'book' && page.detail && page.detail.Book.Id === state.detail.Book.Id))) {
                safely('player', render); // the time on the open player, the chapter playing on the book's page
            }
            safely('bar', function () { paintBar(true); }); // each redraw apart: one that throws leaves the next
            safely('shake', updateShake);
        }
    }

    // Jellyfin's session player tells each change in the server's data on the device controlled, about every 10 s while
    // something plays there (sessionPlayer/plugin.js 12.4 lines 143-171): what a hidden page follows it by.
    function hookSessionPlayer(player) {
        if (player.__abpRemote) {
            return;
        }
        player.__abpRemote = true;
        onEvents(player, ['statechange', 'timeupdate', 'pause', 'unpause'], function () {
            if (remote && document.hidden) {
                watchRemote();
            }
        });
    }

    // Whether the listener picked this device just now, at Jellyfin's change of player (changed). Its "auto cast" keeps the
    // last one and picks it again as the page loads and at each sign-in (autocast.js 12.4), at the same change: the first
    // time since, that device counts as auto cast's choice. A pick taken for that only leaves both devices their control.
    function takenByHand(id, changed) {
        if (autoCastDue && safely('remote', function () { return window.localStorage.getItem('autocastPlayerId'); }) === id) {
            autoCastDue = false;
            return false;
        }
        return !!changed;
    }

    // tab: the page followed there, to hear when it is gone. That the device was picked just now is said once: in the first
    // hello that could be sent.
    function hello(to, tab) {
        sendRemote(to.id, 'hello', { picked: to.picked, tab: tab }).then(function (s) {
            to.picked = to.picked && s === 'failed';
            if (s === 'failed' && !to.last) {
                to.helloDue = Date.now() + 10000; // this session's id not known yet, or the connection down: again
            }
        });
    }

    // Reports of the controlled device may have been lost: hello again, up to three times until it answers (the server can
    // still be taking the connection up again). Once to one that never has, only when the connection was lost: its first answer
    // may have gone with it, but most have no DogEar.
    function helloAgain(lost) {
        if (!remote) {
            return;
        }
        if (remote.last || lost) {
            remote.helloDue = Date.now();
            remote.tries = remote.last ? 3 : 1;
        }
        watchRemote();
    }

    // Jellyfin's own data on the controlled device (the session player's state, as the server last sent it): the file
    // playing there, its position and pause, and when the device last reported them. Between the device's reports
    // Jellyfin 12's server moves the position on itself, at normal speed in whole seconds: only a new report (its time,
    // LastPlaybackCheckIn) is news; without that time, any new position is. Right after a switch the session player
    // still holds the last device's data, until the server's next report (sessionPlayer/plugin.js 12.4 lines 156-168,
    // 303-305): another session's data is none.
    function remoteSession() {
        var pm = localPlayer(), player = pm && currentPlayer(pm), s = null;
        try {
            s = player && typeof player.getPlayerState === 'function' ? player.getPlayerState() : null;
        } catch (e) { /* none yet */ }
        var item = s && s.NowPlayingItem, ps = (s && s.PlayState) || {};
        if (!item || !item.Id || (s.Id && normId(s.Id) !== normId(remote.id))) {
            return null;
        }
        var r = { item: normId(item.Id), pos: ps.PositionTicks || 0, paused: !!ps.IsPaused };
        r.key = [r.item, s.LastPlaybackCheckIn || r.pos, r.paused].join();
        return r;
    }

    // Each report in Jellyfin's session data, once settled after a report or an action here, puts the shown position and
    // pause right when they are off (a file of the book playing there tells where in the book it is). A book playing
    // there that DogEar hasn't reported: hello again, once for each file (to a device that has never answered, and so
    // most likely has no DogEar, only for another book than the last one asked about). Nothing playing there for a while:
    // it stopped (its page closed or reloaded before DogEar there could say).
    function followSession(now) {
        var s = remoteSession(), key = s ? s.key : '';
        var changed = key !== remote.session, settled = waited(remote, 'got') > SESSION_SETTLE_MS;
        if (changed) {
            remote.session = key;
            remote.sessionAt = now;
        }
        if ((s && s.item) !== remote.item) {
            remote.item = s && s.item;
            remote.itemAt = now;
            remote.checked = null;
        }
        remote.sawItem = remote.sawItem || !!s;
        var i = s && remoteOn() ? fileIndexOf(s.item) : -1;
        if (i >= 0) {
            remote.helloFor = null; // the book shown is the one playing there
            var r = remote.last, t = fileStart(i) + s.pos;
            if (changed && settled && (Math.abs(t - movedOn(r, remote.got)) > JUMP_TICKS || s.paused !== !!r.paused)) {
                remote.last = Object.assign({}, r, { pos: t, paused: s.paused });
                remote.got = now;
            }
        } else if (s) {
            if (remote.checked !== s.item && elapsed(remote.itemAt) >= HELLO_WAIT_MS) {
                var to = remote;
                to.checked = s.item;
                resolveItem(s.item).then(function (book) {
                    var b = book && normId(book);
                    if (b && remote === to && (to.last ? normId(to.last.book) : to.helloFor) !== b) {
                        to.helloFor = b;
                        hello(to);
                    }
                    return book;
                }).catch(function () { return null; }).then(function (book) {
                    if (book === null && to.checked === s.item) { // not known: the request failed
                        to.checked = null;
                        to.itemAt = Date.now(); // asked again as long from now
                    }
                });
            }
        } else if (remoteOn() && remote.sawItem && waited(remote, 'sessionAt') >= REMOTE_GONE_MS && settled) {
            fromRemote(remote.id, { tab: remote.tab, book: null });
        }
    }

    // quiet: no bye (another user signed in: forgetUser).
    function leaveRemote(quiet) {
        var id = remote.id;
        remote = null;
        clearTimeout(remoteTimer);
        remoteStopped();
        if (!quiet) {
            byeUnlessHeld(id);
        }
    }

    // No longer showing the controlled device's book: nothing plays there, another book does, or it's no longer
    // controlled from here.
    function remoteStopped() {
        if (state.playing && !state.itemId) {
            state.playing = false;
            state.paused = true;
            listenForShake(false);
            render();
        }
    }

    // ---- the controlled device's reports and commands

    // A report. how: 'given' to this page, 'passed' on by the one it was given to, or none, what Jellyfin's session data
    // says. From the device controlled here: shown, if it is from the page followed there, or another page there with a
    // book while that one has none, or that plays while that one is paused, or that says that one is gone, or whose book is
    // the one Jellyfin shows playing there. From a device no longer controlled from here (a page here that did closed or
    // reloaded): told bye, at most once a minute, unless another page here controls it.
    function fromRemote(from, r, how) {
        if (!remote || from !== remote.id) {
            if (how === 'given' && elapsed(byeAt[from] || 0) > 60000) {
                byeUnlessHeld(from);
            }
            return;
        }
        if (how) { // from the device itself
            remote.helloDue = 0; // answered
        }
        if (r.refused) {
            if (remote.asked && remote.asked.book === normId(r.refused.book)) {
                remote.asked = null; // told now, not by playBook 15 s after the press
            }
            toast(refusalText(r.refused.error, remote.name || 'the other device'));
            if (r.refused.changed) {
                bookChanged(r.refused.book); // as this page loaded it, the same tap would fail again
            }
        }
        var shownThere = r.book && normId(r.book) === remote.helloFor; // Jellyfin shows it playing there (followSession)
        if (remote.tab && r.tab !== remote.tab && r.gone !== remote.tab && !shownThere && activity(r) <= activity(remote.last)) {
            return;
        }
        remote.tab = r.tab || remote.tab;
        remote.last = r;
        remote.got = remote.sleepAt = Date.now(); // the time of its position, and of its sleep timer's time left
        if (!r.book || shownThere) {
            remote.helloFor = null; // not at another book's: the page followed can answer before the one that book plays in
        }
        if (remoteOn()) {
            showRemote();
            return;
        }
        remoteStopped(); // at once, while another book loads
        if (r.book) {
            showRemoteBook();
        }
    }

    function showRemote() {
        state.playing = true;
        state.itemId = null;
        state.resolving = null; // a look-up of a file here goes nowhere: the book shown is the other device's
        syncRemotePause();
        render();
    }

    // Another book there than the one here: loaded, then shown (watchRemote tries again if it doesn't load).
    function showRemoteBook() {
        var to = remote, id = String(to.last.book);
        if (to.loading === id) {
            return;
        }
        to.loading = id;
        loadDetail(id).then(function (d) {
            to.loading = null;
            if (remote === to && to.last && String(to.last.book) === id) {
                showDetail(d);
                state.pickedBook = null;
                showRemote();
            }
        }, function () {
            to.loading = null;
            to.failedAt = Date.now();
        });
    }

    // Whether the book followed there is paused, as its last report (or Jellyfin's session data) says: look doesn't
    // watch a player there. Where it is there, place reads at each moment.
    function syncRemotePause() {
        if (remoteOn()) {
            state.paused = !!remote.last.paused;
        }
    }

    // An action for the controlled device, on the book playing there; false when none is shown here (a word if nothing
    // plays there; another book is loading otherwise). What it will report is shown at once (changes: the report's
    // fields as they will be); its report after the action confirms or corrects that, and it's taken back if the action
    // couldn't be sent.
    function remoteDo(op, data, changes) {
        var to = remote, name = to.name || 'the other device';
        if (!remoteOn()) {
            if (!to.last.book) {
                toast('Nothing is playing on ' + name);
            }
            return false;
        }
        var before = to.last, got = to.got, sleepAt = to.sleepAt, shown = null;
        if (changes) {
            shown = to.last = Object.assign({}, before, { pos: bookPos() }, changes);
            to.got = Date.now();
            to.sleepAt = 'sleep' in changes ? to.got : sleepAt;
            syncRemotePause();
            render();
        }
        sendRemote(to.id, op, Object.assign({ tab: to.tab, book: state.detail.Book.Id }, data)).then(function (s) {
            if (s === 'sent') {
                return;
            }
            if (remote === to) {
                toast('Couldn\'t reach ' + name);
            }
            if (shown && remote === to && to.last === shown) {
                to.last = before;
                to.got = got;
                to.sleepAt = sleepAt;
                syncRemotePause();
                render();
            }
        });
        return true;
    }

    // The sleep timer to show: this device's, or the controlled device's as it last reported it.
    function shownSleep() {
        if (!remoteDogEar()) {
            return sleep;
        }
        var s = remoteOn() && remote.last.sleep;
        if (!s) {
            return null;
        }
        if (s.mode === 'chapter') {
            return { mode: 'chapter' };
        }
        return s.paused ? { mode: 'time', left: s.left, pausedAt: remote.sleepAt } : { mode: 'time', endAt: remote.sleepAt + s.left };
    }

    // Whether voice boost is offered: where the book plays can switch it.
    function boostShown() {
        return remoteOn() ? !!(remote.last.boostOk || remote.last.boost) : boostSupported();
    }

    // Book here, or another device's book and whether boost is offered there, and Jellyfin's layout (Settings > Display;
    // a phone's player has markup of its own): a change rebuilds the player.
    function playerMode() {
        return (isMobileLayout() ? 'mobile:' : '') + (remoteOn() ? 'remote:' + remote.name + ':' + boostShown() : 'here');
    }

    // ================================================================== UI: built from Jellyfin's own parts
    //
    // Every plugin screen uses the markup and classes of the Jellyfin screen it stands in for: the home rows and
    // cards, the item detail page, the library page, the Now Playing page, Jellyfin's lists, menus (action sheets),
    // dialogs and toasts. So the screens look like the rest of Jellyfin, follow the user's theme and layout
    // (desktop, mobile, TV) and change along with Jellyfin. jellyfin-web loads some of those styles only when its own
    // screens first need them; jellyfin-fallback.css holds copies for the moments before they're loaded, placed where
    // Jellyfin's own copies would sit in <head> (see loadStyles), so Jellyfin's newer rules win once they arrive.
    //
    // Plugin pages are shown in Jellyfin's content area in place of the current page. Like Jellyfin's own dialogs they
    // get a history entry at the same URL, so Back (browser, mouse, Android) closes them, and Back/Forward bring them
    // back. Jellyfin's own audiobook routes (the library, book and folder pages, and Now Playing while a book plays)
    // are taken over in place: the plugin page simply covers Jellyfin's.

    // ------------------------------------------------------------------ Jellyfin's parts: translations, icons, layout, toasts

    // Jellyfin's own translation where it has the same words (so menus read the same in any language), else English.
    function L(key, fallback, arg) {
        var g = jellyfin('globalize');
        if (g && typeof g.translate === 'function') {
            try {
                var s = arg === undefined ? g.translate(key) : g.translate(key, arg);
                if (s && s !== key) {
                    return s;
                }
            } catch (e) { /* not ready yet */ }
        }
        return arg === undefined ? fallback : fallback.replace('{0}', arg);
    }

    function icon(name, cls) {
        return '<span class="material-icons ' + (cls ? cls + ' ' : '') + name + '" aria-hidden="true"></span>';
    }

    function isMobileLayout() {
        return document.documentElement.classList.contains('layout-mobile');
    }

    function isTvLayout() {
        return document.documentElement.classList.contains('layout-tv');
    }

    // The first match that isn't in a page Jellyfin keeps hidden (viewContainer.js 12.4, beforeAnimate and
    // afterAnimate, 169 and 177: every page but the one showing gets 'hide'), nor in a tab that isn't showing. It asks
    // the browser for no layout (offsetParent and getClientRects would have it lay the page out first), so it is cheap
    // enough for every DOM change and timer tick.
    function shown(selector) {
        var list = document.querySelectorAll(selector);
        for (var i = 0; i < list.length; i++) {
            if (isShown(list[i])) {
                return list[i];
            }
        }
        return null;
    }

    function isShown(node) {
        return !node.closest('.hide, .pageTabContent:not(.is-active)');
    }

    function isHome() {
        return /^#\/(home|home\.html)?(\?|$)/i.test(location.hash) || location.hash === '' || location.hash === '#/';
    }

    function serverId() {
        var c = client();
        return (c && c.serverId && c.serverId()) || '';
    }

    // Jellyfin's toast when the player's hand-over brought it, else the same markup.
    function toast(text) {
        var native = jellyfin('toast');
        if (typeof native === 'function') {
            try {
                native(text);
                return;
            } catch (e) { /* fall through */ }
        }
        var box = document.querySelector('.abp-toasts');
        if (!box) {
            box = el('<div class="toastContainer abp-toasts"></div>');
            document.body.appendChild(box);
        }
        var t = el('<div class="toast abp-toast">' + esc(text) + '</div>');
        box.appendChild(t);
        setTimeout(function () { t.classList.add('toastVisible'); }, 30);
        setTimeout(function () {
            t.classList.add('toastHide');
            setTimeout(function () { t.remove(); }, 300);
        }, 3300);
    }

    function spinner(on) {
        var l = jellyfin('loading');
        if (l) {
            try {
                if (on) {
                    l.show();
                } else {
                    l.hide();
                }
            } catch (e) { /* no spinner */ }
        }
    }

    // ------------------------------------------------------------------ shared UI helpers: a series' books, buttons

    // A series, by its author when there is one.
    function seriesQuery(series, author) {
        return author ? { series: series, author: author } : { series: series };
    }

    // Reading order: by series number (unnumbered last), then by title.
    function inSeriesOrder(a, b) {
        var ai = a.SeriesIndex == null ? 1e9 : a.SeriesIndex, bi = b.SeriesIndex == null ? 1e9 : b.SeriesIndex;
        return ai - bi || compareTitles(a.Title, b.Title);
    }

    function sortSeries(books) {
        return books.sort(inSeriesOrder);
    }

    // Books of the series that aren't in the library (from Audible; needs one book matched to Audible).
    function missingBooks(s, series, author) {
        laterPart(s, 'Series/Missing', seriesQuery(series, author), '.abp-missing', function (box, list) {
            box.innerHTML = !list.length ? '' : listSection('Not in your library', list.map(function (m) {
                return listRowHtml({
                    cls: 'abp-missing-row',
                    lead: esc(m.Sequence),
                    title: '<bdi>' + esc(m.Title) + '</bdi>' + (m.IsNew ? '<span class="abp-new-badge">New</span>' : ''),
                    secondary: m.Upcoming ? 'Coming soon' : '',
                    aside: m.Year || ''
                });
            }).join(''), 'abp-missing-list');
        }); // no Audible match or offline: nothing shown
    }

    // A part of a page (selector) filled by a request of its own, asked for at each draw of an answer to the page's
    // (loadScreen draws the copy kept before it has asked), and again when it fails (askFailed). What it last showed
    // (s.later) is drawn with the page: drawn again, or reopened by Back (openScreen), the page is as long as it was, and
    // its place still fits. An answer is drawn when it differs, in the page's latest draw, while that asks the same and
    // no newer answer has come (newestLoad), and for the user who asked (forgetUser gives the page a new s.later).
    function laterPart(s, path, query, selector, draw) {
        var later = s.later, key = path + JSON.stringify(query), box = s.el.querySelector(selector), shown;
        var part = s.parts[path] = s.parts[path] || {}; // counts its loads, apart from the page's own
        part.key = key;
        part.show = function (answer) {
            if (box.isConnected && answer !== shown) {
                shown = later[key] = answer;
                redraw(s.el, function () {
                    var fresh = box.cloneNode(false); // draw adds listeners to it
                    box.replaceWith(fresh);
                    box = fresh;
                    draw(box, JSON.parse(answer));
                });
            }
        };
        if (later[key]) {
            part.show(later[key]);
        }
        part.refresh = function () {
            newestLoad(part, api.get(path, query)).then(function (answer) {
                if (later === s.later && part.key === key) {
                    part.show(JSON.stringify(answer || []));
                }
            }, function () {});
        };
        if (s.loads) {
            part.refresh();
        }
    }

    function detailButton(act, iconName, title, cls, iconCls) {
        return '<button type="button" class="button-flat detailButton emby-button ' + (cls || '') + '" data-act="' + act + '" title="' + esc(title) + '">' +
            '<div class="detailButton-content">' + icon(iconName, 'detailButton-icon' + (iconCls ? ' ' + iconCls : '')) + '</div></button>';
    }

    function combineTitle(book) {
        return book.FileCount > 1 ? 'Combine or convert' : 'Convert format';
    }

    // Where the book is, to send to the server: the file, and whole ticks into it. On a device that controls another
    // the place is worked out from that device's last report and its speed (movedOn), and at a speed that isn't exact
    // in binary (1.1x, 1.2x...) it often has a fraction; the server's ticks are whole numbers (long), and it refuses
    // a bookmark or a chapter with one (400).
    function placeToSend() {
        var at = place();
        return { file: at.file, pos: Math.floor(at.pos) };
    }

    // What a node of DogEar's markup is, as a selector: the data attributes its cards, rows and buttons are keyed with.
    // For finding the same thing again after its markup was drawn again (the focus put back: keepRowPlace, refocus). A
    // name from a tag can hold a line break, which a selector takes only escaped.
    function keyOf(node) {
        return ['data-book', 'data-series', 'data-chapter', 'data-bm', 'data-bm-del', 'data-card-act', 'data-act', 'data-chapter-menu', 'data-mark', 'data-scroll', 'data-group', 'data-open-book'].map(function (a) {
            return node.hasAttribute(a) ? '[' + a + '="' + node.getAttribute(a).replace(/["\\\x00-\x1f]/g, function (c) { return '\\' + c.charCodeAt(0).toString(16) + ' '; }) + '"]' : '';
        }).join('');
    }

    // Why the server refused, in its own words, or '': Jellyfin's ApiClient and api.upload fail with the response, and
    // DogEar's server answers a refusal with a sentence for the listener ("The chapters changed while these were edited
    // ...: reload the book and edit them again", "Send a JPEG, PNG, GIF or WebP image"): as a JSON string, as text, or
    // as the Message of a JSON object (a refused Combine). DogEar's refusals are 4xx, 500 for edits it couldn't write
    // to disk, and 503 while it holds its work or can't read the libraries (R4: DogEarControllerBase, a change under
    // way), that one always as its { Message }. Not shown: an answer with another status (a proxy's "error code:
    // 502"), a 503 in any other form (a proxy's), any other answer that isn't a sentence (a validation error's JSON, a
    // proxy's HTML page), and Jellyfin's own text for any failed request (jellyfin-server 12.4 ExceptionMiddleware.cs
    // 96-98).
    function reasonOf(err) {
        var status = err && err.status, read = '', own = status >= 400 && status <= 500, held = status === 503;
        try {
            read = own || held ? err.text() : '';
        } catch (e) { /* no response, or read already */ }
        return Promise.resolve(read).then(function (text) {
            text = String(text || '').trim();
            try {
                var sent = JSON.parse(text);
                if (sent && sent.Message) {
                    return String(sent.Message); // DogEar's own words, whatever their length (a path in them)
                }
                text = typeof sent === 'string' ? sent : ''; // any other JSON (true, a number, a list) says nothing
            } catch (e) { /* plain text */ }
            // A held answer (503) counts only as its Message, above.
            return !own || text.length > 300 || /^[{[<]|^Error processing request/.test(text) ? '' : text;
        }, function () { return ''; });
    }

    // A failure's toast: the server's reason when it gave one, else the page's own words; with after, the page's
    // words and then the reason.
    function toastWhy(err, words, after) {
        return reasonOf(err).then(function (why) { toast(after ? words + (why ? ': ' + why : '') : why || words); });
    }

    // ------------------------------------------------------------------ history: pages and dialogs

    var screens = [];       // open plugin pages, bottom to top: {key, kind, arg, el, bound, entry}
    var dialogs = [];       // open dialogs and menus, bottom to top
    var closedKeys = {};    // pages closed while their history entry stayed behind: never reopened by Back/Forward
    var itemSeq = 0;
    var pageHref = location.href;   // the page the open plugin pages belong to
    var nativeScroll = 0;   // where Jellyfin's page under them was
    var nativeFocus = null; // and, in the TV layout, what had the focus there (noteFocus)
    // Where a closed page was, by its key, for Back/Forward: {y, focus, later (loadScreen, laterPart), view (openScreen), under and
    // underFocus (nativeScroll and nativeFocus then)}. The newest 50: a page can stay open for days, and each book of a
    // series keeps that series' list (later).
    var places = {}, PLACES = 50;
    var nativePushState = window.history.pushState, nativeReplaceState = window.history.replaceState;

    function newKey(prefix) {
        return prefix + Date.now().toString(36) + (++itemSeq);
    }

    // The key of a page that stands in for a route: its history entry's, so that Back and Forward find where it was
    // (places), and a link to the same address opens it anew. jellyfin-web's router keeps one in each entry it makes
    // (@remix-run/router 1.23.3, router.cjs.js 362-368), which the entries of DogEar's pages over it copy (pushEntry).
    // An entry made by a plain link has none: marked here.
    function routeKey() {
        var st = window.history.state || {}, key = st.key || (st.usr && st.usr.abpRoute);
        if (!key) {
            key = newKey('e');
            try {
                // idx: null, as the router reads an entry of no state (449-454).
                nativeReplaceState.call(window.history, Object.assign({ idx: null }, st, { usr: Object.assign({}, st.usr, { abpRoute: key }) }), '');
            } catch (e) { /* no mark: Back opens the page anew */ }
        }
        return 'r' + key;
    }

    function historyChain() {
        var st = window.history.state;
        return (st && st.usr && Array.isArray(st.usr.abp)) ? st.usr.abp : [];
    }

    // A history entry at the same URL, as Jellyfin's dialogs add (its router keeps its own state in usr): the chain
    // of plugin pages open at this entry goes with it, so Back closes the newest and Forward/Back can reopen them.
    function pushEntry(item) {
        try {
            var st = window.history.state || {};
            var usr = Object.assign({}, st.usr);
            usr.abp = historyChain().concat([{ key: item.key, kind: item.kind, arg: item.arg || null }]);
            nativePushState.call(window.history, Object.assign({}, st, { usr: usr }), '');
            item.entry = true;
        } catch (e) {
            item.entry = false;
        }
    }

    // Closes a page or dialog the way Back would, so the history stays in step; without an entry, directly. Once: a
    // second close before its popstate (a double tap) went back again, closing what is under it too.
    function closeItem(item) {
        if (!item || item.closed || item.closing) {
            return;
        }
        var chain = historyChain();
        for (var i = chain.length - 1; item.entry && i >= 0; i--) {
            if (chain[i].key === item.key) {
                item.closing = true;
                window.history.go(i - chain.length);
                return;
            }
        }
        closedKeys[item.key] = true;
        drop(item);
    }

    function drop(item) {
        if (item.kind === 'dialog') {
            dropDialog(item);
        } else {
            dropScreen(item, true);
        }
    }

    // After Back/Forward: close what this entry doesn't have, reopen what it has. moved: it came from another address.
    function syncHistory(moved) {
        // The route's page stays open from one entry of its address to another (a link to it, pressed again, replaces the
        // entry under a new key): it is the new one's.
        screens.forEach(function (s) {
            if (s.bound) {
                s.key = routeKey();
            }
        });
        var chain = historyChain();
        var has = {};
        chain.forEach(function (c) { has[c.key] = true; });
        // Each through safely, as in onLocation: this runs inside jellyfin-web's own pushState and replaceState (see
        // watchNavigation), which one that throws would break, and the rest would stay open.
        dialogs.slice().reverse().forEach(function (d) {
            if (d.entry && !has[d.key]) {
                safely('page change', function () { dropDialog(d); });
            }
        });
        screens.slice().forEach(function (s) { // from the bottom, as in onLocation
            if (!s.bound && !has[s.key]) {
                safely('page change', function () { dropScreen(s, true); });
            }
        });
        chain.forEach(function (c) {
            if (c.kind !== 'dialog' && SCREENS[c.kind] && !closedKeys[c.key] && !screens.some(function (s) { return s.key === c.key; })) {
                safely('page change', function () { openScreen(c.kind, c.arg, { key: c.key, replay: true, moved: moved }); });
            }
        });
    }

    // The app moved to another page (link, header button, Back to another URL): what was open belonged to the old one.
    function onLocation() {
        if (location.href === pageHref) {
            return false;
        }
        if (/#\/configurationpage/i.test(pageHref)) {
            forgetUnknown();
        }
        pageHref = location.href;
        routeFailed = null;
        // Each through safely: one that throws (another script's broken DOM) leaves the rest to close, and the page
        // change still reported, so that its route runs (pageChecks, popstate, hashchange); the next call sees the same
        // page and reports none.
        dialogs.slice().reverse().forEach(function (d) { safely('page change', function () { dropDialog(d); }); });
        // From the bottom: from the top, each page underneath showed as the one over it went, and drew or asked for its
        // book again, only to close.
        screens.slice().forEach(function (s) { safely('page change', function () { dropScreen(s, false); }); });
        if (cfg) {
            safely('take over', takeOver);
        }
        return true;
    }

    // ------------------------------------------------------------------ pages

    var SCREENS = {};       // kind -> renderer, filled in below
    var SCREEN_CLASSES = {
        book: 'libraryPage itemDetailPage noSecondaryNavPage selfBackdropPage abp-book',
        series: 'libraryPage itemDetailPage noSecondaryNavPage selfBackdropPage abp-series',
        browser: 'libraryPage noSecondaryNavPage abp-browser',
        stats: 'libraryPage noSecondaryNavPage abp-stats',
        player: 'libraryPage nowPlayingPage noSecondaryNavPage selfBackdropPage abp-player'
    };
    var host = null;

    // Next to Jellyfin's own pages, so its layout (header offset, padding, breakpoints) applies the same way.
    function pageHost() {
        var pages = document.querySelector('.mainAnimatedPages');
        var parent = (pages && pages.parentNode) || document.body;
        if (!host) {
            host = el('<div class="abp-host"></div>');
        }
        if (host.parentNode !== parent) {
            parent.appendChild(host);
        }
        return host;
    }

    function topScreen() {
        return screens[screens.length - 1] || null;
    }

    function findScreen(kind) {
        for (var i = screens.length - 1; i >= 0; i--) {
            if (screens[i].kind === kind) {
                return screens[i];
            }
        }
        return null;
    }

    // Between its dashboard and its other pages jellyfin-web builds the place of its pages anew after the address has
    // changed (each layout has an AppBody of its own: 12.4 AppBody.tsx line 16), and the host goes with the old one, a page
    // just opened in it: back at once, before anything is painted (the page watcher's), beside Jellyfin's pages, or in
    // the body until their new place is there. The player is built again: its height goes by the header above it.
    function keepHost() {
        var top = topScreen(), was = host && host.parentNode;
        if (top && (!host.isConnected || was === document.body) && pageHost().parentNode !== was) {
            if (top.kind === 'player') {
                top.onShow();
            }
            remeasure(top.el);
            focusPage(top);
        }
    }

    // opts.bound: the page stands in for the current route (no history entry of its own); opts.replay: reopened by
    // Back/Forward under its old key.
    function openScreen(kind, arg, opts) {
        safely('android hooks', hookAndroid); // the app's back closes it (see hookAndroid)
        opts = opts || {};
        var s = { key: opts.key || (opts.bound ? routeKey() : newKey('p')), kind: kind, arg: arg || null, bound: !!opts.bound };
        s.el = el('<div class="abp-page abp-ui ' + SCREEN_CLASSES[kind] + '"></div>');
        var top = topScreen(), was = places[s.key];
        s.place = was ? was.y : 0; // gone to once it has drawn (toPlace)
        s.later = was ? was.later : {}; // see loadScreen and laterPart
        s.view = was ? was.view : {}; // what the listener opened or picked on it: each kind of page keeps its own here
        s.parts = {};
        s.focus = was ? was.focus : null; // what had the focus in it when it last showed (noteFocus)
        s.kept = s.focus; // the same until it has loaded (settle), whatever has the focus meanwhile
        if (!top) {
            // Reopened from another address, Jellyfin's page under it is built anew or shown again: back to where it was
            // then. By Forward from that page, it is where it is now.
            nativeScroll = was && opts.moved ? was.under : window.scrollY || 0;
            nativeFocus = was && opts.moved ? was.underFocus : pageFocus();
        }
        if (opts.replay) {
            // Opened again by Forward (syncHistory): the history has its entry, so closing it goes back there. Without
            // this a close dropped the page with the entry left behind, and the next Back landed on the same page.
            s.entry = true;
        } else if (!s.bound) {
            // Before the page changes: the browser notes where the entry left was, and goes there itself on Back, after
            // the pages here have closed. Noted at the top, that undid what dropScreen restores.
            pushEntry(s);
        }
        if (s.bound && top) {
            // The route's page goes underneath anything opened on top of it.
            s.el.classList.add('hide');
            s.scroll = s.place; // gone to as it shows
            screens.unshift(s);
        } else {
            if (top) {
                top.scroll = top.place || window.scrollY || 0;
                top.focus = pageFocus(top.el) || top.focus;
                top.el.classList.add('hide');
            }
            screens.push(s);
            releaseFocus();
        }
        pageHost().appendChild(s.el);
        document.documentElement.classList.add('abp-cover');
        if (topScreen() === s) {
            window.scrollTo(0, 0);
        }
        SCREENS[kind](s);
        return s;
    }

    // A page reopened by Back/Forward goes back to where it was at its first draw, its later parts drawn with it
    // (laterPart): before, it is too short to scroll.
    function toPlace(s) {
        if (s.place && topScreen() === s) {
            window.scrollTo(0, s.place);
        }
        s.place = 0;
    }

    // jellyfin-web scrolls to the top as it shows a page of its own (libraryMenu.js 12.4, 815-818, on document): one that
    // comes under a page of DogEar's, slower than it, took that page from its place.
    function keepPlace() {
        var y = null;
        window.addEventListener('pageshow', function () { y = topScreen() ? window.scrollY : null; }, true);
        window.addEventListener('pageshow', function () {
            if (y !== null && window.scrollY !== y) {
                window.scrollTo(0, y);
            }
        });
    }

    // What a page shows in box when its answer failed. Opened again, its place (s.place) and what had the focus there
    // (s.kept) are kept for a later answer, here or when it is opened once more.
    // While it is asked for again (s.failed) there is a button to ask at once, left as it is by the next failure: it can
    // have the focus.
    function drawFailed(s, box, what) {
        var text = 'Could not load ' + what + '.', button = box.querySelector('.abp-again');
        if (!s.failed || !button || box.textContent.indexOf(text) !== 0) {
            box.innerHTML = emptyHtml(text + (s.failed ? '<p><button type="button" class="raised emby-button abp-again"><span>Try again</span></button></p>' : ''));
            button = box.querySelector('.abp-again');
            if (button) {
                button.addEventListener('click', function (e) {
                    e.stopPropagation(); // not the page's own (its other clicks)
                    spinner(true);
                    s.refresh();
                });
            }
        }
        s.settled = true;
        focusPage(s);
    }

    // A page has drawn: to its place, then the focus (which can need the place).
    function settle(s) {
        s.settled = true;
        s.kept = null;
        toPlace(s);
        focusPage(s);
    }

    function dropScreen(s, restore) {
        var i = screens.indexOf(s);
        if (i < 0) {
            return;
        }
        var onTop = topScreen() === s;
        delete places[s.key]; // closed again, it is the newest
        places[s.key] = {
            y: s.place || (onTop ? window.scrollY : s.scroll) || 0,
            focus: forgetNode(s.kept || (onTop && pageFocus(s.el)) || s.focus),
            under: nativeScroll,
            underFocus: forgetNode(nativeFocus),
            later: s.later,
            view: s.view
        };
        Object.keys(places).slice(0, -PLACES).forEach(function (key) { delete places[key]; });
        screens.splice(i, 1);
        s.closed = true;
        if (s.onClose) {
            try {
                s.onClose();
            } catch (e) { /* page already gone */ }
        }
        s.el.remove();
        var top = topScreen();
        if (top) {
            if (top.el.classList.contains('hide')) {
                top.el.classList.remove('hide');
                releaseFocus();
                if (isTvLayout()) {
                    window.scrollTo(0, top.scroll || 0); // before it draws (focusPage goes by what is in view), and after
                }
                if (top.refresh && (top.stale || top.failed)) {
                    top.stale = false;
                    top.refresh();
                } else if (top.onShow) {
                    top.onShow();
                }
                window.scrollTo(0, top.scroll || 0);
                remeasure(top.el);
                focusPage(top);
            }
        } else {
            document.documentElement.classList.remove('abp-cover');
            if (restore) {
                window.scrollTo(0, nativeScroll);
                if (!refocus(nativeFocus)) {
                    focusShowing();
                }
            }
            nativeFocus = null;
        }
    }

    // A page shown again: what was measured while it was hidden (a row's arrows, drawn or resized then; the overview's
    // Show more) read no layout, and is measured now.
    function remeasure(el) {
        el.querySelectorAll('.abp-scrollbuttons').forEach(function (box) {
            measureIfUnmeasured(box.parentNode);
        });
        checkOverview(el);
    }

    // ---- opening each kind, the player on its route, and a page's content loaded

    // Opens a page, or brings up the open one of the same kind and argument.
    function showScreen(kind, arg) {
        var top = topScreen();
        if (top && top.kind === kind && JSON.stringify(top.arg) === JSON.stringify(arg || null)) {
            return top;
        }
        return openScreen(kind, arg);
    }

    function openBook(bookId) {
        return showScreen('book', { id: bookId });
    }

    function openSeries(series, author) {
        return showScreen('series', { series: series, author: author || null });
    }

    function openBrowser(opts) {
        return showScreen('browser', opts || {});
    }

    function openStats() {
        return showScreen('stats', null);
    }

    // Now Playing is Jellyfin's own route (#/queue); while a book plays the plugin's player stands in for it there.
    function onQueueRoute(hash) {
        return /^#\/queue\b/i.test(hash);
    }

    // On Now Playing, the player comes back on top: pages opened from it (Go to book) close as Back would.
    function openPlayer() {
        if (onQueueRoute(location.hash)) {
            syncPlayerRoute();
            var player = findScreen('player');
            closeItem(player && screens[screens.indexOf(player) + 1]);
            return;
        }
        var r = jellyfin('appRouter');
        if (r && typeof r.showNowPlaying === 'function') {
            try {
                r.showNowPlaying();
                return;
            } catch (e) { /* fall back to the URL */ }
        }
        location.hash = '#/queue';
    }

    function syncPlayerRoute() {
        var onQueue = onQueueRoute(location.hash);
        var player = findScreen('player');
        var book = !!(state.playing && state.detail);
        if (onQueue && book && !player) {
            openScreen('player', null, { bound: true });
        } else if (player && (!onQueue || !state.detail)) {
            dropScreen(player, false);
        }
    }

    // A page's message in place of its content (HTML).
    function emptyHtml(html) {
        return '<div class="padded-left padded-right abp-empty">' + html + '</div>';
    }

    // Loads a page's content with Jellyfin's spinner, and draws it unless the page was closed meanwhile. A page opened
    // again (Back) shows at once what it last showed (s.later, as its parts do: laterPart), with no spinner, and is drawn
    // again only when the answer differs.
    function loadScreen(s, request, draw, what) {
        var later = s.later, copy = s.loads ? null : later.page;
        function show(data) {
            redraw(s.el, function () { draw(s, data); });
            settle(s);
        }
        if (copy) {
            s.drawn = 1; // the answer to this first load draws still (newestLoad)
            show(JSON.parse(copy));
        } else if (!s.failed) {
            spinner(true);
        }
        return newestLoad(s, request).then(function (data) {
            spinner(false);
            if (s.closed) {
                return;
            }
            var answer = JSON.stringify(data);
            if (later === s.later) { // for the user who asked (forgetUser)
                later.page = answer;
            }
            if (answer !== copy) {
                show(data);
            } else {
                Object.keys(s.parts).forEach(function (path) { s.parts[path].refresh(); });
            }
        }, function (err) {
            spinner(false);
            if (!s.closed && !keptDrawn(s, err, what)) {
                drawFailed(s, s.el, what);
            }
        });
    }

    // A failed load of a page that has drawn (a refresh after a change, the narrators for a search) leaves what it shows,
    // and says so once, however often it is asked for again. Not when the server says it is gone (a book deleted): the
    // page goes.
    function keptDrawn(s, err, what) {
        if (!s.drawn || notFound(err)) {
            return false;
        }
        if (s.failed.first) {
            toast('Could not refresh ' + what);
        }
        return true;
    }

    // A page's load, its answer settled unless a later one has drawn (an older one can answer last): each answer shows
    // as it comes, never one older than what the page shows. A failure settles only for the newest load: while a later
    // one is on its way, the page keeps what it shows.
    function newestLoad(s, request) {
        var n = s.loads = (s.loads || 0) + 1, never = new Promise(function () {});
        asking(s.failed);
        return request.then(function (data) {
            if (n < s.drawn) {
                return never;
            }
            s.drawn = n;
            s.failed = null;
            return data;
        }, function (err) {
            if (n !== s.loads) {
                return never;
            }
            s.failed = notFound(err) ? null : failedNow(s.failed);
            return Promise.reject(err);
        });
    }

    // ---- what failed to load, asked for again

    // A request that failed (no signal, the server restarting) is made again while what it is for shows (askFailed, each
    // second, so never on a hidden page): 1 s after the failure, then 2, 4... up to 30 (or `most` ms), as TanStack Query, which
    // jellyfin-web asks with, doubles its waits; and at once, from 1 s on again, when the device is back online. What the
    // server says isn't there (404) isn't asked for again.
    // The record of a failure:
    //   at, wait: when it failed, and how long until it is due again
    //   first:    whether it is the first since an answer
    //   onlines:  how often the device had come back online when it was last asked for
    //   asked:    it is on its way again
    var onlines = 0;
    window.addEventListener('online', function () { onlines++; });

    // The record of a failure now. before: the one of the failure before it, null for none.
    function failedNow(before, most) {
        return { at: Date.now(), wait: before ? Math.min(before.wait * 2, most || 30000) : 1000, first: !before, onlines: before ? before.onlines : onlines, asked: false };
    }

    // Whether to ask again now for what failed (f: its record, null when nothing did).
    function due(f) {
        return !!f && (f.onlines !== onlines || (!f.asked && elapsed(f.at) > f.wait));
    }

    function asking(f) {
        if (f) {
            if (f.onlines !== onlines) {
                f.onlines = onlines;
                f.wait = 500; // should it fail once more, it waits 1 s again
            }
            f.asked = true;
        }
    }

    var routeFailed = null; // the item of the address Jellyfin shows couldn't be asked about (takeOver)

    function askFailed() {
        var top = topScreen(), parts = (top && top.parts) || {};
        [top].concat(Object.keys(parts).map(function (path) { return parts[path]; })).forEach(function (what) {
            if (what && what.refresh && due(what.failed)) { // the player page's parts are its elements
                what.refresh();
            }
        });
        if (due(routeFailed)) {
            asking(routeFailed);
            takeOver();
        }
    }

    // ------------------------------------------------------------------ dialogs

    // Jellyfin's dialog: backdrop, container and the dialog itself, with its opening animation and a history entry.
    // opts: html, cls, size ('small' | 'fullscreen'), anchor (menus), animation, onClose
    function openDialog(opts) {
        safely('android hooks', hookAndroid);
        var d = { key: newKey('d'), kind: 'dialog', onClose: opts.onClose };
        d.backdrop = el('<div class="dialogBackdrop"></div>');
        d.container = el('<div class="dialogContainer abp-ui"></div>');
        d.el = el('<div class="focuscontainer dialog ' + (opts.size ? 'dialog-fixedSize dialog-' + opts.size : 'centeredDialog') + ' ' + (opts.cls || '') + ' abp-dialog opened" role="dialog" aria-modal="true"></div>');
        d.el.innerHTML = opts.html;
        d.el.style.animation = opts.animation || ((opts.size === 'fullscreen' ? 'scaleup 280ms' : 'scaleup 180ms') + ' ease-out normal both');
        d.container.appendChild(d.el);
        document.body.appendChild(d.backdrop);
        document.body.appendChild(d.container);
        void d.backdrop.offsetWidth;
        d.backdrop.classList.add('dialogBackdropOpened');
        var downOn = null;
        d.container.addEventListener('mousedown', function (e) { downOn = e.target; });
        d.container.addEventListener('click', function (e) {
            if (e.target === d.container && downOn === d.container) {
                closeItem(d);
            }
        });
        d.container.addEventListener('contextmenu', function (e) {
            if (e.target === d.container) {
                e.preventDefault();
                closeItem(d);
            }
        });
        d.el.addEventListener('focusin', inputFocus);
        d.el.addEventListener('focusout', inputFocus);
        // Closing (Back, before its popstate: closeItem) or closed (during its closing animation: the browser's or a
        // TV's Back drops it at once, syncHistory), it takes no more taps or submits: the first answer stands.
        ['click', 'submit'].forEach(function (type) {
            d.el.addEventListener(type, function (e) {
                if (d.closing || d.closed) {
                    e.preventDefault();
                    e.stopPropagation();
                }
            }, true);
        });
        d.el.addEventListener('click', function (e) {
            if (e.target.closest('[data-act="close"], .btnCancel')) {
                e.preventDefault();
                closeItem(d);
            }
        });
        dialogs.push(d);
        pushEntry(d);
        takeFocus(d);
        return d;
    }

    // In the TV layout a dialog takes the remote's focus as it opens and gives it back to what had it as it closes, as
    // Jellyfin's dialogs do (jellyfin-web 12.4 dialogHelper.js 292-295: autoFocus at the end of the opening animation;
    // 135: focusManager.focus(activeElement) on close, in the TV layout only). Left on the button behind the backdrop,
    // the arrows moved among the page's controls under the menu, and after a pick the focus fell to <body>. The dialog
    // is a focuscontainer, so with the focus inside it Jellyfin's arrows stay there. The first control that isn't the
    // header's Back, as focusManager's autoFocus skips nothing else (focusManager.js 12.4 lines 47-54); with none, the
    // dialog.
    function takeFocus(d) {
        if (!isTvLayout()) {
            return;
        }
        d.from = noteFocus();
        var first = firstControl(d.el) || d.el;
        if (first === d.el) {
            first.tabIndex = -1;
        }
        first.focus();
    }

    // A dialog open before its content has come (Edit metadata, Combine): what request answers is drawn in it, unless it was
    // closed meanwhile; failed, box says so (why). In the TV layout it had only its header's Back to give the focus to: on
    // to its first control, unless the focus has left Back.
    function fillDialog(d, box, request, draw, why) {
        return request.then(function (answer) {
            if (d.closed || d.closing) {
                return;
            }
            draw(answer);
            if (isTvLayout() && document.activeElement === d.el.querySelector('.btnCancel')) {
                focusFirst([firstControl(d.el)]);
            }
        }, function () {
            box.innerHTML = '<p class="fieldDescription">' + why + '</p>';
        });
    }

    // ---- the focus, and a dialog closed

    // What a remote can be on. Not a row's scroll arrows: the TV layout hides them (audiobooks.css).
    var CONTROLS = 'button:not(:disabled):not([data-scroll]), input:not([type="range"]):not([type="file"]):not(:disabled), textarea, select, a[href], .focusable';

    // Those in box, hidden ones too: a control's place among them (noteFocus) mustn't move as one shows. A book page's "Show
    // more" shows only once measured (checkOverview).
    function controls(box) {
        return Array.prototype.slice.call(box.querySelectorAll(CONTROLS));
    }

    // The first control showing in box that isn't a dialog header's Back; with no other, that one.
    function firstControl(box) {
        var list = box.querySelectorAll(CONTROLS), back = null;
        for (var i = 0; i < list.length; i++) {
            if (isShown(list[i])) {
                if (!list[i].classList.contains('btnCancel')) {
                    return list[i];
                }
                back = back || list[i];
            }
        }
        return back;
    }

    // What a node is (keyOf), inside its card or row.
    function keyPath(node) {
        var keyed = node.closest('[data-book], [data-series], [data-chapter], [data-bm]');
        return (keyed && keyed !== node ? keyOf(keyed) + ' ' : '') + keyOf(node);
    }

    // What has the focus in box, to find it again (refocus) once box was drawn again or shows again: the node, its key and
    // which of the nodes with that key it is (a book can be in two narrators' groups), and which of box's controls (TV
    // layout). null when the focus isn't in it. Without box: the row, page or dialog of DogEar's it is in, if any.
    function noteFocus(box) {
        var had = document.activeElement;
        if (!had || had === document.body || had === box || (box && !box.contains(had))) {
            return null;
        }
        box = box || had.closest('.abp-shelf, .abp-dialog, .abp-page');
        var key = box ? keyPath(had) : '';
        return {
            box: box,
            node: had,
            key: key,
            nth: key ? Array.prototype.indexOf.call(box.querySelectorAll(key), had) : -1,
            control: box && isTvLayout() ? controls(box).indexOf(had) : -1
        };
    }

    // What a page gives the focus back to, in the TV layout alone.
    function pageFocus(box) {
        return isTvLayout() ? noteFocus(box) : null;
    }

    // A note kept for a page opened again later (places): without the markup it was made in, which would stay in memory.
    function forgetNode(note) {
        return note && Object.assign({}, note, { node: null, box: note.box && note.box.classList.contains('abp-shelf') ? note.box : null });
    }

    // The focus to the first of these that takes it: not one that is gone from the page, hidden or disabled. Returns
    // whether one did.
    function focusFirst(list, scroll) {
        return list.some(function (to) {
            if (to && isShown(to)) {
                to.focus({ preventScroll: !scroll });
            }
            return !!to && document.activeElement === to;
        });
    }

    // The focus back on what was noted, in box (left out: its own, or the page now in its stead). Gone from there (a book
    // finished, a bookmark deleted): in the TV layout, on the control now in its place. scroll: also scroll to it.
    function refocus(note, box, scroll) {
        if (!note || focusFirst([note.node], scroll)) {
            return !!note;
        }
        box = box || note.box;
        if (box && !box.isConnected) {
            box = topScreen() && topScreen().el;
        }
        var same = box && note.key ? box.querySelectorAll(note.key) : [];
        if (focusFirst([same[note.nth], same[0]], scroll)) {
            return true;
        }
        var all = box && note.control >= 0 ? controls(box) : [];
        return focusFirst(all.slice(note.control).concat(all.reverse()), scroll);
    }

    // Draws the markup in box again, what had the focus in it having it again: a TV remote or the keyboard goes on from
    // there.
    function redraw(box, draw) {
        var note = noteFocus(box);
        draw();
        if (note && !note.node.isConnected) {
            refocus(note, box);
        }
    }

    // TV layout: what has the focus lets go of it as another page shows (Jellyfin's header, what the page now covers) or a
    // dialog closes. Not from a dialog still open.
    function releaseFocus() {
        if (isTvLayout() && !dialogOpen() && document.activeElement) {
            document.activeElement.blur();
        }
    }

    // TV layout: a page that has drawn, or shows again, takes the focus when nothing has it (releaseFocus), as Jellyfin's
    // pages do (viewManager.js 12.4, 49-56): where it was in the page, else on the first control in view of a page
    // scrolled down, else on Play, its first card or control. On nothing, the remote's next arrow went to the header.
    // In view: jellyfin-web's TV layout scrolls to what takes the focus (scrollManager.js 12.4, 581-588).
    function focusPage(s) {
        var had = document.activeElement;
        if (!isTvLayout() || !s.settled || topScreen() !== s || dialogOpen() || (had && had !== document.body)) {
            return;
        }
        var note = s.focus, seen = null;
        s.focus = null;
        if (refocus(note, s.el)) {
            return;
        }
        if (window.scrollY > 0) {
            controls(s.el).some(function (c) {
                seen = isShown(c) && c.getBoundingClientRect().top >= 0 ? c : null;
                return seen;
            });
        }
        if (!focusFirst([seen, s.el.querySelector('.btnPlay, .btnPlayPause, button.card')])) {
            focusFirst([firstControl(s.el)]);
        }
    }

    // TV layout: what had the focus is gone (a row empty now, a page built anew): the page showing takes it. Jellyfin's:
    // a card of DogEar's rows, else its first card or control.
    function focusShowing() {
        var page = isTvLayout() && !dialogOpen() && shown('.page');
        if (topScreen()) {
            focusPage(topScreen());
        } else if (page && !focusFirst([shown('.abp-shelf .abp-card'), page.querySelector('.card')])) {
            focusFirst([firstControl(page)]);
        }
    }

    function dropDialog(d) {
        var i = dialogs.indexOf(d);
        if (i < 0) {
            return;
        }
        dialogs.splice(i, 1);
        d.closed = true;
        // Before its caller is told (onClose): a dialog that one opens then takes the focus from the opener in turn.
        releaseFocus();
        if (!refocus(d.from, null, true)) {
            focusShowing();
        }
        try {
            d.backdrop.classList.remove('dialogBackdropOpened');
            d.el.style.animation = 'scaledown 120ms ease-out normal both';
        } finally {
            // Gone, and its caller told, whatever its closing animation threw (another script's broken DOM): it is
            // closed already, so nothing could close it again, and it would cover the page.
            setTimeout(function () {
                // The dialog, then its backdrop, each whatever the other's removal threw; the first error reported.
                var failed = null;
                [d.container, d.backdrop].forEach(function (el) {
                    try {
                        el.remove();
                    } catch (e) {
                        failed = failed || e;
                    }
                });
                if (failed) {
                    throw failed;
                }
            }, 150);
            if (d.onClose) {
                d.onClose(d.result);
            }
        }
    }

    // The first answer stands (see closeItem).
    function closeDialog(d, result) {
        if (!d || d.closed || d.closing) {
            return;
        }
        d.result = result;
        closeItem(d);
    }

    // Jellyfin's inputs colour their label while focused.
    function inputFocus(e) {
        var input = e.target;
        var label = input && input.classList && (input.classList.contains('emby-input') || input.classList.contains('emby-textarea')) && input.previousElementSibling;
        if (label && label.tagName === 'LABEL') {
            var on = e.type === 'focusin';
            var base = input.classList.contains('emby-textarea') ? 'textareaLabel' : 'inputLabel';
            label.classList.toggle(base + 'Focused', on);
            label.classList.toggle(base + 'Unfocused', !on);
        }
    }

    // ---- menus, confirm, prompt and forms

    // Jellyfin's action sheet (the "⋮" menus): next to the button that opened it, or centred.
    // items: {id, name, icon, selected, divider, asideText}. Resolves with the picked id, or null.
    function actionSheet(opts) {
        return new Promise(function (resolve) {
            var items = opts.items;
            var withIcons = items.some(function (it) { return it.icon || it.selected; });
            var center = !!opts.title && !withIcons;
            var itemClass = 'listItem listItem-button actionSheetMenuItem emby-button' + (isMobileLayout() ? ' actionsheet-xlargeFont' : '');
            var html = '<div class="actionSheetContent' + (center ? ' actionSheetContent-centered' : '') + '">' +
                (opts.title ? '<h1 class="actionSheetTitle">' + esc(opts.title) + '</h1>' : '') +
                '<div class="actionSheetScroller scrollY">' +
                items.map(function (it) {
                    if (it.divider) {
                        return '<div class="actionsheetDivider"></div>';
                    }
                    var ic = it.icon || (it.selected ? 'check' : '');
                    return '<button type="button" class="' + itemClass + '" data-id="' + esc(it.id) + '">' +
                        (ic ? icon(ic, 'actionsheetMenuItemIcon listItemIcon listItemIcon-transparent')
                            : (withIcons && !center ? '<span class="actionsheetMenuItemIcon listItemIcon listItemIcon-transparent material-icons check" aria-hidden="true" style="visibility:hidden;"></span>' : '')) +
                        '<div class="listItemBody actionsheetListItemBody"><div class="listItemBodyText actionSheetItemText">' + esc(it.name) + '</div></div>' +
                        (it.asideText ? '<div class="listItemAside actionSheetItemAsideText">' + esc(it.asideText) + '</div>' : '') +
                        '</button>';
                }).join('') + '</div></div>';
            var picked = null;
            var d = openDialog({
                html: html,
                cls: 'actionsheet-not-fullscreen actionSheet abp-menu',
                animation: 'scaleup 140ms ease-out normal both',
                onClose: function () { resolve(picked); }
            });
            if (opts.anchor && opts.anchor.getBoundingClientRect) {
                positionMenu(d.el, opts.anchor);
            }
            d.el.addEventListener('click', function (e) {
                var b = e.target.closest('.actionSheetMenuItem');
                if (b) {
                    picked = b.getAttribute('data-id');
                    closeDialog(d);
                }
            });
        });
    }

    // The same placement as Jellyfin's: centred on the button, kept inside the window.
    function positionMenu(dlg, anchor) {
        var r = anchor.getBoundingClientRect();
        var w = dlg.offsetWidth || 160, h = dlg.offsetHeight || 300;
        var top = r.top + r.height / 2 - h / 2, left = r.left + r.width / 2 - w / 2;
        var overX = left + w - window.innerWidth, overY = top + h - window.innerHeight;
        if (overX > 0) {
            left -= overX + 20;
        }
        if (overY > 0) {
            top -= overY + 20;
        }
        dlg.style.position = 'fixed';
        dlg.style.margin = '0';
        dlg.style.left = Math.max(left, 10) + 'px';
        dlg.style.top = Math.max(top, 10) + 'px';
    }

    // Jellyfin's confirm dialog (its own when the player's hand-over brought it). Resolves true when confirmed.
    // Jellyfin's takes its text as HTML (jellyfin-web 12.4 components/dialog/dialog.js 55-56: innerHTML of the
    // sanitized text), and the texts here carry titles (a book's, a chapter's, a match's from a metadata site): escaped,
    // or markup in a title was rendered and an image in it fetched. The title is set as text there (line 50).
    function confirmDialog(o) {
        var native = jellyfin('confirm');
        if (typeof native === 'function') {
            try {
                return native({ title: o.title || '', text: esc(o.text), confirmText: o.confirmText, primary: o.danger ? 'delete' : '' })
                    .then(function () { return true; }, function () { return false; });
            } catch (e) { /* use the copy */ }
        }
        return new Promise(function (resolve) {
            var width = Math.min(500, window.innerWidth - 50);
            var d = openDialog({
                cls: 'formDialog align-items-center justify-content-center dialog-fullscreen-lowres abp-confirm',
                html: '<div class="formDialogHeader formDialogHeader-clear justify-content-center">' +
                        (o.title ? '<h1 class="formDialogHeaderTitle" style="margin-top:.5em;padding:0 1em;">' + esc(o.title) + '</h1>' : '') + '</div>' +
                    '<div class="formDialogContent smoothScrollY no-grow" style="max-width:' + width + 'px">' +
                        '<div class="dialogContentInner dialog-content-centered" style="padding-top:1em;padding-bottom:1em;text-align:center;"><div class="text">' + esc(o.text) + '</div></div></div>' +
                    '<div class="formDialogFooter formDialogFooter-clear formDialogFooter-flex" style="margin:1em">' +
                        '<button type="button" class="btnOption raised formDialogFooterItem formDialogFooterItem-autosize button-cancel emby-button" data-id="cancel">' + esc(L('ButtonCancel', 'Cancel')) + '</button>' +
                        '<button type="button" class="btnOption raised formDialogFooterItem formDialogFooterItem-autosize button-' + (o.danger ? 'delete' : 'submit') + ' emby-button" data-id="ok">' + esc(o.confirmText || L('ButtonOk', 'OK')) + '</button>' +
                    '</div>',
                onClose: function (result) { resolve(result === 'ok'); }
            });
            d.el.addEventListener('click', function (e) {
                var b = e.target.closest('[data-id]');
                if (b) {
                    closeDialog(d, b.getAttribute('data-id'));
                }
            });
        });
    }

    // Jellyfin's prompt dialog. Resolves with the text, or null when cancelled.
    function promptDialog(o) {
        return new Promise(function (resolve) {
            var value = null;
            var d = openDialog({
                cls: 'formDialog dialog-fullscreen-lowres abp-prompt',
                html: formHeader(o.title) +
                    '<div class="formDialogContent smoothScrollY"><div class="dialogContentInner dialog-content-centered dialogContentInner-mini" style="padding-top:2em;">' +
                    '<form>' + inputField('abpPrompt', o.label || '', o.value || '', '', o.description) +
                    '<div class="formDialogFooter"><button type="submit" class="raised btnSubmit block formDialogFooterItem button-submit emby-button"><span class="submitText">' + esc(o.submitText || L('ButtonOk', 'OK')) + '</span></button></div>' +
                    '</form></div></div>',
                onClose: function () { resolve(value); }
            });
            var input = d.el.querySelector('input');
            d.el.querySelector('form').addEventListener('submit', function (e) {
                e.preventDefault();
                value = input.value;
                closeDialog(d);
            });
            setTimeout(function () {
                try {
                    input.focus();
                    input.select();
                } catch (e) { /* not focusable */ }
            }, 200);
        });
    }

    function formHeader(title) {
        return '<div class="formDialogHeader">' +
            '<button type="button" class="btnCancel autoSize paper-icon-button-light" title="' + esc(L('ButtonBack', 'Back')) + '">' + icon('arrow_back') + '</button>' +
            '<h3 class="formDialogHeaderTitle">' + esc(title || '') + '</h3></div>';
    }

    // A full form dialog like Jellyfin's metadata editor: full screen on small screens, a large panel otherwise.
    function formDialog(title, contentHtml, cls) {
        return openDialog({
            size: isMobileLayout() ? 'fullscreen' : 'small',
            cls: 'formDialog ' + (cls || ''),
            html: formHeader(title) +
                '<div class="formDialogContent smoothScrollY"><div class="dialogContentInner dialog-content-centered">' + contentHtml + '</div></div>'
        });
    }

    // Jellyfin's input and textarea as they look once its custom elements have set them up.
    function inputField(name, label, value, attrs, description) {
        var id = 'abp-' + name;
        return '<div class="inputContainer"><label class="inputLabel inputLabelUnfocused" for="' + id + '">' + esc(label) + '</label>' +
            '<input id="' + id + '" name="' + name + '" class="emby-input" value="' + esc(value == null ? '' : value) + '"' + (attrs || '') + '>' +
            (description ? '<div class="fieldDescription">' + esc(description) + '</div>' : '') + '</div>';
    }

    function textareaField(name, label, value, rows) {
        var id = 'abp-' + name;
        return '<div class="inputContainer"><label class="textareaLabel textareaLabelUnfocused" for="' + id + '">' + esc(label) + '</label>' +
            '<textarea id="' + id + '" name="' + name + '" class="emby-textarea" rows="' + (rows || 4) + '">' + esc(value || '') + '</textarea></div>';
    }

    // ---- Escape and the Android back button: close the top one; the space bar types in fields

    // Closes the topmost plugin dialog or page (Escape, the Android back button). Returns true when something was closed.
    function closeTop() {
        if (nativeDialogOpen()) {
            return false;
        }
        var d = dialogs[dialogs.length - 1];
        if (d) {
            closeItem(d);
            return true;
        }
        var s = topScreen();
        if (s && !s.bound) {
            closeItem(s);
            return true;
        }
        return false;
    }

    function dialogOpen() {
        return dialogs.length > 0 || nativeDialogOpen();
    }

    // A dialog of Jellyfin's own (its confirm, say) is closed by Jellyfin, not taken for one of ours.
    function nativeDialogOpen() {
        return !!(nativeDialog() || nativeMenu());
    }

    function nativeDialog() {
        return document.querySelector('.dialogContainer:not(.abp-ui)');
    }

    // The open menu, drawer or dialog on top of those jellyfin-web makes with MUI (its header's). MUI keeps closed ones in
    // the page: aria-hidden from the close on, MuiModal-hidden once they have faded out (@mui/material 6.5.0,
    // ModalManager.js 192, Modal.js 26).
    // Not the side menu while it is only held ready, shut, for a swipe that may follow a touch at the screen's left edge
    // (SwipeableDrawer.js, maybeSwiping): deaf to taps until it is open. Android takes a Back swipe over with a touchcancel,
    // which MUI doesn't hear, so it is still held as Back comes; and jellyfin-web answers an Escape there by opening it
    // (modern/AppLayout.tsx 12.4, 30-32, 58).
    function nativeMenu() {
        return Array.prototype.filter.call(document.querySelectorAll('.MuiModal-root:not(.MuiModal-hidden):not([aria-hidden="true"])'), function (menu) {
            var side = sideMenu(menu);
            return !side || side.style.pointerEvents !== 'none';
        }).pop();
    }

    function sideMenu(menu) {
        return menu.querySelector('.MuiDrawer-paper');
    }

    // Back, the app's or a remote's, with such a menu open over one of DogEar's pages: it closes, as at an Escape
    // (useModal.js 105-126). Left to Jellyfin, which doesn't know these menus (appRouter.js 12.4, 124-133: canGoBack),
    // Back left the page with the menu open or, with home under the page, the app. Returns whether there was one.
    function closeNativeMenu() {
        // Not one under a dialog of Jellyfin's (its "end session?" over the cast menu): that closes first, by Jellyfin.
        var menu = topScreen() && !nativeDialog() && nativeMenu();
        if (menu) {
            if (sideMenu(menu)) {
                // After a Back swipe on the open side menu, MUI goes on following that touch, and the next drag on the page
                // would pull the closed menu out again: it gets the touch's end, at the edge.
                var end = new Event('touchend', { bubbles: true });
                end.changedTouches = [{ pageX: 0, pageY: 0 }];
                menu.dispatchEvent(end);
            }
            menu.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
        }
        return !!menu;
    }

    // Escape in a field typed in leaves the field: closing would lose the typing (a second Escape closes).
    function typedIn(t) {
        return !!t && t.tagName !== 'SELECT' && !t.isContentEditable && spaceTypes(t) && t.value !== t.defaultValue && !!t.closest('.abp-ui');
    }

    // Escape, or a remote's Back. Returns true when it was DogEar's.
    function goBack(field) {
        if (!typedIn(field)) {
            return closeTop();
        }
        field.blur();
        // A remote with the focus on nothing goes to the page's header: to the dialog's Back, or the library's Search.
        var next = isTvLayout() && field.closest('.abp-ui').querySelector('.btnCancel, [data-act="search"]');
        if (next) {
            next.focus();
        }
        return true;
    }

    document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && goBack(e.target)) {
            e.preventDefault(); // Jellyfin's TV layout would go back as well
            e.stopPropagation();
        }
    }, true);

    // A TV remote's Back (each maker's key: keyboardNavigation.js 12.4) and one sent by a remote control reach
    // jellyfin-web as its 'back' command, told to whoever listens before it is carried out (inputManager.js 54-91), as
    // to its own dialogs. With home under DogEar's page, carried out it leaves the app (inputManager.js 112-118,
    // appRouter.js 124-130). Listened for through its inputManager, which tells nobody while it counts no listener.
    function hookBack() {
        var input = jellyfin('inputManager');
        if (input && typeof input.on === 'function' && !hookBack.done) {
            hookBack.done = true;
            input.on(document, function (e) {
                if (e.detail.command === 'back' && (closeNativeMenu() || goBack(document.activeElement))) {
                    e.preventDefault();
                }
            });
        }
    }

    // As each of DogEar's screens and dialogs opens, at each route, once the settings come and each second of a shown
    // page: the app's NavigationHelper can come after this script starts, and a screen opened before it was hooked would
    // leave the app at the back button.
    function hookAndroid() {
        hookBack();
        var nav = window.NavigationHelper;
        // The Android app sends its back button / side swipe to NavigationHelper.goBack(), which exits the app when
        // Jellyfin's router is on a start page. Close our screens first.
        if (nav && typeof nav.goBack === 'function' && !nav.__abpBack) {
            nav.__abpBack = true;
            var originalBack = nav.goBack;
            nav.goBack = function () {
                if (closeNativeMenu() || closeTop()) {
                    return;
                }
                return originalBack.apply(nav, arguments);
            };
        }
        hookPlayer();
    }

    // Jellyfin's Now Playing page (#/queue, where the plugin's player stands in while a book plays) takes the space bar
    // on the whole document for play/pause unless a button has the focus, so a space in one of the plugin's fields there
    // (Add chapter here, a rename, Edit metadata) played or paused the book instead of typing or ticking. In a field of
    // the plugin's that a space types in or ticks, it goes no further than the page's root element, before the
    // document's listener; on a slider or a button it stays play/pause, as on Jellyfin's own page.
    document.documentElement.addEventListener('keydown', function (e) {
        var t = e.target;
        if ((e.key === ' ' || e.keyCode === 32) && t && t.closest && t.closest('.abp-ui') && spaceTypes(t)) {
            e.stopPropagation();
        }
    });

    function spaceTypes(t) {
        if (t.tagName === 'INPUT') {
            return !/^(range|button|submit|reset|image|color|file)$/i.test(t.type || '');
        }
        return t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || !!t.isContentEditable;
    }

    // ------------------------------------------------------------------ cards, rows and lists

    function seriesLine(b) {
        if (!b.Series) {
            return '';
        }
        return b.Series + (b.SeriesIndex != null ? ' #' + b.SeriesIndex : '');
    }

    function leftLabel(b) {
        var p = b.Progress;
        if (!p || !p.IsStarted) {
            return human(b.DurationTicks);
        }
        if (p.IsFinished) {
            return L('Played', 'Played');
        }
        return human(b.DurationTicks - p.BookPositionTicks) + ' left';
    }

    function isStarted(b) {
        var p = b.Progress;
        return !!(p && p.IsStarted && !p.IsFinished);
    }

    function isFinished(b) {
        return !!(b.Progress && b.Progress.IsFinished);
    }

    // The words of a book's buttons and menus, as Jellyfin's.
    function playLabel(b) {
        return isStarted(b) ? L('ButtonResume', 'Resume') : L('Play', 'Play');
    }

    function playedLabel(finished) {
        return finished ? L('MarkUnplayed', 'Mark unplayed') : L('MarkPlayed', 'Mark played');
    }

    function favoriteLabel(fav) {
        return fav ? L('RemoveFromFavorites', 'Remove from favorites') : L('AddToFavorites', 'Add to favorites');
    }

    // Jellyfin's colours for its played and favourite buttons.
    function playedIconClass(played) {
        return played ? 'playstatebutton-icon-played' : 'playstatebutton-icon-unplayed';
    }

    function favoriteIconClass(fav) {
        return fav ? 'ratingbutton-icon-withrating' : '';
    }

    // Jellyfin's own page for an item (a person, a book's item).
    function detailsHref(id) {
        return '#/details?id=' + id + '&serverId=' + serverId();
    }

    // ---- cards

    // A card's cover: the picture, or Jellyfin's coloured placeholder (by title) with headphones.
    function coverClass(url, title) {
        return url ? '' : ' defaultCardBackground defaultCardBackground' + (1 + (title || '').length % 5);
    }

    function coverInner(url, iconName) {
        return url ? '<img class="abp-img" loading="lazy" alt="" src="' + esc(url) + '">' : icon(iconName || 'headphones', 'cardImageIcon');
    }

    // The cover, as cardBuilder draws it: a link to the item (the card's main click target; Jellyfin's hover overlay
    // lets clicks through to it), or a plain box in the TV layout, where the card itself takes focus. Inside, an
    // <img loading="lazy"> rather than a background image, so a big library only fetches the covers in view; the media
    // icon when there's no cover.
    function cardImageHtml(b, size, extra, label) {
        var url = imageUrl(b, size);
        var tag = isTvLayout() ? 'div' : 'a';
        return '<' + tag + (tag === 'a' ? ' href="' + esc(detailsHref(b.Id)) + '"' : '') +
            ' class="cardImageContainer coveredImage cardContent itemAction' + coverClass(url, b.Title) + ' abp-card-image" data-card-act="info" role="img" aria-label="' + esc(label || b.Title) + '">' +
            coverInner(url) + (extra || '') + '</' + tag + '>';
    }

    function progressBarHtml(b, containerClass) {
        if (!isStarted(b)) {
            return '';
        }
        return '<div class="' + containerClass + '"><div class="itemProgressBar"><div class="itemProgressBarForeground" style="width:' + (b.Progress.Percent || 0) + '%;"></div></div></div>';
    }

    function playedIndicatorHtml(b) {
        return isFinished(b)
            ? '<div class="cardIndicators"><div class="playedIndicator indicator">' + icon('check', 'indicatorIcon') + '</div></div>'
            : '';
    }

    function overlayButton(act, iconName, title, extraIconClass) {
        return '<button type="button" class="cardOverlayButton cardOverlayButton-hover itemAction paper-icon-button-light" data-card-act="' + act + '" title="' + esc(title) + '">' +
            icon(iconName, 'cardOverlayButtonIcon cardOverlayButtonIcon-hover' + (extraIconClass ? ' ' + extraIconClass : '')) + '</button>';
    }

    // Jellyfin's card (cardBuilder markup), square like its music cards. With a mouse, hover shows play in the middle
    // and played / favourite / more at the bottom right; in the mobile layout a play button sits at the bottom right
    // (cardBuilder's overlayPlayButton, which Jellyfin's home and favourites rows turn on).
    // shape: 'overflowSquareCard' in rows, 'squareCard' in grids.
    function cardHtml(b, shape) {
        shape = shape || 'overflowSquareCard';
        var secondary = b.NextInSeries ? 'Up next' + (b.Series ? ' \u00b7 ' + seriesLine(b) : '') : (b.Author || seriesLine(b));
        // In the TV layout the card itself is the button a remote moves to and presses, as cardBuilder draws it there.
        var tag = isTvLayout() ? 'button' : 'div';
        return '<' + tag + (tag === 'button' ? ' type="button" data-card-act="info"' : '') + ' class="card ' + shape + ' card-hoverable card-withuserdata abp-card' +
            (tag === 'button' ? ' itemAction' : '') + '" data-book="' + esc(b.Id) + '">' +
            '<div class="cardBox cardBox-bottompadded"><div class="cardScalable">' +
                '<div class="cardPadder cardPadder-' + (shape === 'squareCard' ? 'square' : 'overflowSquare') + ' lazy-hidden-children">' + icon('headphones', 'cardImageIcon') + '</div>' +
                cardImageHtml(b, 300, playedIndicatorHtml(b) + progressBarHtml(b, 'innerCardFooter fullInnerCardFooter innerCardFooterClear'), b.Title + ', ' + leftLabel(b)) +
                (isMobileLayout() ? mobilePlayButtonHtml(b) : hoverMenus() ? hoverMenuHtml(b) : '') +
            '</div>' +
            '<div class="cardText cardTextCentered cardText-first" data-card-act="info"><bdi>' + esc(b.Title) + '</bdi></div>' +
            '<div class="cardText cardTextCentered cardText-secondary" data-card-act="info"><bdi>' + (secondary ? esc(secondary) : '&nbsp;') + '</bdi></div>' +
            '</div></' + tag + '>';
    }

    function gridCards(books) {
        return books.map(function (b) { return cardHtml(b, 'squareCard'); }).join('');
    }

    function mobilePlayButtonHtml(b) {
        return '<button type="button" class="cardOverlayButton cardOverlayButton-br itemAction paper-icon-button-light" data-card-act="play" title="' +
            esc(playLabel(b)) + '">' + icon('play_arrow', 'cardOverlayButtonIcon') + '</button>';
    }

    // Like Jellyfin, the hover menu only with a mouse layout; on phones and TVs a long press opens the menu instead.
    function hoverMenus() {
        return !isMobileLayout() && !isTvLayout();
    }

    function hoverMenuHtml(b) {
        var finished = isFinished(b), fav = !!b.IsFavorite;
        return '<div class="cardOverlayContainer itemAction" data-card-act="info">' +
            '<button type="button" class="cardOverlayButton cardOverlayButton-hover itemAction paper-icon-button-light cardOverlayFab-primary" data-card-act="play" title="' + esc(playLabel(b)) + '">' +
                icon('play_arrow', 'cardOverlayButtonIcon cardOverlayButtonIcon-hover') + '</button>' +
            '<div class="cardOverlayButton-br flex">' +
                overlayButton('played', 'check', playedLabel(finished), playedIconClass(finished)) +
                overlayButton('favorite', 'favorite', favoriteLabel(fav), favoriteIconClass(fav)) +
                overlayButton('menu', 'more_vert', L('ButtonMore', 'More')) +
            '</div></div>';
    }

    // Jellyfin's person card (the People row of a detail page); it opens Jellyfin's own page for the person.
    function personCardHtml(p) {
        var url = p.Id && p.ImageTag ? itemImageUrl(p.Id, p.ImageTag, 300, 200) : null;
        var link = p.Id ? esc(detailsHref(p.Id)) : null;
        return '<div class="card overflowPortraitCard personCard card-hoverable abp-person">' +
            '<div class="cardBox cardBox-bottompadded"><div class="cardScalable">' +
                '<div class="cardPadder cardPadder-overflowPortrait"></div>' +
                (link ? '<a href="' + link + '"' : '<div') + ' class="cardImageContainer coveredImage cardContent itemAction' + coverClass(url, p.Name) + '" aria-label="' + esc(p.Name) + '" role="img">' +
                    coverInner(url, 'person') + (link ? '</a>' : '</div>') +
            '</div>' +
            '<div class="cardText cardTextCentered cardText-first"><bdi>' + (link ? '<a href="' + link + '" class="itemAction textActionButton">' + esc(p.Name) + '</a>' : esc(p.Name)) + '</bdi></div>' +
            '<div class="cardText cardTextCentered cardText-secondary"><bdi>' + esc(p.Role || '') + '</bdi></div>' +
            '</div></div>';
    }

    // ---- rows of cards

    // Jellyfin's row arrows (emby-scrollbuttons): top right of the row, shown when the row overflows, the one that
    // can't move dimmed.
    function scrollButtonsHtml() {
        return '<div class="emby-scrollbuttons padded-right abp-scrollbuttons hide">' +
            [-1, 1].map(function (dir) {
                return '<button type="button" class="emby-scrollbuttons-button paper-icon-button-light" data-scroll="' + dir + '" title="' + (dir < 0 ? 'Previous' : 'Next') + '">' +
                    icon(dir < 0 ? 'chevron_left' : 'chevron_right') + '</button>';
            }).join('') + '</div>';
    }

    function updateScrollButtons(section) {
        var row = section.querySelector('.abp-scroller'), box = section.querySelector('.abp-scrollbuttons');
        if (!row || !box) {
            return;
        }
        // All reads first, then the writes: a read after a write would lay the page out again.
        var sw = row.scrollWidth, cw = row.clientWidth, left = row.scrollLeft;
        if (!cw) {
            // Not laid out (a window resized while the row's page or tab doesn't show): nothing to go by. A home row is
            // measured once it shows (measureShelves); its arrows stay as they are until then.
            section.__abpUnmeasured = true;
            return;
        }
        box.classList.toggle('hide', sw <= cw + 20);
        box.querySelector('[data-scroll="-1"]').disabled = left <= 2;
        box.querySelector('[data-scroll="1"]').disabled = left >= sw - cw - 2;
    }

    // A horizontal row of cards as on Jellyfin's home page and detail pages. link: a [data-act] for the title.
    function rowHtml(title, cardsHtml, opts) {
        opts = opts || {};
        var head = opts.link
            ? '<a href="#" class="more button-flat button-flat-mini sectionTitleTextButton emby-button" data-act="' + opts.link + '"' + (opts.linkArg ? ' data-arg="' + esc(opts.linkArg) + '"' : '') + '>' +
                '<h2 class="sectionTitle sectionTitle-cards">' + esc(title) + '</h2>' + icon('chevron_right') + '</a>'
            : '<h2 class="sectionTitle sectionTitle-cards">' + esc(title) + '</h2>';
        var inPage = !!opts.inPage; // detail-page rows sit inside the page's left padding
        return '<div class="sectionTitleContainer sectionTitleContainer-cards ' + (inPage ? 'padded-right' : 'padded-left') + '">' + head + '</div>' +
            scrollButtonsHtml() +
            '<div class="emby-scroller padded-top-focusscale padded-bottom-focusscale scrollX hiddenScrollX abp-scroller' + (inPage ? ' no-padding' : '') + '">' +
            // Not "itemsContainer": inside Jellyfin's home page that class means its own item lists (it calls their
            // methods when the page pauses), so the row copies that class's layout in audiobooks.css instead.
            '<div class="scrollSlider focuscontainer-x abp-shelf-row">' + cardsHtml + '</div></div>';
    }

    function wireRow(section) {
        section.addEventListener('click', function (e) {
            var sb = e.target.closest('[data-scroll]');
            if (sb) {
                var row = section.querySelector('.abp-scroller');
                row.scrollBy({ left: parseInt(sb.getAttribute('data-scroll'), 10) * Math.max(200, row.clientWidth * 0.9), behavior: 'smooth' });
            }
        });
        section.addEventListener('scroll', function () { updateScrollButtons(section); }, true);
        setTimeout(function () { updateScrollButtons(section); }, 0);
    }

    // ---- lists (Jellyfin's list view)

    // One row of a list, as Jellyfin's list view builds it. All but cls and attrs are HTML: lead (the number or icon at
    // its start), title, secondary (the line under it), aside (on the right) and buttons. action: the row's body is its
    // action (a tap plays or opens it); button: the whole row is a button.
    function listRowHtml(o) {
        var tag = o.button ? 'button' : 'div';
        return '<' + tag + (o.button ? ' type="button" class="listItem listItem-button' : ' class="listItem') + ' listItem-border abp-row' + (o.cls ? ' ' + o.cls : '') + '"' + (o.attrs || '') + '>' +
            (o.lead != null ? '<div class="listItem-indexnumberleft">' + o.lead + '</div>' : '') +
            '<div class="listItemBody' + (o.action ? ' itemAction' : '') + ' listItemBody-noleftpadding"><div class="listItemBodyText">' + o.title + '</div>' +
                (o.secondary ? '<div class="listItemBodyText secondary">' + o.secondary + '</div>' : '') + '</div>' +
            (o.aside != null ? '<div class="secondary listItemMediaInfo"><div class="mediaInfoItem">' + o.aside + '</div></div>' : '') +
            (o.buttons ? '<div class="listViewUserDataButtons">' + o.buttons + '</div>' : '') +
            '</' + tag + '>';
    }

    function listSection(title, rowsHtml, cls) {
        return '<div class="verticalSection detailVerticalSection ' + (cls || '') + '">' +
            '<h2 class="sectionTitle sectionTitle-cards">' + esc(title) + '</h2>' +
            '<div class="itemsContainer padded-right vertical-list" style="text-align:left;">' + rowsHtml + '</div></div>';
    }

    // Where the listener is, for a book's chapter ticks: the player's position while the book is in it, and where it
    // stopped for details drawn while it played (a book's details are loaded afresh after a stop, with the server's
    // progress); otherwise the progress the details were loaded with. pos: the book position, when the caller has just
    // read it.
    function heardTo(d, pos) {
        var p = d.Book.Progress || {};
        if (detailIs(d.Book.Id) && (state.playing || d.heardTicks != null)) {
            d.heardTicks = pos != null ? pos : bookPos();
        }
        return d.heardTicks != null ? d.heardTicks : p.IsFinished ? Infinity : p.BookPositionTicks || 0;
    }

    // Ticked: heard to within a second of its end, or half of a shorter chapter ("End of chapter" pauses a moment early,
    // and a book's last reading can fall a little short of its length).
    function chapterHeard(c, heard) {
        return heard >= chapterEnd(c) - Math.min(TICKS, c.DurationTicks / 2);
    }

    // Chapters as Jellyfin lists an album's tracks: number, title, length, then played (listened up to here) and more.
    // The chapter playing now shows Jellyfin's equalizer in place of its number, as in its Now Playing list.
    function chapterRowsHtml(d) {
        var playingThis = playingBook(d.Book.Id);
        var heard = heardTo(d), live = d.heardTicks != null;
        var cur = playingThis ? (currentChapter() || {}).Index
            : live ? (heard >= d.Book.DurationTicks - TICKS ? -1 : indexAt(d.Chapters, heard))
            : (isStarted(d.Book) ? indexAt(d.Chapters, heard) : -1);
        var credits = 'Credits' + (cfg.SkipCredits ? ' · skipped unless picked' : ''), more = esc(L('ButtonMore', 'More'));
        return d.Chapters.map(function (c) {
            var done = chapterHeard(c, heard);
            var now = c.Index === cur;
            return listRowHtml({
                cls: 'focusable' + (now ? ' abp-current' : '') + (done ? ' abp-done' : '') + (c.IsCredits ? ' abp-credits' : ''),
                attrs: ' tabindex="0" data-chapter="' + c.Index + '"',
                lead: now && playingThis ? '<span class="playlistIndexIndicatorImage abp-eq' + (state.paused ? ' playlistIndexIndicatorPausedImage' : '') + '"></span>' : c.Index + 1,
                action: true,
                title: '<bdi>' + esc(c.Title) + '</bdi>',
                secondary: c.IsCredits ? credits : '',
                aside: fmt(c.DurationTicks),
                buttons: '<button type="button" class="listItemButton paper-icon-button-light emby-button" data-mark="' + c.Index + '" title="' + (done ? 'Listened' : 'Mark listened up to here') + '">' +
                        icon('check', playedIconClass(done)) + '</button>' +
                    '<button type="button" class="listItemButton itemAction paper-icon-button-light" data-chapter-menu="' + c.Index + '" title="' + more + '">' + icon('more_vert') + '</button>'
            });
        }).join('');
    }

    function bookmarkRowsHtml(d) {
        var del = esc(L('Delete', 'Delete'));
        return d.Bookmarks.map(function (bm) {
            var c = chapterAt({ file: bm.FileIndex, pos: bm.PositionTicks }, d.Chapters);
            return listRowHtml({
                cls: 'abp-bm focusable',
                attrs: ' tabindex="0" data-bm="' + esc(bm.Id) + '"',
                lead: icon('bookmark'),
                action: true,
                title: '<bdi>' + esc(bm.Note || 'Bookmark') + '</bdi>',
                secondary: c ? esc(c.Title) + ' \u00b7 ' + fmt(bm.BookPositionTicks - c.BookStartTicks) : '',
                aside: fmt(bm.BookPositionTicks),
                buttons: '<button type="button" class="listItemButton paper-icon-button-light abp-bm-del" data-bm-del="' + esc(bm.Id) + '" title="' + del + '">' + icon('delete') + '</button>'
            });
        }).join('');
    }

    // ------------------------------------------------------------------ book actions (cards, buttons, menus)

    // Marking it not played clears the listener's place, so only a book played still (ifFinished): what shows can be older
    // (a page's kept copy, loadScreen; a card), the book started again since.
    function togglePlayed(b) {
        var req = isFinished(b) ? api.del('Books/' + b.Id + '/Progress', { ifFinished: true }) : api.post('Books/' + b.Id + '/Finished');
        return req.then(function () {
            bookChanged(b.Id);
        }, function () { toast('Could not update progress'); });
    }

    function toggleFavorite(b) {
        var c = client();
        if (!c || !c.updateFavoriteStatus) {
            return Promise.resolve();
        }
        return request(function () {
            return c.updateFavoriteStatus(c.getCurrentUserId(), b.Id, !b.IsFavorite);
        }).then(function () {
            bookChanged(b.Id);
        }, function () { toast('Could not update favorites'); });
    }

    // The server is told first of all: it takes back a Mark played made by mistake (BookService.SetPosition). The book
    // playing here goes there too (seekBook, which keeps a Pause): jellyfin-web reports the playing file's place every
    // 10 s, paused or not (`playbackmanager.js` 12.4 lines 3348-3352), and the next report undid a place only posted. Up to
    // the book's end (its skipped end credits) nothing is left to hear: it is marked finished and stops, with no next book.
    // Not while another book's start is on its way: this one is on its way out (startMove).
    function markListened(b, c) {
        var to = chapterEnd(c), here = playingBook(b.Id) && !otherStart(), d = state.detail;
        var credits = here ? skippedCreditsStart(d) : -1;
        // A file Jellyfin hasn't measured counts for nothing in the book's length: with one from here on, its end isn't known.
        var whole = here && to >= (credits >= 0 ? credits : d.Book.DurationTicks) - TICKS && d.Files.slice(c.FileIndex).every(measured);
        var asked = whole ? api.post('Books/' + b.Id + '/Finished') : api.post('Books/' + b.Id + '/Position', null, { BookPositionTicks: to });
        if (whole) {
            state.endHandledFor = d.Book.Id; // no next book at this Stop
            stop(); // its stop report, wherever it comes, doesn't reopen the book (BookService.JustFinished)
        } else if (here && measured(d.Files[c.FileIndex])) {
            seekBook(to, true);
        }
        asked.then(function () {
            toast('Listened up to ' + c.Title);
            bookChanged(b.Id);
        }, function () {
            toast('Could not update progress');
            if (whole) {
                endAgain(d);
            }
        });
    }

    function saveBookmark(d, fileIndex, positionTicks, note) {
        return promptDialog({ title: 'Add bookmark', label: 'Note (optional)', value: note, submitText: L('Save', 'Save') }).then(function (text) {
            if (text === null) {
                return null;
            }
            return api.post('Books/' + d.Book.Id + '/Bookmarks', null, { FileIndex: fileIndex, PositionTicks: positionTicks, Note: text }, true).then(function () {
                toast('Bookmark added');
                bookChanged(d.Book.Id);
            }, function () { toast('Could not save bookmark'); });
        });
    }

    // A chapter picked from a list: moves the player when the book plays, otherwise starts the book there.
    // By its place: the list can be older than the player's.
    function playChapter(bookId, c) {
        if (playingBook(bookId)) {
            goTo(chapterStart(c));
        } else {
            playBook(bookId, chapterStart(c));
        }
    }

    // A chapter row's own buttons (listened up to here, its menu), on a book's page and in the player. Whether it was one.
    function chapterRowClick(d, t) {
        var mark = t.closest('[data-mark]');
        if (mark) {
            var c = d.Chapters[parseInt(mark.getAttribute('data-mark'), 10)];
            // A place only picked on the stopped player (seekBook) isn't heard: the server has the one before it.
            var before = state.pickedBook;
            if (chapterHeard(c, heardTo(d, before && bookAt(before)))) {
                toast('Already listened to ' + c.Title); // its place is kept: the chapter's menu can still go back there
            } else {
                markListened(d.Book, c);
            }
            return true;
        }
        var menu = t.closest('[data-chapter-menu]');
        if (menu) {
            chapterMenu(d, d.Chapters[parseInt(menu.getAttribute('data-chapter-menu'), 10)], menu);
            return true;
        }
        return false;
    }

    function playOrOpen(bookId) {
        if (playingBook(bookId)) {
            openPlayer();
            return Promise.resolve();
        }
        return playBook(bookId, {});
    }

    // A book's series and author, in its menus and on its page: "Go to series" and "More by …".
    function pushBookLinks(items, b) {
        if (b.Series) {
            items.push({ id: 'series', name: 'Go to series', icon: 'collections_bookmark' });
        }
        if (b.Author) {
            items.push({ id: 'author', name: 'More by ' + b.Author, icon: 'person' });
        }
    }

    function openBookLink(id, b, author) {
        return id === 'series' ? openSeries(b.Series, b.Author) : openBrowser({ libraryId: b.LibraryId, search: author || b.Author });
    }

    // The "⋮" menu of a book, with what Jellyfin's item menu would have for it.
    function bookMenu(b, anchor) {
        var started = isStarted(b), finished = isFinished(b);
        var items = [];
        items.push({ id: 'resume', name: playLabel(b), icon: 'play_arrow' });
        if (started || finished) {
            items.push({ id: 'restart', name: L('PlayFromBeginning', 'Play from beginning'), icon: 'replay' });
        }
        items.push({ id: 'open', name: 'Chapters and bookmarks', icon: 'list' });
        pushBookLinks(items, b);
        items.push({ divider: true });
        items.push({ id: 'played', name: playedLabel(finished), icon: finished ? 'remove_done' : 'check' });
        items.push({ id: 'favorite', name: favoriteLabel(b.IsFavorite), icon: b.IsFavorite ? 'heart_broken' : 'favorite' });
        if (cfg.IsAdmin) {
            items.push({ divider: true });
            items.push({ id: 'edit', name: L('EditMetadata', 'Edit metadata'), icon: 'edit' });
            items.push({ id: 'match', name: L('Identify', 'Identify'), icon: 'travel_explore' });
            items.push({ id: 'combine', name: combineTitle(b), icon: b.FileCount > 1 ? 'merge' : 'sync_alt' });
            items.push({ id: 'native', name: 'Open in Jellyfin', icon: 'open_in_new' });
        }
        return actionSheet({ items: items, anchor: anchor }).then(function (id) {
            switch (id) {
                case 'resume': return playOrOpen(b.Id);
                case 'restart': return restartBook(b);
                case 'open': return openBook(b.Id);
                case 'series':
                case 'author': return openBookLink(id, b);
                case 'played': return togglePlayed(b);
                case 'favorite': return toggleFavorite(b);
                case 'edit': return openEdit(b);
                case 'match': return openMatch(b);
                case 'combine': return openCombine(b);
                case 'native':
                    location.hash = detailsHref(b.Id) + '&abpNative=1';
                    return null;
            }
            return null;
        });
    }

    function restartBook(b) {
        return confirmDialog({
            title: L('PlayFromBeginning', 'Play from beginning'),
            text: 'Start "' + b.Title + '" from the beginning? Your current position will be cleared.',
            confirmText: L('Play', 'Play')
        }).then(function (ok) {
            if (ok) {
                return playBook(b.Id, { fromStart: true });
            }
            return null;
        });
    }

    // Clicks on cards anywhere (rows, grids): the card's book comes from the list it was drawn from.
    function cardClick(e, lookup) {
        var btn = e.target.closest('[data-card-act]');
        if (!btn) {
            return false;
        }
        var card = btn.closest('[data-book]');
        if (!card) {
            return false;
        }
        e.preventDefault();
        e.stopPropagation();
        var id = card.getAttribute('data-book');
        var b = (lookup && lookup(id)) || { Id: id, Title: '' };
        switch (btn.getAttribute('data-card-act')) {
            case 'play': playOrOpen(id); break;
            case 'played': togglePlayed(b); break;
            case 'favorite': toggleFavorite(b); break;
            case 'menu': bookMenu(b, btn); break;
            default: openBook(id);
        }
        return true;
    }

    // Cards in a container: clicks, plus the long press (context menu) that opens the menu on phones and TVs.
    function wireCards(container, lookup) {
        container.addEventListener('click', function (e) { cardClick(e, lookup); });
        container.addEventListener('contextmenu', function (e) {
            var card = e.target.closest('[data-book]');
            if (!card || hoverMenus()) {
                return;
            }
            e.preventDefault();
            var id = card.getAttribute('data-book');
            bookMenu((lookup && lookup(id)) || { Id: id, Title: '' }, card);
        });
    }

    // Progress, favourites or metadata changed: redraw what shows books.
    function refreshAll() {
        refreshShelf();
        if (shelves.fav && favVisible) {
            refreshFavorites(); // a hidden tab's row is fetched when it shows (watchFavorites)
        }
        // The page showing is fetched again now; the ones underneath it when they show again (dropScreen).
        screens.forEach(function (s) {
            if (!s.refresh) {
                return;
            }
            if (s.el.classList.contains('hide')) {
                s.stale = true;
            } else {
                s.refresh();
            }
        });
    }

    // The loaded book's details as they are now, the player at the same place in them: in its file, whichever number that
    // has now, or in the file of the same number when the files are others but as many (converted one by one). Combined, it
    // is where the server has the book: the old files' lengths can have been guesses, and what was picked was in those files.
    function showAgain(fresh) {
        var at = place(), old = state.detail.Files, p = fresh.Book.Progress;
        showDetail(fresh);
        var i = old[at.file] ? fileIndexOf(normId(old[at.file].ItemId)) : -1;
        if (i >= 0) {
            at.file = i;
        } else if (fresh.Files.length !== old.length || !fresh.Files[at.file]) {
            var on = p && p.IsStarted && !p.IsFinished;
            at = { file: on ? p.FileIndex : 0, pos: on ? p.PositionTicks : 0 };
            state.pickedBook = null;
        }
        state.fileIndex = at.file;
        state.pos = at.pos;
    }

    // After a change to a book (its progress, favourite, bookmarks, an admin's edit): its cached details are dropped, the
    // player's copy is loaded afresh if it is that book, and every page showing books redraws.
    function bookChanged(id) {
        delete detailCache[id];
        if (detailIs(id)) {
            reloadShown(id).catch(function () {});
        }
        refreshAll();
    }

    // The player's book, its details loaded afresh.
    function reloadShown(id) {
        return loadDetail(id, true).then(function (fresh) {
            if (!detailIs(id)) {
                return;
            }
            var owed = state.detail.owed;
            if (!owed) {
                // This device's speed and boost stay while the book plays on here: another device's are taken at a Play
                // (playBook).
                fresh.Settings = state.detail.Settings;
            }
            showAgain(fresh);
            if (owed) {
                applySavedSound();
            }
            render();
            tickSoon(); // its chapters, as the lock screen shows them and as moments to wake for
        });
    }

    // ------------------------------------------------------------------ home rows

    var shelfBooks = {}; // id -> book summary, for the cards' menus

    function makeShelf(key) {
        var shelf = el('<div class="verticalSection emby-scroller-container abp-shelf abp-shelf-' + key + '"></div>');
        wireRow(shelf);
        wireCards(shelf, function (id) { return shelfBooks[id]; });
        shelf.addEventListener('click', function (e) {
            var link = e.target.closest('[data-act="browse"]'), series = e.target.closest('[data-series]');
            if (link) {
                e.preventDefault();
                openBrowser(link.getAttribute('data-arg') ? { mode: link.getAttribute('data-arg') } : {});
            } else if (series) {
                openSeries(series.getAttribute('data-series'), series.getAttribute('data-author') || null);
            }
        });
        return shelf;
    }

    // mode: the library filter the title opens (none: a plain title); card: the card for each item (a book's by default).
    function fillShelf(key, title, items, mode, card) {
        var shelf = shelves[key] || (shelves[key] = makeShelf(key));
        if (!card) {
            items.forEach(function (b) { shelfBooks[b.Id] = b; });
        }
        var html = items.length ? rowHtml(title, items.map(card || function (b) { return cardHtml(b); }).join(''), mode ? { link: 'browse', linkArg: mode } : {}) : '';
        if (shelf.__abpHtml === html) {
            return; // unchanged: its cards, focus and scroll stay
        }
        shelf.__abpHtml = html;
        var kept = keepRowPlace(shelf);
        shelf.innerHTML = html;
        shelf.style.display = items.length ? '' : 'none'; // an empty row is hidden, as Jellyfin's are
        shelf.__abpUnmeasured = true;
        kept();
    }

    // A row about to be drawn again: how far it is scrolled, and what in it has the focus. The function returned puts
    // both back on the new markup. While anything plays the rows are drawn again about every 30 s (a book's progress is
    // in its card), which sent the row back to its start and left a TV remote's focus on nothing. The focus goes to the
    // same book's card (the same button of it), else to the card now in its place; to the row's title or arrow as before.
    function keepRowPlace(shelf) {
        var row = shelf.querySelector('.abp-scroller'), left = row ? row.scrollLeft : 0;
        var had = document.activeElement, cards = '[data-book], [data-series]';
        var idOf = function (c) { return c.getAttribute('data-book') || c.getAttribute('data-series'); };
        if (!had || had === shelf || !shelf.contains(had)) {
            had = null;
        }
        var card = had && had.closest(cards);
        var index = card ? Array.prototype.indexOf.call(shelf.querySelectorAll(cards), card) : -1;
        var part = !had || had === card ? null : keyOf(had);
        return function () {
            row = shelf.querySelector('.abp-scroller');
            if (row && left) {
                row.scrollLeft = left;
            }
            if (!had) {
                return;
            }
            var again = shelf;
            if (card) {
                var list = Array.prototype.slice.call(shelf.querySelectorAll(cards));
                again = list.filter(function (c) { return idOf(c) === idOf(card); })[0] || list[Math.min(index, list.length - 1)];
            }
            var to = again && ((part && again.querySelector(part)) || (card && again));
            if (to) {
                to.focus({ preventScroll: true });
            } else {
                focusShowing();
            }
        };
    }

    // A row's new markup has its arrows hidden (scrollButtonsHtml) until the row is measured, and a row drawn where
    // it doesn't show measures as empty (on a page Jellyfin hides, in a tab that isn't showing, or under one of
    // DogEar's own pages, which hide Jellyfin's: abp-cover in audiobooks.css): each row drawn since its last measure is
    // measured once it shows. After each draw, and from watchFavorites (each second and at DOM changes: a tab switch
    // and a page of DogEar's closing change only classes); nothing is read from the layout while no row waits.
    function measureShelves() {
        if (document.documentElement.classList.contains('abp-cover')) {
            return;
        }
        Object.keys(shelves).forEach(function (key) {
            var shelf = shelves[key];
            if (shelf && shelf.isConnected && isShown(shelf)) {
                measureIfUnmeasured(shelf);
            }
        });
    }

    // A row drawn or resized while it didn't show (updateScrollButtons marked it), measured now. The mark is cleared
    // after: a row that shows by its classes and still has no width (hidden some other way, by a theme's CSS say)
    // would mark itself again there, and be read at each DOM change and each second.
    function measureIfUnmeasured(section) {
        if (section.__abpUnmeasured) {
            updateScrollButtons(section);
            section.__abpUnmeasured = false;
        }
    }

    // A new book of a series the user is listening to, not in the library (Audible's cover and title, its place in the
    // series): it opens the series page, where it is marked New.
    function newBookCardHtml(n) {
        return '<button type="button" class="card overflowSquareCard card-hoverable abp-card abp-new-card itemAction" data-series="' + esc(n.Series) + '" data-author="' + esc(n.Author || '') + '">' +
            '<div class="cardBox cardBox-bottompadded"><div class="cardScalable">' +
                '<div class="cardPadder cardPadder-overflowSquare lazy-hidden-children">' + icon('headphones', 'cardImageIcon') + '</div>' +
                '<div class="cardImageContainer coveredImage cardContent' + coverClass(n.CoverUrl, n.Title) + '" role="img" aria-label="' + esc(n.Title + ', new in ' + n.Series) + '">' +
                    coverInner(n.CoverUrl) + '</div>' +
            '</div>' +
            '<div class="cardText cardTextCentered cardText-first"><bdi>' + esc(n.Title) + '</bdi></div>' +
            '<div class="cardText cardTextCentered cardText-secondary"><bdi>' + esc(seriesLine({ Series: n.Series, SeriesIndex: n.Sequence })) + '</bdi></div>' +
            '</div></button>';
    }

    function homeRowsOn(c) {
        return !!(c.ShowHomeShelf || c.ShowRecentlyAddedShelf || c.ShowNewInSeriesShelf || c.ShowListenAgainShelf);
    }

    // The rows once playback has stopped and the server has the last position (a stop asked, the player stopping, a book
    // marked finished): one refresh after the last of them, on a shown page.
    var refreshShelfSoon = shownTimer(refreshShelf, 1500).soon;

    // One request builds the rows. Titles as Jellyfin's own: "Continue Listening", "Recently Added in <library>". Asked
    // for while on their way (which may have left before the change this is for), once more after them.
    function refreshShelf() {
        if (shelfLoading) {
            shelfLoading = 'again';
            return;
        }
        if (!cfg || !homeRowsOn(cfg)) {
            return;
        }
        if (!isHome()) {
            shelfAt = 0; // off home: they're fetched on the way back (onRoute)
            return;
        }
        shelfLoading = true;
        shelfAt = Date.now();
        asking(shelfFailed);
        var forUser = knownUser;
        var early = earlyHome && elapsed(earlyHome.at) < 15000 ? earlyHome.promise : null;
        earlyHome = null; // used once; later refreshes ask again
        (early || api.get('Home', { limit: cfg.HomeShelfLimit })).then(function (home) {
            shelfFailed = null;
            shelfLoaded();
            if (knownUser !== forUser) {
                return; // asked for the user who has since signed out
            }
            homeSections = Array.isArray(home.Sections) ? home.Sections : null;
            fillShelf('cl', L('HeaderContinueListening', 'Continue Listening'), cfg.ShowHomeShelf ? home.ContinueListening : [], 'inprogress');
            fillShelf('ra', L('LatestFromLibrary', 'Recently Added in {0}', cfg.LibraryName || 'Audiobooks'), cfg.ShowRecentlyAddedShelf ? home.RecentlyAdded : [], 'recent');
            // The optional rows: made once they are turned on.
            if (cfg.ShowNewInSeriesShelf || shelves.ns) {
                fillShelf('ns', 'New in Your Series', cfg.ShowNewInSeriesShelf ? home.NewInSeries || [] : [], null, newBookCardHtml);
            }
            if (cfg.ShowListenAgainShelf || shelves.la) {
                fillShelf('la', 'Listen Again', cfg.ShowListenAgainShelf ? home.ListenAgain || [] : [], 'finished');
            }
            placeShelf();
        }, function () {
            // Refused (a server restarting) or not sent (a weak signal): asked again (eachSecond), the waits up to the
            // poll's 5 minutes.
            shelfFailed = failedNow(shelfFailed, 300000);
            shelfLoaded();
        });
    }

    function shelfLoaded() {
        var again = shelfLoading === 'again';
        shelfLoading = false;
        if (again) {
            refreshShelf();
        }
    }

    // ---- where the rows go on Jellyfin's home page

    // Jellyfin's home screen is a column of ten slots (.section0 … .section9, one more in the TV layout), filled in the
    // order set in Settings › Home › Home screen sections; unused slots stay as empty divs. Each plugin row goes directly
    // above the slot of its Jellyfin counterpart, so it follows that setting: Continue Listening above Jellyfin's
    // "Continue Listening", Recently Added above "Recently Added Media" (the "Recently Added in …" rows). The order comes
    // with the rows (Home.Sections, from the user's Jellyfin settings). A section set to None (or an unknown order)
    // leaves Continue Listening at the top and Recently Added under it. New in Your Series and Listen Again have no
    // counterpart: they follow them.
    function homeSlot(container, type) {
        var order = homeSections || [];
        var i = order.indexOf(type);
        if (i < 0) {
            return null;
        }
        // The TV layout puts library tiles first when no library section was chosen (homesections.js).
        if (isTvLayout() && order.indexOf('smalllibrarytiles') < 0 && order.indexOf('librarybuttons') < 0) {
            i++;
        }
        for (var c = container.firstElementChild; c; c = c.nextElementSibling) {
            if (c.classList.contains('section' + i)) {
                return c;
            }
        }
        return null;
    }

    // The home rows in order. Each goes directly above its Jellyfin slot; a row without one (New in Your Series, Listen
    // Again, and the others when their section is set to None) goes straight after the plugin row before it on the
    // page, else at the top.
    var HOME_ROWS = ['cl', 'ra', 'ns', 'la'];

    // The slot a row goes above. Jellyfin's own Continue Listening row (its audio resume list) marks its slot even
    // before the order is known.
    function shelfSpot(container, key) {
        if (key === 'cl') {
            var native = container.querySelector('.itemsContainer[data-monitor="audioplayback,markplayed"]');
            while (native && native.parentNode !== container) {
                native = native.parentNode;
            }
            return native || homeSlot(container, 'resumeaudio');
        }
        return key === 'ra' ? homeSlot(container, 'latestmedia') : null;
    }

    // The plugin row on the page that a row without a slot follows.
    function rowBefore(container, key) {
        for (var i = HOME_ROWS.indexOf(key) - 1; i >= 0; i--) {
            var row = shelves[HOME_ROWS[i]];
            if (row && row.parentNode === container) {
                return row;
            }
        }
        return null;
    }

    // Whether a node is a later plugin row without a slot: it follows this row, so it sits between this row and its slot.
    function followsRow(container, node, key) {
        for (var i = HOME_ROWS.indexOf(key) + 1; i < HOME_ROWS.length; i++) {
            if (shelves[HOME_ROWS[i]] === node) {
                return !shelfSpot(container, HOME_ROWS[i]);
            }
        }
        return false;
    }

    function shelfInPlace(container, key) {
        var row = shelves[key];
        if (row.parentNode !== container) {
            return false;
        }
        var spot = shelfSpot(container, key);
        if (!spot) {
            var before = rowBefore(container, key);
            return before ? row.previousSibling === before : container.firstChild === row;
        }
        var next = row.nextSibling;
        while (next && next !== spot && followsRow(container, next, key)) {
            next = next.nextSibling;
        }
        return next === spot;
    }

    // container: the home sections container, when the caller has found it already (see shelfWaiting).
    function placeShelf(container) {
        if (!isHome()) {
            return;
        }
        container = container || shown('.homeSectionsContainer');
        if (!container) {
            return;
        }
        HOME_ROWS.forEach(function (key) { // in order: a row may follow the one before it
            var row = shelves[key];
            if (!row || shelfInPlace(container, key)) {
                return;
            }
            var spot = shelfSpot(container, key), before = !spot && rowBefore(container, key);
            container.insertBefore(row, spot || (before ? before.nextSibling : container.firstChild));
        });
        measureShelves();
    }

    // Cheap check run on every DOM change: a row was wiped by a re-render, or isn't above its slot any more.
    function shelfMisplaced() {
        if (!isHome()) {
            return false;
        }
        var container = null;
        return HOME_ROWS.some(function (key) {
            var row = shelves[key];
            if (!row || !row.firstChild) { // an empty row has no markup (fillShelf)
                return false;
            }
            if (!row.isConnected) {
                return true;
            }
            container = container || shown('.homeSectionsContainer');
            return !!container && !shelfInPlace(container, key);
        });
    }

    // The container for rows that have their books but aren't on the page (home showing for the first time, or Jellyfin
    // rebuilding its sections), on every DOM change. Jellyfin fills the container with its slots and names it in one
    // step (homesections.js 12.4 loadSections), so the rows can go up with them. records: the DOM changes; only one
    // that added something can have brought the container.
    function shelfWaiting(records) {
        var waiting = HOME_ROWS.some(function (key) {
            var row = shelves[key];
            return row && row.firstChild && !row.isConnected;
        });
        if (!waiting || !records.some(function (r) { return r.addedNodes.length; }) || !isHome()) {
            return null;
        }
        return shown('.homeSectionsContainer');
    }

    // ------------------------------------------------------------------ the Favorites tab
    // Jellyfin's Favorites tab lists favourites by type, and audiobooks (AudioBook items and book folders) are not
    // among its types, so the plugin adds an "Audiobooks" row in its markup, directly after Jellyfin's "Books" row.

    var FAVORITES_LIMIT = 20; // Jellyfin's favourites rows show 20 items
    var favLoading = false, favVisible = false, favFailed = null; // favLoading, favFailed: as shelfLoading, shelfFailed

    function favoritesTab() {
        return shown('.homePage #favoritesTab .sections');
    }

    function refreshFavorites() {
        if (favLoading) {
            favLoading = 'again';
            return;
        }
        if (!cfg) {
            return;
        }
        favLoading = true;
        asking(favFailed);
        var forUser = knownUser;
        api.get('Books', { filter: 'favorites' }).then(function (books) {
            favFailed = null;
            favLoaded();
            if (knownUser !== forUser) {
                return;
            }
            // Jellyfin sorts favourites by series, then name.
            books.sort(function (a, b) {
                return compareNames(a.Series || a.Title, b.Series || b.Title) || inSeriesOrder(a, b);
            });
            fillShelf('fav', L('HeaderAudioBooks', 'Audiobooks'), books.slice(0, FAVORITES_LIMIT), 'favorites');
            placeFavorites();
            measureShelves();
        }, function () {
            favFailed = failedNow(favFailed);
            favLoaded();
        });
    }

    function favLoaded() {
        var again = favLoading === 'again';
        favLoading = false;
        if (again) {
            refreshFavorites();
        }
    }

    function placeFavorites(tab) {
        var container = tab || favoritesTab(), row = shelves.fav;
        if (!container || !row) {
            return;
        }
        var anchor = container.querySelector('a[href*="type=Book&"]');
        if (!anchor && isTvLayout()) {
            // The TV layout's titles aren't links (favorites.js 12.4, 303-307): the section named Books.
            var name = L('Books', 'Books');
            anchor = Array.prototype.filter.call(container.querySelectorAll('.sectionTitle'), function (t) { return t.textContent.trim() === name && !row.contains(t); })[0];
        }
        while (anchor && anchor.parentNode !== container) {
            anchor = anchor.parentNode;
        }
        if (anchor) {
            if (anchor.nextSibling !== row) {
                container.insertBefore(row, anchor.nextSibling);
            }
        } else if (row.parentNode !== container) {
            container.appendChild(row);
        }
    }

    // Like Jellyfin's rows, the row refreshes each time the tab is shown, and again after a failure.
    // Only home has the tab (Jellyfin keeps the home page, hidden, under other pages).
    function watchFavorites() {
        measureShelves();
        var tab = isHome() ? favoritesTab() : null, shown = !!tab;
        if (shown && (!favVisible || due(favFailed))) {
            refreshFavorites();
        }
        favVisible = shown;
        if (shown && shelves.fav && shelves.fav.parentNode !== tab) {
            placeFavorites(tab);
        }
    }

    // ------------------------------------------------------------------ the book page (Jellyfin's item detail page)

    function detailImageHtml(b) {
        var url = imageUrl(b, 360);
        if (!url) {
            return '';
        }
        return '<div class="card squareCard"><div class="cardBox"><div class="cardScalable">' +
            '<div class="cardPadder cardPadder-square">' + icon('headphones', 'cardImageIcon') + '</div>' +
            '<div class="cardImageContainer coveredImage cardContent" style="cursor:default;"><img class="abp-img" alt="" src="' + esc(url) + '"></div>' +
            '</div></div></div>';
    }

    // How often the user listened to the end: "Finished once", "Finished twice", "Finished 3 times".
    function timesFinishedText(n) {
        return n > 0 ? 'Finished ' + (n === 1 ? 'once' : n === 2 ? 'twice' : n + ' times') : null;
    }

    // The top of a detail page: backdrop, cover, name, misc info and the round buttons, as Jellyfin lays them out.
    function detailTopHtml(o) {
        var mobileBackdrop = isMobileLayout() && o.backdrop ? ' style="background-image:url(&quot;' + esc(o.backdrop) + '&quot;)"' : '';
        return '<div class="itemBackdrop"' + mobileBackdrop + '></div>' +
            '<div class="detailPageWrapperContainer"><div class="detailPagePrimaryContainer">' +
                '<div class="detailImageContainer hide-mobile">' + o.image + '</div>' +
                '<div class="detailRibbon padded-left padded-right">' +
                    '<div class="infoWrapper">' +
                        '<div class="detailImageContainer hide-desktop hide-tv">' + o.image + '</div>' +
                        // As Jellyfin names an audiobook: the title large, the author under it in bold.
                        '<div class="nameContainer"><h1 class="parentName focuscontainer-x"><bdi>' + esc(o.name) + '</bdi></h1>' +
                            (o.parent ? '<h3 class="itemName infoText subtitle focuscontainer-x"><bdi>' + o.parent + '</bdi></h3>' : '') + '</div>' +
                        '<div class="itemMiscInfo itemMiscInfo-primary" style="margin-bottom:0.6em;">' +
                            o.misc.filter(Boolean).map(function (m) { return '<div class="mediaInfoItem">' + esc(m) + '</div>'; }).join('') + '</div>' +
                    '</div>' +
                    '<div class="mainDetailButtons focuscontainer-x">' + o.buttons + '</div>' +
                '</div>' +
                '<div class="detailPagePrimaryContent padded-right"><div class="detailSection">' + o.content + '</div></div>' +
            '</div></div>' +
            '<div class="detailPageSecondaryContainer padded-left padded-bottom-page">' + (o.secondary || '') + '</div>';
    }

    function linkButton(act, text, arg) {
        return '<a href="#" class="button-link emby-button" style="color:inherit;" data-act="' + act + '"' + (arg != null ? ' data-arg="' + esc(arg) + '"' : '') + '>' + esc(text) + '</a>';
    }

    // Jellyfin's "Genres / Directors / Writers" lines under the overview.
    function detailsGroup(rows) {
        rows = rows.filter(function (r) { return r && r.value; });
        if (!rows.length) {
            return '';
        }
        return '<div class="itemDetailsGroup">' + rows.map(function (r) {
            return '<div class="detailsGroupItem"><div class="label">' + esc(r.label) + '</div><div class="content focuscontainer-x">' + r.value + '</div></div>';
        }).join('') + '</div>';
    }

    // open: the listener has it opened (s.view.overview).
    function overviewHtml(text, open) {
        if (!text) {
            return '';
        }
        return '<div class="detailSectionContent"><p class="overview' + (open ? '' : ' detail-clamp-text') + '"><bdi>' + esc(text).replace(/\n/g, '<br>') + '</bdi></p>' +
            '<div class="overview-controls"><a href="#" class="overview-expand emby-button' + (open ? '' : ' hide') + '" data-act="overview">' + esc(overviewLink(open)) + '</a></div></div>';
    }

    function overviewLink(open) {
        return open ? L('ShowLess', 'Show less') : L('ShowMore', 'Show more');
    }

    // As Jellyfin does: "Show more" only when the clamped overview actually overflows. An open one overflows nothing, and
    // keeps its "Show less".
    function checkOverview(page) {
        var ov = page.querySelector('.overview'), btn = page.querySelector('.overview-expand');
        if (ov && btn && ov.classList.contains('detail-clamp-text')) {
            btn.classList.toggle('hide', Math.abs(ov.scrollHeight - ov.offsetHeight) <= 2);
        }
    }

    SCREENS.book = function (s) {
        var id = s.arg.id;
        s.books = {};
        s.refresh = function () {
            return loadScreen(s, loadDetail(id, true), drawBook, 'this book');
        };
        s.el.addEventListener('click', function (e) { bookPageClick(s, e); });
        wireCards(s.el, function (bid) { return s.books[bid]; });
        if (!s.later.page && detailIs(id) && !state.detail.owed) {
            s.later.page = JSON.stringify(state.detail); // the book in the player (Go to book): its details are here
        }
        s.refresh();
    };

    function drawBook(s, d) {
        var b = d.Book;
        s.detail = d;
        s.books[b.Id] = b;
        var started = isStarted(b), finished = isFinished(b);
        var narrators = d.People.filter(function (x) { return x.Role === 'Narrator'; });
        var people = d.People.filter(function (x) { return x.Id; });
        var content = overviewHtml(d.Overview, s.view.overview) +
            detailsGroup([
                b.Author ? { label: L('Author', 'Author'), value: b.Author.split(/\s*[,&]\s*/).map(function (a) { return linkButton('author', a, a); }).join(', ') } : null,
                b.Series ? { label: L('Series', 'Series'), value: linkButton('series', seriesLine(b)) } : null,
                narrators.length ? { label: 'Narrator', value: narrators.map(function (n) { return n.Id ? '<a href="' + esc(detailsHref(n.Id)) + '" class="button-link emby-button" style="color:inherit;">' + esc(n.Name) + '</a>' : esc(n.Name); }).join(', ') } : null,
                d.Genres.length ? { label: L(d.Genres.length > 1 ? 'Genres' : 'Genre', d.Genres.length > 1 ? 'Genres' : 'Genre'), value: d.Genres.map(esc).join(', ') } : null
            ]) +
            listSection('Chapters', chapterRowsHtml(d), 'abp-chapters') +
            (d.Bookmarks.length ? listSection('Bookmarks', bookmarkRowsHtml(d), 'abp-bookmarks') : '');
        s.el.innerHTML = detailTopHtml({
            backdrop: imageUrl(b, 800),
            image: detailImageHtml(b),
            name: b.Title,
            parent: b.Author ? linkButton('author', b.Author, b.Author) : '',
            misc: [b.Year ? String(b.Year) : null, human(b.DurationTicks), d.Chapters.length > 1 ? d.Chapters.length + ' chapters' : null, started ? leftLabel(b) : null, timesFinishedText(b.TimesFinished)],
            buttons: detailButton('resume', 'play_arrow', playLabel(b), 'btnPlay') +
                (started || finished ? detailButton('restart', 'replay', L('PlayFromBeginning', 'Play from beginning'), 'btnReplay') : '') +
                detailButton('played', 'check', playedLabel(finished), 'btnPlaystate', playedIconClass(finished)) +
                detailButton('favorite', 'favorite', favoriteLabel(b.IsFavorite), 'btnUserRating', favoriteIconClass(b.IsFavorite)) +
                detailButton('more', 'more_vert', L('ButtonMore', 'More'), 'btnMoreCommands'),
            content: content,
            secondary: '<div class="abp-series-row"></div><div class="abp-missing"></div>' +
                (people.length ? '<div class="verticalSection detailVerticalSection emby-scroller-container abp-people">' +
                    rowHtml(L('People', 'People'), people.map(personCardHtml).join(''), { inPage: true }) + '</div>' : '')
        });
        var peopleRow = s.el.querySelector('.abp-people');
        if (peopleRow) {
            wireRow(peopleRow);
        }
        setTimeout(function () { checkOverview(s.el); }, 0);
        if (b.Series) {
            seriesRow(s, b);
        }
    }

    // "More from <series>": the other books of the series as a card row, then the ones not in the library.
    function seriesRow(s, b) {
        laterPart(s, 'Books', seriesQuery(b.Series, b.Author), '.abp-series-row', function (box, books) {
            sortSeries(books);
            books.forEach(function (x) { s.books[x.Id] = x; });
            var others = books.filter(function (x) { return x.Id !== b.Id; });
            box.className = others.length ? 'verticalSection detailVerticalSection emby-scroller-container abp-series-row' : 'abp-series-row';
            box.innerHTML = others.length ? rowHtml('More from ' + b.Series, others.map(function (x) { return cardHtml(x); }).join(''), { inPage: true, link: 'series' }) : '';
            if (others.length) {
                wireRow(box);
            }
        });
        missingBooks(s, b.Series, b.Author);
    }

    function bookPageClick(s, e) {
        var d = s.detail;
        var t = e.target;
        if (!d || t.closest('.card')) {
            return; // cards handle themselves (and person cards are plain links)
        }
        var b = d.Book;
        var del = t.closest('.abp-bm-del');
        if (del) {
            var row = del.closest('[data-bm]');
            api.del('Books/' + b.Id + '/Bookmarks/' + row.getAttribute('data-bm')).then(function () {
                redraw(s.el, function () { row.remove(); });
                bookChanged(b.Id); // drawn again: the last one's section goes
            }, function () { toast('Could not delete the bookmark'); });
            return;
        }
        if (chapterRowClick(d, t)) {
            return;
        }
        var bm = t.closest('[data-bm]');
        if (bm) {
            var mark = d.Bookmarks.filter(function (x) { return x.Id === bm.getAttribute('data-bm'); })[0];
            playBook(b.Id, placeStart(d, { file: mark.FileIndex, pos: mark.PositionTicks }));
            return;
        }
        var ch = t.closest('[data-chapter]');
        if (ch) {
            playChapter(b.Id, d.Chapters[parseInt(ch.getAttribute('data-chapter'), 10)]);
            return;
        }
        var act = t.closest('[data-act]');
        if (!act) {
            return;
        }
        e.preventDefault();
        switch (act.getAttribute('data-act')) {
            case 'resume': playOrOpen(b.Id); break;
            case 'restart': restartBook(b); break;
            case 'played': togglePlayed(b); break;
            case 'favorite': toggleFavorite(b); break;
            case 'more': bookMenu(b, act); break;
            case 'series':
            case 'author': openBookLink(act.getAttribute('data-act'), b, act.getAttribute('data-arg')); break;
            case 'overview':
                s.view.overview = !s.el.querySelector('.overview').classList.toggle('detail-clamp-text');
                act.textContent = overviewLink(s.view.overview);
                break;
        }
    }

    // ------------------------------------------------------------------ a chapter's menu and the chapter editor (admins)

    function chapterMenu(d, c, anchor) {
        var playingThis = playingBook(d.Book.Id), at = placeToSend();
        var here = at.pos, hereInBook = playingThis ? bookAt(at) : 0, firstOfFile = !d.Chapters[c.Index - 1] || d.Chapters[c.Index - 1].FileIndex !== c.FileIndex;
        var items = [
            { id: 'play', name: L('Play', 'Play'), icon: 'play_arrow' },
            { id: 'mark', name: 'Mark listened up to here', icon: 'check' },
            { id: 'bookmark', name: 'Add bookmark here', icon: 'bookmark_add' }
        ];
        if (cfg.IsAdmin) {
            items.push({ divider: true }, { id: 'rename', name: 'Rename chapter', icon: 'edit' });
            if (chaptersAreMarks(d)) {
                // Its start moves to where the book is playing, between the chapters around it in the same file (a file's
                // first chapter starts the file).
                var prev = d.Chapters[c.Index - 1], next = d.Chapters[c.Index + 1];
                if (playingThis && at.file === c.FileIndex && !firstOfFile && here > prev.StartTicks
                    && here !== c.StartTicks && (!next || next.FileIndex !== c.FileIndex || here < next.StartTicks)) {
                    items.push({ id: 'move', name: 'Move start here', asideText: fmt(hereInBook), icon: 'my_location' });
                }
                if (d.Chapters.some(function (x) { return x.FileIndex === c.FileIndex && x.Index !== c.Index; })) {
                    items.push({ id: 'delete', name: 'Delete chapter', icon: 'delete' });
                }
            }
        }
        return actionSheet({ anchor: anchor, items: items }).then(function (id) {
            var list = chapterEdits(d);
            if (id === 'rename') {
                return promptDialog({ title: 'Rename chapter', label: 'Title', value: c.Title, submitText: L('Save', 'Save') }).then(function (text) {
                    if (text !== null && text.trim() !== c.Title) {
                        list[c.Index].Title = text.trim();
                        return saveChapters(d, list, 'Chapter renamed');
                    }
                    return null;
                });
            } else if (id === 'move') {
                var near = chapterTooClose(d, c.FileIndex, here, c.Index);
                if (near) {
                    toast(tooCloseText(near));
                    return null;
                }
                list[c.Index].StartTicks = here;
                return saveChapters(d, list, 'Chapter moved');
            } else if (id === 'delete') {
                return confirmDialog({
                    title: 'Delete chapter',
                    // A file's first chapter: the next one then starts the file.
                    text: 'Delete "' + c.Title + '"? Its time joins the chapter ' + (firstOfFile ? 'after' : 'before') + ' it.',
                    confirmText: L('Delete', 'Delete')
                }).then(function (ok) {
                    if (ok) {
                        list.splice(c.Index, 1);
                        return saveChapters(d, list, 'Chapter deleted');
                    }
                    return null;
                });
            }
            if (id === 'play') {
                playChapter(d.Book.Id, c);
            } else if (id === 'mark') {
                markListened(d.Book, c);
            } else if (id === 'bookmark') {
                saveBookmark(d, c.FileIndex, c.StartTicks, c.Title);
            }
        });
    }

    // The book's chapters as the server takes them back: the whole list, changed.
    function chapterEdits(d) {
        return d.Chapters.map(function (x) { return { FileIndex: x.FileIndex, StartTicks: x.StartTicks, Title: x.Title }; });
    }

    // Chapters marked inside the files can be added, moved and deleted; a book whose chapters are its files can only
    // rename them.
    function chaptersAreMarks(d) {
        return d.Book.FileCount <= 1 || !!d.HasEmbeddedChapters;
    }

    // The shortest chapter an edit can make (the server's BookService.MinChapterTicks).
    var MIN_CHAPTER_TICKS = 2 * TICKS;

    // What a chapter starting at `at` in this file would be less than MIN_CHAPTER_TICKS from: a chapter's title (not
    // `skip`, the chapter being moved), 'the end of its file', or null when it is far enough from both.
    function chapterTooClose(d, fileIndex, at, skip) {
        var near = d.Chapters.filter(function (x) {
            return x.FileIndex === fileIndex && x.Index !== skip && Math.abs(x.StartTicks - at) < MIN_CHAPTER_TICKS;
        })[0];
        var file = d.Files[fileIndex];
        return near ? '"' + near.Title + '"' : file && measured(file) && file.RuntimeTicks - at < MIN_CHAPTER_TICKS ? 'the end of its file' : null;
    }

    function tooCloseText(near) {
        return 'Too close to ' + near + ': a chapter is at least 2 seconds long';
    }

    // A chapter starting where the book is playing (the moment it was asked for).
    function addChapterHere() {
        var d = state.detail, here = placeToSend(), fileIndex = here.file, at = here.pos, c = currentChapter();
        if (d.Chapters.some(function (x) { return x.FileIndex === fileIndex && x.StartTicks === at; })) {
            toast('A chapter already starts here');
            return Promise.resolve();
        }
        var near = chapterTooClose(d, fileIndex, at, -1);
        if (near) {
            toast(tooCloseText(near));
            return Promise.resolve();
        }
        return promptDialog({
            title: 'Add chapter here', label: 'Title', submitText: L('Add', 'Add'),
            description: 'Starts at ' + fmt(fileStart(fileIndex) + at) + (c ? ', in "' + c.Title + '"' : '') + '.'
        }).then(function (text) {
            if (text === null) {
                return null;
            }
            var list = chapterEdits(d);
            list.push({ FileIndex: fileIndex, StartTicks: at, Title: text.trim() });
            return saveChapters(d, list, 'Chapter added');
        });
    }

    // Details whose chapters were changed since (edited: their refresh failed, or is on its way) are the old list: saved,
    // it would undo that change. So would ones Jellyfin couldn't read (ChaptersUnread) lose the files' own.
    function saveChapters(d, list, done) {
        var id = d.Book.Id;
        if (d.edited || d.ChaptersUnread) {
            toast(d.edited ? 'The chapters have changed. Please try again.' : 'The chapters couldn\'t be read. Please try again.');
            bookChanged(id);
            return Promise.resolve();
        }
        return api.post('Books/' + id + '/Chapters', null, { Chapters: list, From: chapterEdits(d) }).then(function () {
            toast(done);
            d.edited = true;
            if (detailIs(id)) {
                state.detail.edited = true;
            }
            bookChanged(id);
        }, function (err) {
            var refused = err && err.status === 400;
            if (refused) {
                bookChanged(id); // the list edited may be an old one (changed on another device): the book's own again
            }
            return toastWhy(err, refused ? 'These chapters can\'t be saved' : 'Could not save the chapters');
        });
    }

    // ------------------------------------------------------------------ the series page

    SCREENS.series = function (s) {
        var name = s.arg.series, author = s.arg.author;
        s.books = {};
        var load = function () {
            return loadScreen(s, api.get('Books', seriesQuery(name, author)), function (sc, books) { drawSeries(sc, sortSeries(books)); }, 'this series');
        };
        s.refresh = load;
        wireCards(s.el, function (id) { return s.books[id]; });
        s.el.addEventListener('click', function (e) {
            var act = e.target.closest('[data-act]');
            if (!act || e.target.closest('.card')) {
                return;
            }
            e.preventDefault();
            if (act.getAttribute('data-act') === 'next') {
                playOrOpen(act.getAttribute('data-arg'));
            } else if (act.getAttribute('data-act') === 'author') {
                openBrowser({ search: author });
            }
        });
        load();
    };

    function drawSeries(s, books) {
        var name = s.arg.series, author = s.arg.author;
        books.forEach(function (b) { s.books[b.Id] = b; });
        var finished = books.filter(isFinished).length;
        var next = books.filter(isStarted)[0] || books.filter(function (b) { return !isFinished(b); })[0];
        var total = books.reduce(function (t, b) { return t + (b.DurationTicks || 0); }, 0);
        var cover = next || books[0];
        s.el.innerHTML = detailTopHtml({
            backdrop: cover ? imageUrl(cover, 800) : null,
            image: cover ? detailImageHtml(cover) : '',
            name: name,
            parent: author ? linkButton('author', author) : '',
            misc: [countText(books.length, 'book', 'books'), finished ? finished + ' finished' : null, human(total)],
            buttons: next ? detailButton('next', 'play_arrow', (isStarted(next) ? 'Continue: ' : 'Start: ') + next.Title, 'btnPlay').replace('data-act="next"', 'data-act="next" data-arg="' + esc(next.Id) + '"') : '',
            content: '',
            // Full width under the cover, as Jellyfin lists a collection's items.
            secondary: '<div class="verticalSection detailVerticalSection"><h2 class="sectionTitle sectionTitle-cards padded-right">' + esc(L('Books', 'Books')) + '</h2>' +
                '<div class="itemsContainer vertical-wrap padded-right abp-grid">' + gridCards(books) + '</div></div>' +
                '<div class="abp-missing padded-right"></div>'
        });
        missingBooks(s, name, author);
    }

    // ------------------------------------------------------------------ the library page

    // Collapsed groups are remembered per grouping (author, series, narrator, genre, title).
    function collapsedSet(group) {
        try {
            return JSON.parse(store('browser.collapsed.' + group) || '[]');
        } catch (e) {
            return [];
        }
    }

    function searchText(st) {
        return st.search.trim().toLowerCase();
    }

    // The groups shown collapsed: the ones remembered or, while searching (every match shows then), those collapsed since
    // the search was typed.
    function collapsedNow(st) {
        var text = searchText(st), shut = st.searchShut;
        if (!text) {
            return collapsedSet(st.group);
        }
        return shut && shut.text === text && shut.group === st.group ? shut.list : [];
    }

    // Collapses (or expands) these groups, for later too.
    function collapse(st, keys, shut) {
        var change = function (list) {
            return list.filter(function (x) { return keys.indexOf(x) < 0; }).concat(shut ? keys : []);
        };
        if (searchText(st)) {
            st.searchShut = { text: searchText(st), group: st.group, list: change(collapsedNow(st)) };
        }
        var kept = change(collapsedSet(st.group));
        store('browser.collapsed.' + st.group, kept.length ? JSON.stringify(kept) : null);
    }

    var GROUPS = [
        { id: 'author', name: 'Authors' },
        { id: 'series', name: 'Series' },
        { id: 'narrator', name: 'Narrators' },
        { id: 'genre', name: 'Genres' },
        { id: 'title', name: 'Books' }
    ];

    // Built when the menu opens: jellyfin-web hands over its translations only after this script has loaded.
    function filterModes() {
        return [
            { id: 'all', name: 'All' },
            { id: 'inprogress', name: 'In progress' },
            { id: 'unplayed', name: L('Unplayed', 'Unplayed') },
            { id: 'finished', name: L('Played', 'Played') },
            { id: 'recent', name: 'Recently added' },
            { id: 'favorites', name: L('Favorites', 'Favorites') }
        ];
    }

    function groupKeys(b, group) {
        switch (group) {
            case 'author': return [b.Author || 'Unknown author'];
            case 'series': return [b.Series || 'Standalone'];
            case 'narrator': return b.Narrators && b.Narrators.length ? b.Narrators : ['Unknown narrator'];
            case 'genre': return b.Genres && b.Genres.length ? b.Genres : ['No genre'];
            default: return [(b.Title.charAt(0) || '#').toUpperCase()];
        }
    }

    function nameOf(list, id) {
        for (var i = 0; i < list.length; i++) {
            if (list[i].id === id) {
                return list[i].name;
            }
        }
        return '';
    }

    function toolButton(act, iconName, title) {
        return '<button type="button" class="abp-tool" data-act="' + act + '" title="' + esc(title) + '">' + icon(iconName) + '</button>';
    }

    // Laid out like Jellyfin's library page: the view title with its menu and the item count on the left, the tool
    // buttons on the right, then the cards; here in collapsible groups (author, series, …) that are remembered.
    SCREENS.browser = function (s) {
        var opts = s.arg || {};
        // What is picked, as it was left. Collapsed while searching: searchShut (collapse).
        var st = s.view = Object.assign({ group: store('browser.group') || 'author', mode: opts.mode || 'all', search: opts.search || '' }, s.view);
        var lib = s.lib = { all: [], withPeople: false, shownKeys: [], groups: {} };
        if (!nameOf(GROUPS, st.group)) {
            st.group = 'author';
        }
        s.el.innerHTML = browserToolbarHtml(st) + '<div class="abp-groups"></div>';
        var filter = s.el.querySelector('.abp-filter');

        // Redraws once typing pauses: a big library is a lot of cards to rebuild for every letter.
        var typing = null;
        filter.addEventListener('input', function () {
            clearTimeout(typing);
            typing = setTimeout(function () {
                st.search = filter.value;
                drawBrowser(s);
            }, 150);
        });
        wireCards(s.el, function (id) {
            for (var i = 0; i < lib.all.length; i++) {
                if (lib.all[i].Id === id) {
                    return lib.all[i];
                }
            }
            return null;
        });
        s.el.addEventListener('click', function (e) { browserClick(s, e); });
        s.refresh = function () {
            return loadBrowser(s);
        };
        s.refresh();
    };

    function browserToolbarHtml(st) {
        return '<div class="abp-toolbar padded-left padded-right">' +
                '<button type="button" class="abp-view-button" data-act="group" title="' + esc(L('ButtonMore', 'More')) + '"><span class="abp-view-title"></span>' + icon('arrow_drop_down') + '</button>' +
                '<span class="abp-chip abp-count"></span>' +
                '<span class="abp-toolbar-spacer"></span>' +
                '<div class="abp-searchbox' + (st.search ? '' : ' hide') + '"><input type="search" class="emby-input abp-filter" placeholder="' + esc(L('Search', 'Search')) + '" value="' + esc(st.search) + '"></div>' +
                '<div class="abp-tool-group">' +
                    toolButton('search', 'search', L('Search', 'Search')) +
                    toolButton('filter', 'filter_alt', L('Filter', 'Filter')).replace('</button>', '<span class="abp-badge hide"></span></button>') +
                '</div>' +
                '<div class="abp-tool-group">' +
                    toolButton('expand-all', 'unfold_more', 'Expand all') +
                    toolButton('collapse-all', 'unfold_less', 'Collapse all') +
                '</div>' +
                '<div class="abp-tool-group">' + toolButton('stats', 'insights', 'Listening stats') + '</div>' +
            '</div>';
    }

    // The library's books: with their narrators (people) where they show or are searched, and from then on.
    function loadBrowser(s) {
        var st = s.view, lib = s.lib, opts = s.arg || {};
        var people = lib.withPeople = lib.withPeople || st.group === 'narrator' || !!searchText(st);
        var q = opts.libraryId ? { libraryId: opts.libraryId } : {};
        if (people) {
            q.people = true;
        }
        return newestLoad(s, api.get('Books', q)).then(function (books) {
            spinner(false); // Try again's (drawFailed)
            if (s.closed) {
                return;
            }
            books.forEach(function (b) {
                // What a search looks in, lower-cased once per load rather than on every key typed.
                b.searchText = [b.Title, b.Author, b.Series].concat(b.Narrators || [], b.Genres || []).filter(Boolean).join('\n').toLowerCase();
            });
            lib.all = books;
            lib.narrators = !!people; // what is shown has them; withPeople: they are there or asked for
            lib.withPeople = lib.withPeople || lib.narrators;
            drawBrowser(s);
        }, function (err) {
            spinner(false);
            if (s.closed) {
                return;
            }
            lib.withPeople = !!lib.narrators; // else asked for again at the next draw
            if (keptDrawn(s, err, 'audiobooks')) {
                // What was drawn meanwhile without the narrators, where they are what is asked for, would be wrong.
                if (people && !lib.narrators && (st.group === 'narrator' || s.el.querySelector('.abp-groups .abp-empty'))) {
                    drawFailed(s, s.el.querySelector('.abp-groups'), 'the narrators');
                }
                return;
            }
            s.el.querySelector('.abp-count').classList.add('hide');
            drawFailed(s, s.el.querySelector('.abp-groups'), 'audiobooks');
        });
    }

    // ---- drawing its groups, and the page's clicks

    function drawBrowser(s) {
        if (!s.closed) { // closed: typing or a menu's answer came late
            redraw(s.el.querySelector('.abp-groups'), function () { drawGroups(s); });
            if (s.drawn) { // answered (newestLoad)
                settle(s);
            }
        }
    }

    function drawGroups(s) {
        var st = s.view, lib = s.lib, wrap = s.el.querySelector('.abp-groups');
        var qtext = searchText(st);
        if ((st.group === 'narrator' || qtext) && !lib.withPeople) {
            loadBrowser(s); // narrators come from the server on request (they cost a lookup per book the first time)
        }
        s.el.querySelector('.abp-view-title').textContent = nameOf(GROUPS, st.group);
        s.el.querySelector('.abp-badge').classList.toggle('hide', st.mode === 'all');
        if (!s.drawn) {
            return; // no answer yet (newestLoad): the library isn't known to be empty
        }
        var list = lib.all.filter(function (b) {
            if (st.mode === 'inprogress' && !isStarted(b)) { return false; }
            if (st.mode === 'unplayed' && b.Progress && b.Progress.IsStarted) { return false; }
            if (st.mode === 'finished' && !isFinished(b)) { return false; }
            if (st.mode === 'favorites' && !b.IsFavorite) { return false; }
            return !qtext || b.searchText.indexOf(qtext) >= 0;
        });
        if (st.mode === 'recent') {
            list = list.slice().sort(function (a, b) { return (b.DateAdded || '').localeCompare(a.DateAdded || ''); }).slice(0, 50);
        }
        var count = s.el.querySelector('.abp-count');
        count.textContent = list.length;
        count.classList.toggle('hide', !lib.all.length);
        if (!list.length) {
            wrap.innerHTML = emptyHtml(lib.all.length
                ? 'Nothing matches.'
                : 'No audiobooks found. Books need to be in a library with content type “Books”.');
            lib.shownKeys = [];
            return;
        }
        // No prototype: an author, series, narrator or genre named "constructor" or "__proto__" is a group like any
        // other (in a plain object it met Object's own, and the page stayed blank).
        var groups = Object.create(null), order = [];
        list.forEach(function (b) {
            groupKeys(b, st.group).forEach(function (key) {
                if (!groups[key]) {
                    groups[key] = [];
                    order.push(key);
                }
                groups[key].push(b);
            });
        });
        if (st.mode !== 'recent' || st.group !== 'title') {
            order.sort(compareNames);
        }
        lib.shownKeys = order;
        lib.groups = groups;
        var collapsed = {};
        collapsedNow(st).forEach(function (k) { collapsed['g' + k] = true; });
        wrap.innerHTML = order.map(function (k) {
            var shut = collapsed['g' + k] === true;
            return '<div class="verticalSection abp-group' + (shut ? ' abp-collapsed' : '') + '">' +
                '<div class="sectionTitleContainer sectionTitleContainer-cards padded-left padded-right">' +
                    '<button type="button" class="sectionTitleTextButton button-flat abp-group-title" data-group="' + esc(k) + '" aria-expanded="' + !shut + '">' +
                        '<h2 class="sectionTitle sectionTitle-cards">' + esc(k) + '</h2>' +
                        '<span class="abp-group-count">' + groups[k].length + '</span>' + icon(shut ? 'chevron_right' : 'expand_more', 'abp-chev') +
                    '</button></div>' +
                '<div class="itemsContainer vertical-wrap padded-left padded-right abp-grid">' + (shut ? '' : gridCards(groups[k])) + '</div></div>';
        }).join('');
    }

    function setGroupOpen(s, btn, open) {
        var st = s.view, lib = s.lib;
        var key = btn.getAttribute('data-group');
        collapse(st, [key], !open);
        var box = btn.closest('.abp-group');
        box.classList.toggle('abp-collapsed', !open);
        btn.setAttribute('aria-expanded', String(open));
        var chev = btn.querySelector('.abp-chev');
        chev.classList.toggle('expand_more', open);
        chev.classList.toggle('chevron_right', !open);
        // Collapsed groups hold no cards.
        box.querySelector('.abp-grid').innerHTML = open ? gridCards(lib.groups[key] || []) : '';
    }

    function browserClick(s, e) {
        var st = s.view, lib = s.lib;
        if (e.target.closest('.card')) {
            return;
        }
        var head = e.target.closest('[data-group]');
        if (head) {
            setGroupOpen(s, head, head.getAttribute('aria-expanded') !== 'true');
            return;
        }
        var act = e.target.closest('[data-act]');
        if (!act) {
            return;
        }
        // The Group by and Filter menus: the choice goes into st[field].
        function pick(anchor, list, field) {
            actionSheet({ anchor: anchor, items: list.map(function (o) { return { id: o.id, name: o.name, selected: o.id === st[field] }; }) }).then(function (id) {
                if (id) {
                    st[field] = id;
                    if (field === 'group') {
                        store('browser.group', id); // for the library pages opened from now on
                    }
                    drawBrowser(s);
                }
            });
        }
        switch (act.getAttribute('data-act')) {
            case 'group':
                pick(act, GROUPS, 'group');
                break;
            case 'filter':
                pick(act, filterModes(), 'mode');
                break;
            case 'search':
                var box = s.el.querySelector('.abp-searchbox'), filter = s.el.querySelector('.abp-filter');
                box.classList.toggle('hide', !box.classList.contains('hide') && !filter.value);
                if (!box.classList.contains('hide')) {
                    filter.focus();
                }
                break;
            case 'expand-all':
            case 'collapse-all':
                // The groups shown (those a filter or a search hides keep their state).
                collapse(st, lib.shownKeys, act.getAttribute('data-act') === 'collapse-all');
                drawBrowser(s);
                break;
            case 'stats':
                openStats();
                break;
        }
    }

    // ------------------------------------------------------------------ listening stats (from the library page's toolbar)

    // Less than a minute says so instead of rounding up to "1m": a day needs a whole minute to count towards a streak.
    function listenedText(seconds) {
        return seconds >= 60 ? human(seconds * TICKS) : seconds > 0 ? 'Under 1m' : 'None';
    }

    function dayLabel(iso) { // "yyyy-MM-dd", a day in the device's time zone
        var p = iso.split('-');
        return new Date(+p[0], +p[1] - 1, +p[2]).toLocaleDateString(undefined, { weekday: 'short', month: 'short', day: 'numeric' });
    }

    function statTile(label, value) {
        return '<div class="abp-stat"><div class="secondaryText">' + esc(label) + '</div><div class="abp-stat-value">' + esc(value) + '</div></div>';
    }

    function daysText(n) {
        return countText(n, 'day', 'days');
    }

    // The last 30 days as columns from one baseline, scaled to the busiest day (named on the line at the top). Each
    // column says its day and time on hover and focus, and to screen readers.
    function daysChartHtml(days) {
        var most = days.reduce(function (m, d) { return Math.max(m, d.Seconds); }, 0);
        return '<div class="abp-chart">' +
            '<div class="abp-chart-max secondaryText">' + (most > 0 ? esc(listenedText(most)) : '') + '</div>' +
            '<div class="abp-days" role="group" aria-label="Time listened, last 30 days">' + days.map(function (d) {
                var label = dayLabel(d.Date), value = listenedText(d.Seconds);
                return '<button type="button" class="abp-day" data-day="' + esc(label) + '" data-value="' + esc(value) + '" aria-label="' + esc(label + ': ' + value) + '">' +
                    (d.Seconds > 0 ? '<span class="abp-day-bar" style="height:' + Math.max(2, Math.round(d.Seconds / most * 100)) + '%"></span>' : '') + '</button>';
            }).join('') + '</div>' +
            '<div class="abp-chart-axis secondaryText"><span>' + (days.length ? esc(dayLabel(days[0].Date)) : '') + '</span><span>Today</span></div>' +
            '<div class="abp-tip hide"><div class="abp-tip-value"></div><div class="secondaryText abp-tip-day"></div></div>' +
        '</div>';
    }

    function drawStats(s, st) {
        var years = st.FinishedPerYear || [], top = st.TopBooks || [];
        s.el.innerHTML = '<div class="padded-left padded-right abp-stats-body">' +
            '<h2 class="sectionTitle">Your listening</h2>' +
            (st.TotalSeconds > 0 || years.length ? '' : '<p class="secondaryText">Time you spend listening shows here from now on.</p>') +
            '<div class="abp-stat-tiles">' +
                statTile('Today', listenedText(st.TodaySeconds)) +
                statTile('Last 7 days', listenedText(st.WeekSeconds)) +
                statTile('This month', listenedText(st.MonthSeconds)) +
                statTile('This year', listenedText(st.YearSeconds)) +
                statTile('Current streak', daysText(st.CurrentStreakDays)) +
                statTile('Longest streak', daysText(st.LongestStreakDays)) +
            '</div>' +
            '<div class="verticalSection"><h2 class="sectionTitle sectionTitle-cards">Last 30 days</h2>' + daysChartHtml(st.Days || []) + '</div>' +
            listSection('Books finished', years.length ? years.map(function (y) {
                return listRowHtml({ title: y.Year, aside: countText(y.Count, 'book', 'books') });
            }).join('') : '<div class="secondaryText">None yet.</div>', 'abp-finished-years') +
            (top.length ? listSection('Most listened this month', top.map(function (t, i) {
                return listRowHtml({
                    button: true,
                    attrs: ' data-open-book="' + esc(t.Book.Id) + '"',
                    lead: i + 1,
                    title: '<bdi>' + esc(t.Book.Title) + '</bdi>',
                    secondary: t.Book.Author ? '<bdi>' + esc(t.Book.Author) + '</bdi>' : '',
                    aside: esc(listenedText(t.Seconds))
                });
            }).join(''), 'abp-top-books') : '') +
        '</div>';
    }

    // The tooltip over the column under the pointer or focus: the time, then the day.
    function showDayTip(s, day) {
        var tip = s.el.querySelector('.abp-tip');
        if (!tip) {
            return;
        }
        if (!day) {
            tip.classList.add('hide');
            return;
        }
        tip.querySelector('.abp-tip-value').textContent = day.getAttribute('data-value');
        tip.querySelector('.abp-tip-day').textContent = day.getAttribute('data-day');
        tip.classList.remove('hide');
        var chart = tip.parentNode, half = tip.offsetWidth / 2;
        var center = day.getBoundingClientRect().left - chart.getBoundingClientRect().left + day.offsetWidth / 2;
        tip.style.left = Math.max(half, Math.min(chart.offsetWidth - half, center)) + 'px';
    }

    SCREENS.stats = function (s) {
        var load = function () {
            var q = { offset: -new Date().getTimezoneOffset() }; // days are the device's: its zone's name, or its offset
            try {
                q.timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone || undefined;
            } catch (e) { /* the offset will do */ }
            return loadScreen(s, api.get('Stats', q), drawStats, 'your listening stats');
        };
        s.el.addEventListener('click', function (e) {
            var row = e.target.closest('[data-open-book]');
            if (row) {
                openBook(row.getAttribute('data-open-book'));
            }
        });
        s.el.addEventListener('pointerover', function (e) { showDayTip(s, e.target.closest('.abp-day')); });
        s.el.addEventListener('pointerleave', function () { showDayTip(s, null); });
        s.el.addEventListener('focusin', function (e) { showDayTip(s, e.target.closest('.abp-day')); });
        s.el.addEventListener('focusout', function () { showDayTip(s, null); });
        s.refresh = load;
        s.onShow = load; // back from a book: the time listened since counts
        load();
    };

    // ------------------------------------------------------------------ the player page (Jellyfin's Now Playing page)

    function skipIcon(dir, seconds) {
        if ([5, 10, 30].indexOf(seconds) >= 0) {
            return icon((dir < 0 ? 'replay_' : 'forward_') + seconds);
        }
        return icon(dir < 0 ? 'replay' : 'forward', 'abp-skip-icon') + '<span class="abp-skip-n">' + seconds + '</span>';
    }

    function npButton(act, cls, title, inner) {
        return '<button type="button" class="' + cls + ' autoSize paper-icon-button-light" data-act="' + act + '" title="' + esc(title) + '">' + inner + '</button>';
    }

    SCREENS.player = function (s) {
        s.el.addEventListener('click', function (e) { onPlayerClick(s, e); });
        s.onShow = function () { buildPlayer(s); };
        if (s.view.book !== state.detail.Book.Id) { // where it was is another book's: this one's at its top, the list open if it was
            s.place = s.scroll = 0;
            s.focus = s.kept = null;
        }
        buildPlayer(s);
    };

    function playerAuthorLine(b) {
        return [b.Author, seriesLine(b)].filter(Boolean).join(' \u00b7 ');
    }

    function buildPlayer(s) {
        if (state.detail) {
            redraw(s.el, function () { drawPlayer(s, state.detail); });
            settle(s);
        }
    }

    function drawPlayer(s, d) {
        s.detail = d;
        var b = d.Book;
        var back = cfg.SkipBackSeconds, fwd = cfg.SkipForwardSeconds;
        var url = imageUrl(b, 600);
        var mobile = isMobileLayout();
        // Speed, sleep, bookmark and voice boost: next to the volume on a desktop, in the bottom bar on a phone,
        // where Jellyfin's Now Playing keeps its playlist and volume controls.
        var tools = npButton('speed', 'abp-speed', 'Playback speed', '<span class="abp-speed-label"></span>') +
            npButton('sleep', 'abp-sleep', 'Sleep timer', icon('bedtime') + '<span class="abp-sleep-label"></span>') +
            npButton('sleepmore', 'abp-sleep-more hide', 'Sleep timer: 5 more minutes', '<span class="abp-sleep-more-label">+5</span>') +
            npButton('bookmark', 'abp-bookmark', 'Add bookmark', icon('bookmark_add')) +
            (boostShown() ? npButton('boost', 'abp-boost', 'Voice boost: evens out quiet narration', icon('graphic_eq')) : '');
        // Playing on another device (Cast to device): its name with the cast icon, as Jellyfin's header shows it.
        var on = remoteOn() ? remote.name || 'another device' : '';
        var fav = npButton('favorite', 'btnUserRating', favoriteLabel(b.IsFavorite), icon('favorite', 'abp-fav-icon'));
        s.el.innerHTML =
            '<div class="remoteControlContent padded-left padded-right' + (mobile ? '' : ' padded-bottom') + '">' +
                '<div class="nowPlayingInfoContainer">' +
                    '<div class="nowPlayingPageImageContainer">' + (url
                        ? '<img class="nowPlayingPageImage abp-player-cover" alt="" src="' + esc(url) + '">'
                        : '<div class="nowPlayingPageImageContainerNoAlbum"><div class="cardImageContainer coveredImage defaultCardBackground defaultCardBackground1">' + icon('headphones', 'cardImageIcon') + '</div></div>') +
                    '</div>' +
                    '<div class="nowPlayingInfoControls">' +
                        '<div class="infoContainer flex">' +
                            '<div class="nowPlayingInfoContainerMedia">' +
                                '<div style="font-weight:bold;" class="nowPlayingSongName abp-title">' + esc(b.Title) + '</div>' +
                                '<div class="nowPlayingAlbum"><a href="#" class="abp-chapter-name" data-act="chapters"></a></div>' +
                                '<div class="nowPlayingArtist"><a href="#" data-act="info">' + esc(playerAuthorLine(b)) + '</a></div>' +
                                '<div class="nowPlayingArtist abp-book-left"></div>' +
                                (on ? '<div class="nowPlayingArtist abp-remote" title="' + esc('Playing on ' + on) + '">' + icon('cast', 'abp-remote-icon') + '<span>' + esc(on) + '</span></div>' : '') +
                            '</div>' +
                            '<div class="nowPlayingPageUserDataButtonsTitle">' + fav + '</div>' +
                        '</div>' +
                        '<div class="sliderContainer flex" dir="ltr">' +
                            '<div class="positionTime abp-t-el"></div>' +
                            '<div class="nowPlayingPositionSliderContainer"><input type="range" class="nowPlayingPositionSlider abp-range" min="0" max="1000" step="1" value="0" aria-label="Position in chapter">' +
                                // The whole book under the chapter: Jellyfin's resume bar from its cards, not seekable.
                                '<div class="itemProgressBar abp-book-bar hide" role="progressbar" aria-label="Whole book" aria-valuemin="0" aria-valuemax="100"><div class="itemProgressBarForeground"></div></div>' +
                            '</div>' +
                            '<div class="runtime abp-t-rem"></div>' +
                        '</div>' +
                        '<div class="nowPlayingButtonsContainer focuscontainer-x justify-content-space-between">' +
                            '<div class="nowPlayingInfoButtons" dir="ltr">' +
                                npButton('back', 'btnRewind btnPlayStateCommand', 'Back ' + back + ' s', skipIcon(-1, back)) +
                                npButton('prev', 'btnPreviousTrack btnPlayStateCommand', 'Previous chapter', icon('skip_previous')) +
                                npButton('play', 'btnPlayPause btnPlayStateCommand', L('ButtonPause', 'Pause'), icon('pause_circle_filled')) +
                                npButton('stop', 'btnPlayStateCommand btnStop abp-stop', L('ButtonStop', 'Stop'), icon('stop')) +
                                npButton('next', 'btnPlayStateCommand btnNextTrack', 'Next chapter', icon('skip_next')) +
                                npButton('fwd', 'btnPlayStateCommand btnFastForward', 'Forward ' + fwd + ' s', skipIcon(1, fwd)) +
                            '</div>' +
                            '<div class="nowPlayingSecondaryButtons">' + (mobile ? '' : tools) +
                                '<div class="nowPlayingPageUserDataButtons">' + fav + '</div>' +
                            '</div>' +
                        '</div>' +
                    '</div>' +
                '</div>' +
                '<div class="playlistSection">' +
                    (mobile
                        ? '<div class="playlistSectionButton flex align-items-center justify-content-space-between focuscontainer-x playlistSectionButtonTransparent">' +
                            '<button type="button" class="btnTogglePlaylist paper-icon-button-light" data-act="playlist" title="Chapters">' + icon('queue_music') + '</button>' + tools
                        : '<div class="playlistSectionButton flex align-items-right justify-content-flex-end focuscontainer-x">') +
                        '<button type="button" class="btnToggleContextMenu paper-icon-button-light" data-act="more" title="' + esc(L('ButtonMore', 'More')) + '">' + icon('more_vert') + '</button>' +
                    '</div>' +
                    '<div class="playlist itemsContainer vertical-list nowPlayingPlaylist abp-chapter-list' + (mobile && !s.view.list ? ' hide' : '') + '"></div>' +
                '</div>' +
            '</div>';
        fillBelowHeader(s.el, mobile);
        wireSlider(s);
        s.view.book = b.Id;
        s.mode = playerMode();
        s.parts = playerParts(s.el);
        render();
        if (mobile && s.view.list) {
            keepPlayingInList(s.parts.list);
        }
    }

    // The player's chapter list to the chapter playing, in the middle: as the listener asks for the list. While it is open
    // it stays where the listener scrolled it.
    function showPlayingInList(list, behavior) {
        var row = list.querySelector('.abp-current');
        (row || list).scrollIntoView({ behavior: behavior, block: row ? 'center' : 'start' });
    }

    // Scrolls only the list's own box to the chapter playing, never the page: for a player built again with its list open
    // (a phone's, back from the book's page).
    function keepPlayingInList(list) {
        var row = list.querySelector('.abp-current');
        if (row) {
            var box = list.getBoundingClientRect(), at = row.getBoundingClientRect();
            list.scrollTop += (at.top + at.bottom - box.top - box.bottom) / 2;
        }
    }

    // The chapter's slider of a player just built: its drags and its seek.
    function wireSlider(s) {
        var range = s.el.querySelector('.abp-range');
        s.dragging = false; // the slider is being dragged: renderPlayer leaves it alone
        // The chapter the drag began in: the slider shows that chapter until it is let go, so its value is a place in
        // it, also when the book has played on into the next chapter meanwhile.
        var dragged = null;
        // Let go, however it ends: a browser sends no 'change' for a drag that ends on the value it began with, nor for
        // a touch it takes over as a scroll, and the slider then stood still until the page was built again. Heard on
        // the document, from the drag's start until it ends: a pointer can be let go off the slider.
        var ends = ['pointerup', 'pointercancel'];
        var letGo = function () {
            s.dragging = false;
            ends.forEach(function (type) { document.removeEventListener(type, letGo, true); });
        };
        range.addEventListener('blur', letGo);
        range.addEventListener('input', function () {
            if (!s.dragging) {
                dragged = currentChapter();
                ends.forEach(function (type) { document.addEventListener(type, letGo, true); });
            }
            s.dragging = true;
            if (dragged) {
                s.el.querySelector('.abp-t-el').textContent = fmt(dragged.DurationTicks * range.value / 1000);
            }
            paintRange(range);
        });
        range.addEventListener('change', function () {
            letGo();
            var c = dragged || currentChapter();
            dragged = null;
            if (c && c.DurationTicks > 0) {
                seekInChapter(c, Math.floor(c.DurationTicks * range.value / 1000));
            }
        });
    }

    // The played part of the slider in the theme's accent, as Jellyfin's slider shows it.
    function paintRange(range) {
        range.style.setProperty('--abp-fill', (range.value / 10) + '%');
    }

    // The whole book's progress under the chapter's slider (percent, to a tenth), for a book of more than one chapter:
    // with one, the slider is the whole book.
    function renderBookBar(bar, percent, text) {
        bar.classList.toggle('hide', percent == null);
        if (percent == null || bar.__abpPercent === percent) {
            return;
        }
        bar.__abpPercent = percent;
        bar.firstChild.style.width = percent + '%';
        bar.setAttribute('aria-valuenow', String(Math.round(percent)));
        bar.setAttribute('aria-valuetext', text);
    }

    function playerParts(root) {
        var q = function (sel) { return root.querySelector(sel); };
        return {
            title: q('.abp-title'),
            author: q('.nowPlayingArtist [data-act="info"]'),
            cover: q('.abp-player-cover'),
            chapter: q('.abp-chapter-name'),
            range: q('.abp-range'),
            elapsed: q('.abp-t-el'),
            remaining: q('.abp-t-rem'),
            left: q('.abp-book-left'),
            bookBar: q('.abp-book-bar'),
            playIcon: q('[data-act="play"] .material-icons'),
            playBtn: q('[data-act="play"]'),
            speed: q('.abp-speed-label'),
            sleepLabel: q('.abp-sleep-label'),
            sleepBtn: q('[data-act="sleep"]'),
            sleepMore: q('[data-act="sleepmore"]'),
            boost: q('[data-act="boost"]'),
            favs: root.querySelectorAll('.abp-fav-icon'),
            list: q('.abp-chapter-list')
        };
    }

    // ---- drawing the player: each second while it shows, and after a change

    function playerScreen() {
        var s = topScreen();
        return s && s.kind === 'player' ? s : null;
    }

    function render() {
        safely('bar', updateBar); // its error (another script's wrapper of the bar's title) kept from the player's own
        syncPlayerRoute();
        var s = playerScreen();
        if (s && state.detail) {
            renderPlayer(s);
        }
        safely('way back', showWayBack);
        var page = topScreen();
        if (page && page.kind === 'book' && page.detail && state.detail && page.detail.Book.Id === state.detail.Book.Id) {
            markNowPlaying(page.el.querySelector('.abp-chapters .itemsContainer'), page.detail); // the rows, not the heading
        }
    }

    function renderPlayer(s) {
        if (!s.parts || s.view.book !== state.detail.Book.Id || s.mode !== playerMode()) {
            buildPlayer(s);
            return;
        }
        var parts = s.parts, d = state.detail, c = currentChapter(), r = rate(), list = chapters(), pos = bookPos();
        if (s.detail !== d) {
            // The book's details loaded again (an edit from the player's menu): its title, author line and cover, which
            // were only drawn when another book played. A cover that came or went needs the page built again.
            s.detail = d;
            var url = imageUrl(d.Book, 600);
            if (!url !== !parts.cover) {
                buildPlayer(s);
                return;
            }
            setText(parts.title, d.Book.Title);
            setText(parts.author, playerAuthorLine(d.Book));
            if (url && parts.cover.getAttribute('src') !== url) {
                parts.cover.src = url;
            }
        }
        setText(parts.chapter, c ? c.Title + (list.length > 1 ? '  ·  ' + (c.Index + 1) + ' of ' + list.length : '') : '');
        if (c) {
            var into = Math.max(0, pos - c.BookStartTicks);
            if (!s.dragging) {
                var v = String(c.DurationTicks > 0 ? Math.round(1000 * into / c.DurationTicks) : 0);
                if (parts.range.value !== v) {
                    parts.range.value = v;
                    paintRange(parts.range);
                }
                setText(parts.elapsed, fmt(into));
            }
            // A file Jellyfin hasn't measured has no known length: only the time played, and nowhere for the slider to go.
            parts.range.disabled = !(c.DurationTicks > 0);
            setText(parts.remaining, parts.range.disabled ? '' : '-' + fmt((c.DurationTicks - into) / r));
        }
        var total = d.Book.DurationTicks;
        var left = !(total > 0) ? '' : Math.round(100 * pos / total) + '% · ' + human((total - pos) / r) + ' left' + (Math.abs(r - 1) > 0.01 ? ' at ' + r + '×' : '');
        setText(parts.left, left);
        renderBookBar(parts.bookBar, list.length > 1 && total > 0 ? Math.min(100, Math.round(1000 * pos / total) / 10) : null, left);
        var playing = state.playing && !state.paused;
        var iconClass = 'material-icons ' + (playing ? 'pause_circle_filled' : 'play_circle_filled');
        if (parts.playIcon.className !== iconClass) {
            parts.playIcon.className = iconClass;
            parts.playBtn.title = playing ? L('ButtonPause', 'Pause') : L('Play', 'Play');
        }
        setText(parts.speed, (Math.round(r * 100) / 100) + '×');
        var sl = shownSleep();
        setText(parts.sleepLabel, sl ? sleepLabel(sl) : '');
        // Jellyfin's "on" colour for toggles (buttonActive), as its repeat and shuffle buttons use.
        parts.sleepBtn.classList.toggle('buttonActive', !!sl);
        if (parts.sleepMore) {
            parts.sleepMore.classList.toggle('hide', !sleepEndsSoon(sl));
        }
        if (parts.boost) {
            parts.boost.classList.toggle('buttonActive', boostOn());
        }
        var fav = !!d.Book.IsFavorite;
        if (parts.fav !== fav) {
            parts.fav = fav;
            parts.favs.forEach(function (f) {
                f.classList.toggle('ratingbutton-icon-withrating', fav);
                f.closest('button').title = favoriteLabel(fav);
            });
        }
        markNowPlaying(parts.list, d, c, pos);
    }

    // The chapter list redraws only when the chapter, progress, pause state or the chapters heard change, the book
    // starts or stops playing (the playing row's equalizer), or the book's details were loaded again (d is then another
    // object: a chapter renamed, moved, added or deleted while the book is paused changes none of the others, and the
    // rows kept the old titles, one off after a delete). c and pos: the chapter playing and the book position, when the
    // caller has just read them (renderPlayer, each second).
    function markNowPlaying(list, d, c, pos) {
        if (!list) {
            return;
        }
        if (pos == null) {
            c = currentChapter();
        }
        var heard = heardTo(d, pos), done = 0;
        for (var i = 0; i < d.Chapters.length; i++) {
            if (chapterHeard(d.Chapters[i], heard)) {
                done++;
            }
        }
        var key = d.Book.Id + ':' + (c ? c.Index : -1) + ':' + ((d.Book.Progress || {}).BookPositionTicks || 0) + ':' + done + ':' + playingBook(d.Book.Id);
        if (list.__abpKey === key && list.__abpOf === d) {
            // A pause or resume changes only the playing row's indicator.
            var eq = list.querySelector('.abp-eq');
            if (eq) {
                eq.classList.toggle('playlistIndexIndicatorPausedImage', !!state.paused);
            }
            return;
        }
        list.__abpKey = key;
        list.__abpOf = d;
        // Pressing OK on a chapter (which changes the current chapter) would leave a TV remote nowhere.
        redraw(list, function () { list.innerHTML = chapterRowsHtml(d); });
    }

    function onPlayerClick(s, e) {
        var t = e.target;
        var d = state.detail;
        if (!d || chapterRowClick(d, t)) {
            return;
        }
        var ch = t.closest('[data-chapter]');
        if (ch) {
            goChapter(parseInt(ch.getAttribute('data-chapter'), 10));
            return;
        }
        var btn = t.closest('[data-act]');
        if (!btn) {
            return;
        }
        e.preventDefault();
        switch (btn.getAttribute('data-act')) {
            case 'info': openBook(d.Book.Id); break;
            case 'chapters':
            case 'playlist':
                var list = s.el.querySelector('.abp-chapter-list'), mobile = isMobileLayout();
                if (mobile) {
                    s.view.list = !list.classList.toggle('hide');
                }
                if (!mobile || s.view.list) {
                    showPlayingInList(list, mobile ? 'auto' : 'smooth');
                }
                break;
            case 'prev': prevChapter(); break;
            case 'next': nextChapter(); break;
            case 'back': skip(-cfg.SkipBackSeconds); break;
            case 'fwd': skip(cfg.SkipForwardSeconds); break;
            case 'play': togglePlay(); break;
            case 'speed': speedMenu(btn); break;
            case 'sleep': sleepMenu(btn); break;
            case 'sleepmore': extendSleep(); break;
            case 'bookmark': addBookmark(); break;
            case 'boost': toggleBoost(); break;
            case 'stop': stop(); break;
            case 'favorite': toggleFavorite(d.Book); break;
            case 'more': playerMenu(btn); break;
        }
    }

    // ---- the player's menus (more, speed, sleep timer, bedtime) and Add bookmark

    function playerMenu(anchor) {
        var d = state.detail;
        // Only what the page doesn't already have a button for (speed, sleep, bookmark and stop are on it).
        var b = d.Book;
        var items = [{ id: 'book', name: 'Go to book', icon: 'info' }];
        pushBookLinks(items, b);
        if (cfg.IsAdmin) {
            items.push({ divider: true });
            if (chaptersAreMarks(d) && place().pos > 0) {
                items.push({ id: 'chapter', name: 'Add chapter here', asideText: fmt(bookPos()), icon: 'playlist_add' });
            }
            items.push({ id: 'edit', name: L('EditMetadata', 'Edit metadata'), icon: 'edit' });
        }
        return actionSheet({ anchor: anchor, items: items }).then(function (id) {
            switch (id) {
                case 'book': return openBook(b.Id);
                case 'series':
                case 'author': return openBookLink(id, b);
                case 'chapter':
                    // the next book may have started, with a place of its own, while the menu was open
                    return detailIs(b.Id) ? addChapterHere() : toast('This book is no longer playing');
                case 'edit': return openEdit(b);
            }
            return null;
        });
    }

    function speedMenu(anchor) {
        var cur = rate();
        return actionSheet({
            anchor: anchor,
            title: 'Playback speed',
            items: SPEEDS.map(function (sp) { return { id: String(sp), name: sp + '×', selected: Math.abs(sp - cur) < 0.001 }; })
        }).then(function (v) {
            if (v) {
                setRate(parseFloat(v));
            }
        });
    }

    function sleepMenu(anchor) {
        var last = lastSleep();
        var choices = ['5', '10', '15', '30', '45', '60', '90', 'chapter'];
        // The last choice first.
        var items = choices.filter(function (c) { return c !== last; }).map(function (c) { return { id: c, name: sleepChoiceName(c) }; });
        if (last) {
            items.unshift({ id: last, name: sleepChoiceName(last), asideText: 'Last used' });
        }
        var sl = shownSleep();
        if (sl) {
            items.unshift({ id: 'off', name: L('Off', 'Off'), asideText: sleepLabel(sl) });
        }
        items.push({ divider: true }, { id: 'bedtime', name: 'Bedtime', icon: 'bedtime', asideText: bedtimeHour() == null ? L('Off', 'Off') : 'From ' + hourText(bedtimeHour()) });
        var d = state.detail; // should it go meanwhile
        return actionSheet({ anchor: anchor, title: 'Sleep timer', items: items }).then(function (v) {
            if (v === 'bedtime') {
                return bedtimeMenu(anchor, d);
            }
            if (v) {
                setSleep(v, null, d);
            }
            return null;
        });
    }

    function hourText(h) {
        return h + ':00';
    }

    // From which hour starting a book also starts the last timer (until 6:00). Saved through the book the sleep menu was
    // opened on, should it have gone meanwhile: the hour is the listener's, not a book's.
    function bedtimeMenu(anchor, book) {
        var set = bedtimeHour();
        var items = [{ id: 'off', name: L('Off', 'Off'), selected: set == null }].concat([20, 21, 22, 23, 0, 1].map(function (h) {
            return { id: String(h), name: 'From ' + hourText(h), selected: set === h };
        }));
        return actionSheet({ anchor: anchor, title: 'Start the timer at bedtime', items: items }).then(function (v) {
            var d = state.detail || book;
            if (!v || !d) {
                return;
            }
            var hour = v === 'off' ? null : parseInt(v, 10);
            saveSettings(d, { BedtimeHour: hour == null ? -1 : hour });
            toast(hour == null ? 'Bedtime timer off' : 'From ' + hourText(hour) + ', starting a book starts ' + (lastSleep() ? 'the ' + sleepChoiceName(lastSleep()).toLowerCase() + ' timer' : 'the timer you pick next'));
        });
    }

    function addBookmark() {
        if (!state.detail) {
            return Promise.resolve();
        }
        var at = placeToSend(), c = currentChapter();
        return saveBookmark(state.detail, at.file, at.pos, c ? c.Title + ' @ ' + fmt(bookAt(at) - c.BookStartTicks) : '');
    }

    // ------------------------------------------------------------------ the way back after a jump ("Back to 1:23:45")

    // A Next, a Previous, a chapter or the slider touched by mistake takes the book's place with it. After a move of more
    // than a minute, whatever made it (a headset, the lock screen, another device's page), a button goes back to where it
    // began. It stays 10 s, counted while the page is seen: after a press on the lock screen it is there as the app opens.
    // Limits: none for a stopped book, on a device that controls this one, or in a SyncPlay group.

    // ---- seeing the jump

    // A jump is two places in a row, as the player reports them (timeupdate, on a hidden page too, and each seek as it is
    // made), further apart than listening goes between them. Nothing else tells it: no clock, speed or pause is reckoned
    // with, and no command needs a wrapper of its own. A place is one in a file, by its item: where that is in the book
    // changes as Jellyfin measures the files before it, or as one is added there.
    var JUMP_S = 60, BACK_SHOWN_S = 10;
    // The place last reported: {book, item, pos, skipped: how far DogEar's skip buttons were to move it since (one into
    // another file can fail), known: whether it is the listener's, credits: the pick of credits then, ended:
    // the file played to its end since, a start on its way}. No item, only book and known, after noJump. Null as a start of
    // Jellyfin's own comes: one at a book's beginning is there until the server moves it to the listener's place
    // (auto-resume).
    var heardAt = null;
    var jump = null; // {from: the place it began at, heard: the ticks heard since, shown: the seconds seen since, tapped}

    onPlayer('timeupdate seeking', noteHeard);

    function noteHeard() {
        var item = cfg && state.playing && playingId(), i = fileIndexOf(item);
        if (i < 0 || planPending()) {
            return; // between two files, or the old one while a start is on its way: the place gone to is told once it plays
        }
        if (!heardHere()) {
            heardAt = jump = null;
            return;
        }
        var id = normId(state.detail.Book.Id), was = heardAt && heardAt.book === id ? heardAt : {}, pos = filePos(i);
        if (state.planned.anew && planPlays()) {
            state.planned.anew = jump = null;
            was = {};
        } else if (was.ended && !planPlays()) {
            was = { known: true }; // the next file, by listening
        }
        heardAt = { book: id, item: item, pos: pos, skipped: 0, known: pos >= 10 * TICKS || was.known || planPlays(), credits: state.creditsAllowed };
        if (jump && fileIndexOf(jump.from.item) < 0) {
            jump = null; // another book's, or its file is gone (combined)
        }
        if (fileIndexOf(was.item) < 0) {
            return;
        }
        var within = function (ticks, s) { return Math.abs(ticks) <= s * TICKS; };
        var now = heardIn(heardAt), moved = now - heardIn(was), listened = moved >= 0 && moved < 5 * TICKS;
        var still = within(moved, JUMP_S) || within(moved - was.skipped, JUMP_S);
        // Back where it began: by the button, the slider or listening. Within a minute when a jump leads there.
        var back = !!jump && within(now - heardIn(jump.from), still ? 5 : JUMP_S);
        if (back && jump.tapped && !listened && sleep && sleep.mode === 'chapter' && currentChapter()) {
            sleep.chapter = sleepChapter(sleep.bedtime); // "End of chapter": as if set anew where the button led
        }
        if (back && (still || jump.heard < JUMP_S * TICKS)) {
            jump = null; // a jump back after more listening leaves a place of its own
        } else if (still) {
            if (jump && listened) {
                jump.heard += moved;
            }
            return;
        } else if (jump && jump.heard < 10 * TICKS) {
            jump = { from: jump.from, heard: 0, shown: 0 }; // jumps in a row are one, from where the first began
        } else {
            // None from a file of unknown length, where no place in the book leads (seekBook).
            jump = was.known && placeAt(heardIn(was)).file === fileIndexOf(was.item) ? { from: was, heard: 0, shown: 0 } : null;
        }
        showWayBack();
    }

    // Where a place reported is in the book now.
    function heardIn(p) {
        return fileStart(fileIndexOf(p.item)) + p.pos;
    }

    // The next place reported in the book shown is the listener's, and no jump, wherever it is: the next file after one
    // played to its end (whose measured length can be wrong by minutes), opening credits skipped, a step back after a pause
    // set to more than a minute.
    function noJump() {
        heardAt = { book: state.detail && normId(state.detail.Book.Id), known: true };
    }

    // Whether the book plays on this page's own player, outside a SyncPlay group.
    function heardHere() {
        var pm = localPlayer();
        return !!pm && forOurPlayer(pm) && !remoteDogEar();
    }

    // ---- the button

    var backEl = null, backGone = null;

    // Whether there is one to show: not while a file is on its way, the one of the way back too. It shows again if that
    // fails, for as long as it had left (a tap: its 10 s anew).
    function wayBackOpen() {
        return !!jump && heardHere() && !planPending()
            && heardAt.item === playingId() && fileIndexOf(jump.from.item) >= 0;
    }

    // Each second of a shown page.
    function countWayBack() {
        if (wayBackOpen() && ++jump.shown > BACK_SHOWN_S) {
            jump = null;
        }
        showWayBack();
    }

    function showWayBack() {
        if (!wayBackOpen()) {
            fadeWayBack();
            return;
        }
        if (document.hidden) {
            return;
        }
        if (!backEl) {
            backEl = el('<div class="abp-back-to" role="status"><button type="button" class="raised emby-button">' + icon('undo') + '<span></span></button></div>');
            backEl.firstChild.addEventListener('click', function () {
                if (wayBackOpen()) {
                    state.creditsAllowed = jump.from.credits || state.creditsAllowed; // picked then: not skipped now
                    jump.shown = 0;
                    jump.tapped = true;
                    seekBook(heardIn(jump.from)); // the jump is over once the book is there (noteHeard)
                }
            });
        }
        clearTimeout(backGone);
        backGone = null;
        backEl.classList.remove('abp-back-gone');
        placeWayBack();
        setText(backEl.querySelector('button').lastChild, 'Back to ' + fmt(heardIn(jump.from)));
    }

    // On a phone's player page at the bottom of the cover's box, clear of the controls under it. Elsewhere at the bottom of
    // the page, above Jellyfin's now-playing bar and the Up next card.
    function placeWayBack() {
        var s = playerScreen(), box = s && isMobileLayout() && s.el.querySelector('.nowPlayingPageImageContainer');
        var host = box || document.body, bottom = '';
        if (backEl.parentNode !== host) {
            host.appendChild(backEl);
        }
        if (!box) {
            var under = upNextShown() ? upNextEl : barNode('bar', '.nowPlayingBar'); // the card is above the bar
            var at = under && !under.matches('.hide, .nowPlayingBar-hidden') && under.getBoundingClientRect();
            bottom = (at && at.height ? window.innerHeight - at.top : 0) + 16 + 'px';
        }
        backEl.style.bottom = bottom;
    }

    function fadeWayBack() {
        if (!backEl || backGone) {
            return;
        }
        if (backEl.contains(document.activeElement)) {
            releaseFocus();
            focusShowing();
        }
        backEl.classList.add('abp-back-gone');
        backGone = setTimeout(function () {
            backEl.remove();
            backEl = backGone = null;
        }, 400);
    }

    // ------------------------------------------------------------------ the now-playing bar

    // Jellyfin's now-playing bar opens Now Playing (its own route), where the plugin's player stands in while a book
    // plays. The tooltip says so.
    function updateBar() {
        hookBarPosition();
        var info = barNode('info', '.nowPlayingBar .nowPlayingBarInfoContainer');
        if (!info) {
            return;
        }
        var book = !!(state.playing && state.detail);
        if (book) {
            setTitle(info, 'Open the audiobook player');
        } else if (info.title === 'Open the audiobook player') {
            info.removeAttribute('title');
        }
    }

    // The bar's position is the chapter's while a book with chapters inside its files plays here (NowPlayingBarChapters):
    // its slider, its time ("2:52 / 29:16"), the time over the slider while it is dragged, and where a drag or Previous
    // seeks to (seekPercent, see hookPlayer). A book of one file per chapter is the same either way, and what Jellyfin
    // shows while another device is controlled is left alone.
    function barChapters() {
        return !!(cfg && cfg.NowPlayingBarChapters !== false && chapterNavActive() && followsPlayer());
    }

    // The bar's slider, time and info, found again only once Jellyfin has replaced them (it keeps one bar).
    var barNodes = {};
    function barNode(name, sel) {
        var n = barNodes[name];
        return n && n.isConnected ? n : (barNodes[name] = document.querySelector(sel));
    }

    var paintingBar = false, barText = null;

    // Writes the chapter's position into the bar: its slider (not while the listener drags it: emby-slider's own
    // dragging sets the value too, a touch on iOS, the arrow keys where Jellyfin turns them on) and its time. With
    // fileToo, the file's when the bar doesn't follow the chapter: while another device plays the book, Jellyfin moves
    // its bar only when that device reports (every 10 s or so), so this runs each second.
    function paintBar(fileToo) {
        var b = barChapters() && chapterInto(), at = place();
        var f = !b && fileToo && state.detail && state.detail.Files[at.file];
        var into = b ? b.into : at.pos, length = b ? b.c.DurationTicks : f ? f.RuntimeTicks : 0;
        if (!b && !(length > 0)) {
            return;
        }
        var slider = barNode('slider', '.nowPlayingBar .nowPlayingBarPositionSlider');
        if (slider && !(slider.dragging || slider.touched || slider.keyboardDragging)) {
            var v = length > 0 ? 100 * Math.min(into, length) / length : 0;
            if (Math.abs(parseFloat(slider.value) - v) > 0.02) {
                paintingBar = true; // its valueset, sent at once, is this
                slider.value = v;
                paintingBar = false;
            }
        }
        barText = fmt(into) + ' / ' + fmt(length);
        setText(barNode('time', '.nowPlayingBar .nowPlayingBarCurrentTime'), barText);
    }

    // Jellyfin writes the file's position into its bar on its own timer; each write is put right at once, before it is
    // drawn (emby-slider draws a value on the next frame; a MutationObserver runs before that).
    function hookBarPosition() {
        var slider = barNode('slider', '.nowPlayingBar .nowPlayingBarPositionSlider');
        if (slider && !slider.__abpChapters) {
            slider.__abpChapters = true;
            // Every value set by script sends valueset (emby-input's setter): the chapter's replaces the file's that
            // Jellyfin's timer writes.
            slider.addEventListener('valueset', function () {
                if (!paintingBar && barChapters()) {
                    paintBar();
                }
            });
            var fileBubble = slider.getBubbleText;
            var chapterBubble = function (percent) {
                var c = barChapters() && currentChapter();
                return c ? fmt(c.DurationTicks * percent / 100) : fileBubble ? fileBubble.apply(this, arguments) : String(percent);
            };
            Object.defineProperty(slider, 'getBubbleText', {
                configurable: true,
                get: function () { return chapterBubble; },
                set: function (f) { fileBubble = f; }
            });
            var fileBuffered = slider.setBufferedRanges;
            if (typeof fileBuffered === 'function') {
                // What is buffered, in the chapter's time: the file's ranges moved to it and cut to its length.
                slider.setBufferedRanges = function (ranges, runtime, position) {
                    var c = barChapters() && currentChapter();
                    if (!c || !ranges || runtime == null || !(c.DurationTicks > 0)) {
                        return fileBuffered.apply(this, arguments);
                    }
                    var shift = fileStart(place().file) - c.BookStartTicks, len = c.DurationTicks;
                    var cut = function (t) { return Math.max(0, Math.min(len, t + shift)); };
                    return fileBuffered.call(this, ranges.map(function (r) { return { start: cut(r.start), end: cut(r.end) }; })
                        .filter(function (r) { return r.end > r.start; }), len, position == null ? position : cut(position));
                };
            }
        }
        var time = barNode('time', '.nowPlayingBar .nowPlayingBarCurrentTime');
        if (time && !time.__abpChapters) {
            time.__abpChapters = true;
            new MutationObserver(function () {
                if (time.textContent !== barText && barChapters()) {
                    paintBar();
                }
            }).observe(time, { childList: true, characterData: true, subtree: true });
        }
    }

    // The bar's Previous goes back to the start of the file once more than 5 s into it (seekPercent(0)), which in a
    // book of one file is the start of the book: it restarts the chapter, or goes to the one before, as the player's.
    // Jellyfin's handler still runs, and the click still reaches the page (jellyfin-web counts it as input, which puts
    // its screensaver off): what the handler asks for during this click, seekPercent(0) or previousTrack, is that (see
    // hookPlayer). A double click is Jellyfin's previous track (previousTrack, a chapter here).
    var prevPress = false;
    document.addEventListener('click', function (e) {
        var btn = e.target && e.target.closest && e.target.closest('.nowPlayingBar .previousTrackButton');
        if (btn && e.detail <= 1 && chapterNavActive() && followsPlayer()) {
            prevPress = true;
            setTimeout(function () { prevPress = false; }, 0);
        }
    }, true);

    // ------------------------------------------------------------------ up next (Jellyfin's "Up next" card)

    var upNextEl = null;

    function showUpNext(next, seconds) {
        if (!upNextEl) {
            upNextEl = el('<div class="upNextContainer upNextDialog abp-upnext upNextDialog-hidden" role="status">' +
                '<div class="flex flex-direction-column flex-grow">' +
                    '<h2 class="upNextDialog-nextVideoText" style="margin:.25em 0;"></h2>' +
                    '<h3 class="upNextDialog-title" style="margin:.25em 0 .5em;"></h3>' +
                    '<div class="flex flex-direction-row upNextDialog-buttons" style="margin-top:1em;">' +
                        '<button type="button" class="raised raised-mini btnStartNow upNextDialog-button emby-button" data-act="now">Start now</button>' +
                        '<button type="button" class="raised raised-mini btnHide upNextDialog-button emby-button" data-act="cancel">' + esc(L('Hide', 'Hide')) + '</button>' +
                    '</div></div></div>');
            upNextEl.addEventListener('click', function (e) {
                var act = e.target.closest('[data-act]');
                if (!act || !state.detail) {
                    return;
                }
                if (act.getAttribute('data-act') === 'now') {
                    if (autoNext(state.detail)) {
                        bookEnded();
                    } else {
                        hideUpNext(); // no next book any more: the book plays on, not finished yet
                    }
                } else {
                    state.upNextCancelled = state.detail.Book.Id;
                    hideUpNext();
                }
            });
            document.body.appendChild(upNextEl);
        }
        setText(upNextEl.querySelector('.upNextDialog-nextVideoText'), 'Up next in ' + seconds + ' s');
        setText(upNextEl.querySelector('.upNextDialog-title'), next.Title);
        upNextEl.classList.remove('upNextDialog-hidden', 'hide');
    }

    function upNextShown() {
        return !!(upNextEl && !upNextEl.classList.contains('upNextDialog-hidden'));
    }

    function hideUpNext() {
        if (upNextEl) {
            upNextEl.classList.add('upNextDialog-hidden', 'hide'); // out of reach of focus too (it only faded out)
        }
    }

    // ------------------------------------------------------------------ edit metadata (admins): Jellyfin's metadata editor layout

    // The edit dialog's new cover: a picked file or a typed address, whichever came last (a pick empties the address, an
    // address typed takes a picked file's place). A Save after a cover that wasn't saved then sends the same again, or
    // what was changed since: a file the server refused doesn't go again in place of an address typed after it. Returns
    // file (the picked file's getter) and saved (the choice is the book's cover now: nothing is left to send, and the
    // preview stays). The preview shows the picked file, or the book's own cover when none is (a pick taken back).
    function coverChoice(d, book) {
        var file = null, input = d.el.querySelector('[name="cover"]'), address = d.el.querySelector('[name="coverUrl"]');
        // The preview's address for the picked file holds the file in memory until it is released: when another
        // preview takes its place, and when the dialog closes (a page can stay open for days).
        var blob = null;
        var release = function () {
            if (blob) {
                URL.revokeObjectURL(blob);
                blob = null;
            }
        };
        var show = function () {
            release();
            blob = file && window.URL && URL.createObjectURL ? URL.createObjectURL(file) : null;
            d.el.querySelector('.abp-cover-note').textContent = file ? file.name : '';
            d.el.querySelector('.abp-edit-image').innerHTML = blob ? '<img class="abp-img" alt="" src="' + blob + '">' : coverInner(imageUrl(book, 300));
        };
        d.onClose = release;
        input.addEventListener('change', function () {
            file = input.files && input.files[0];
            if (file) {
                address.value = '';
            }
            show();
        });
        address.addEventListener('input', function () {
            if (file && address.value.trim()) { // not a stray key press taken back
                file = null;
                input.value = ''; // the same file can be picked again
                show();
            }
        });
        return {
            file: function () { return file; },
            saved: function () {
                file = null;
                input.value = address.value = '';
            }
        };
    }

    // The edit dialog's form, filled with the book's fields (e: the server's Edit answer).
    function editFormHtml(book, e) {
        return '<form class="abp-form">' +
            '<div class="abp-edit-cover">' +
                '<div class="abp-edit-image">' + coverInner(imageUrl(book, 300)) + '</div>' +
                '<div class="abp-edit-cover-fields">' +
                    '<label class="raised emby-button abp-upload focusable" tabindex="0">' + icon('upload') + '<span>Upload cover</span><input type="file" name="cover" accept="image/jpeg,image/png,image/gif,image/webp" hidden></label>' +
                    inputField('coverUrl', 'Cover image URL', '', ' type="url" placeholder="https://"', 'Or upload one. Leave empty to keep the current cover.') +
                    '<div class="fieldDescription abp-cover-note"></div>' +
                '</div>' +
            '</div>' +
            inputField('Title', 'Title', e.Title, ' placeholder="' + esc(e.FolderTitle) + '"') +
            inputField('Author', 'Authors', e.Author, '', 'Separate several with commas.') +
            '<div class="inlineForm">' + inputField('Series', L('Series', 'Series'), e.Series, '', 'Leave empty for none.') +
                inputField('SeriesIndex', 'Book number', e.SeriesIndex, ' inputmode="decimal"') + '</div>' +
            '<div class="inlineForm">' + inputField('Year', 'Year', e.Year, ' inputmode="numeric"') + inputField('Publisher', 'Publisher', e.Publisher) + '</div>' +
            inputField('Narrators', 'Narrators', (e.Narrators || []).join(', '), '', 'Separate several with commas.') +
            inputField('Genres', L('Genres', 'Genres'), (e.Genres || []).join(', '), '', 'Separate several with commas.') +
            inputField('Asin', 'Audible ASIN', e.Asin) +
            textareaField('Overview', L('Overview', 'Overview'), e.Overview, 6) +
            '<div class="fieldDescription">Title, author and series override the folder names. Edited fields are locked, so metadata refreshes keep them.</div>' +
            '<div class="formDialogFooter"><button type="submit" class="raised button-submit block formDialogFooterItem emby-button">' + esc(L('Save', 'Save')) + '</button></div>' +
            '</form>';
    }

    // A field's names: as they came while it is left as it was, each whole ("Mystery, Thriller & Suspense"), else split.
    function typedNames(field, had, at) {
        return field.value === field.defaultValue ? had || [] : field.value.split(at).map(function (x) { return x.trim(); }).filter(Boolean);
    }

    // A number as typed ("2,5" too), empty for none; anything else is refused, not saved as part of it or none.
    function typedNumber(field, whole) {
        var v = field.value.trim().replace(',', '.');
        return !v ? null : (whole ? /^\d+$/ : /^\d+(\.\d+)?$/).test(v) ? Number(v) : NaN;
    }

    // Open before its fields have come, as Combine's: opened by the answer, it came up over whatever showed by then, and
    // once for each press.
    function openEdit(book) {
        var d = formDialog(L('EditMetadata', 'Edit metadata'), '<div class="fieldDescription">Loading…</div>', 'abp-edit');
        var box = d.el.querySelector('.dialog-content-centered');
        return fillDialog(d, box, api.get('Books/' + book.Id + '/Edit'), function (e) {
            box.innerHTML = editFormHtml(book, e);
            wireEdit(d, book, e);
        }, 'Could not load this book for editing (admins only).');
    }

    // The edit dialog's cover and its Save (e: the server's Edit answer).
    function wireEdit(d, book, e) {
        var form = d.el.querySelector('form');
        var f = function (name) { return form.querySelector('[name="' + name + '"]'); };
        var picked = coverChoice(d, book);
        form.addEventListener('submit', function (ev) {
            ev.preventDefault();
            var seriesIndex = typedNumber(f('SeriesIndex')), year = typedNumber(f('Year'), true);
            if (isNaN(seriesIndex) || isNaN(year)) {
                toast(isNaN(seriesIndex) ? 'The book number must be a number, like 2 or 2.5' : 'The year must be a number, like 2019');
                f(isNaN(seriesIndex) ? 'SeriesIndex' : 'Year').focus();
                return;
            }
            var body = {
                Title: f('Title').value.trim() || null,
                Author: f('Author').value.trim() || null,
                Series: f('Series').value.trim(),
                SeriesIndex: seriesIndex,
                Year: year || null,
                Publisher: f('Publisher').value.trim() || null,
                Narrators: typedNames(f('Narrators'), e.Narrators, /[,;&]/),
                Genres: typedNames(f('Genres'), e.Genres, ','),
                Asin: f('Asin').value.trim() || null,
                Overview: f('Overview').value
            };
            // While a Save runs nothing more is picked or typed for the cover: read once, above the requests, a
            // later choice was never sent, though the dialog showed it and closed saying Saved.
            var saveBtn = form.querySelector('[type=submit]');
            // A disabled control loses the focus (Save pressed, Enter in the address): back on it afterwards.
            var had = document.activeElement;
            var saving = function (on) {
                saveBtn.disabled = f('cover').disabled = f('coverUrl').disabled = on;
                if (!on && form.contains(had) && !form.contains(document.activeElement)) {
                    had.focus();
                }
            };
            saving(true);
            var url = f('coverUrl').value.trim(), coverFile = picked.file(), coverSaved = false;
            // The fields are saved even when the cover isn't (a bad URL, or the server's 500); its failure shows after.
            Promise.resolve().then(function () {
                return coverFile ? api.upload('Books/' + book.Id + '/Image', coverFile)
                    : url && api.post('Books/' + book.Id + '/ImageUrl', null, { Url: url });
            }).then(function () {
                if (coverFile || url) {
                    coverSaved = true;
                    picked.saved(); // not sent again by the next Save: the server would write a second copy
                }
            }, function (e) { return e || 1; }).then(function (coverFailed) {
                return api.post('Books/' + book.Id + '/Edit', null, body).then(function () {
                    detailCache = {}; // its title, series and author show on other books' pages too
                    if (coverFailed) saving(false); else closeDialog(d);
                    bookChanged(book.Id);
                    return coverFailed ? toastWhy(coverFailed, 'Saved, but not the cover', true) : toast('Saved');
                });
            }).then(null, function (err) {
                saving(false);
                if (!coverSaved) {
                    return toastWhy(err, 'Could not save changes');
                }
                // The server has the new cover: the pages show it, though the fields weren't saved.
                detailCache = {};
                bookChanged(book.Id);
                return toastWhy(err, 'Cover saved, but not the other changes', true);
            });
        });
    }

    // ------------------------------------------------------------------ identify (admins): Jellyfin's Identify dialog layout

    function openMatch(book) {
        var d = formDialog(L('Identify', 'Identify'),
            '<form class="abp-search">' +
                '<div class="fieldDescription" style="margin-bottom:1.5em;">Search Audible, iTunes, Open Library and Google Books, then pick the right book.</div>' +
                inputField('t', 'Title or ASIN', book.Title) +
                inputField('a', L('Author', 'Author'), book.Author || '') +
                '<button type="submit" class="raised button-submit block emby-button">' + esc(L('Search', 'Search')) + '</button>' +
            '</form>' +
            '<div class="abp-results"></div>',
            'abp-match');
        var results = d.el.querySelector('.abp-results');
        var found = [];
        // The newest search's answer alone is shown: the dialog searches the book's own title as it opens (four
        // providers, slow), and that answer, coming after the one to a search the admin typed meanwhile, took its
        // place, with results that weren't for what the fields say.
        var searches = 0;
        var search = function () {
            var mine = ++searches;
            results.innerHTML = '<div class="fieldDescription abp-searching">Searching…</div>';
            api.get('Books/' + book.Id + '/Metadata/Search', { title: d.el.querySelector('[name=t]').value, author: d.el.querySelector('[name=a]').value }).then(function (list) {
                if (mine !== searches) {
                    return;
                }
                found = list;
                if (!list.length) {
                    results.innerHTML = '<div class="fieldDescription">No results.</div>';
                    return;
                }
                results.innerHTML = '<h2 class="sectionTitle">Results</h2><div class="itemsContainer vertical-list">' + list.map(function (r, i) {
                    // Buttons, as Jellyfin's own list rows: a TV remote reaches only what can take focus (focusManager.js:47-54 at 12.4).
                    return '<button type="button" class="listItem listItem-button listItem-border abp-result" data-result="' + i + '">' +
                        '<div class="listItemImage listItemImage-large">' + (r.CoverUrl ? '<img class="abp-img" alt="" loading="lazy" src="' + esc(r.CoverUrl) + '">' : '') + '</div>' +
                        '<div class="listItemBody three-line">' +
                            '<div class="listItemBodyText">' + esc(r.Title) + (r.Subtitle ? ': ' + esc(r.Subtitle) : '') + '</div>' +
                            '<div class="listItemBodyText secondary">' + esc(r.Authors.join(', ')) + (r.Year ? ' · ' + r.Year : '') +
                                (r.Narrators.length ? ' · narrated by ' + esc(r.Narrators.join(', ')) : '') + '</div>' +
                            '<div class="listItemBodyText secondary">' + esc(r.Source) + (r.Series ? ' · ' + esc(r.Series) + (r.SeriesIndex != null ? ' #' + esc(r.SeriesIndex) : '') : '') +
                                (r.DurationMinutes ? ' · ' + human(r.DurationMinutes * 60 * TICKS) : '') + ' · match ' + Math.round(r.Score * 100) + '%</div>' +
                        '</div></button>';
                }).join('') + '</div>';
            }, function (err) {
                reasonOf(err).then(function (why) {
                    if (mine === searches) {
                        results.innerHTML = '<div class="fieldDescription">' + esc(why || 'Search failed.') + '</div>';
                    }
                });
            });
        };
        d.el.querySelector('form').addEventListener('submit', function (e) {
            e.preventDefault();
            search();
        });
        results.addEventListener('click', function (e) {
            var row = e.target.closest('[data-result]');
            if (!row) {
                return;
            }
            var r = found[parseInt(row.getAttribute('data-result'), 10)];
            confirmDialog({ title: L('Identify', 'Identify'), text: 'Use "' + r.Title + '"? The description, cover and people will be replaced.', confirmText: L('ButtonOk', 'OK') }).then(function (ok) {
                if (!ok) {
                    return;
                }
                api.post('Books/' + book.Id + '/Metadata/Apply', null, { Source: r.Source, Id: r.Id }).then(function () {
                    toast('Metadata updated');
                    closeDialog(d);
                    bookChanged(book.Id);
                }, function (err) { toastWhy(err, 'Could not apply that match'); });
            });
        });
        search();
        return d;
    }

    // ------------------------------------------------------------------ combine or convert a book's files (admins)

    // The formats the server makes (its AudioFormat), each with what it means for the people listening.
    var COMBINE_FORMATS = [
        { id: 'aac', name: 'AAC (m4b)', short: 'AAC', file: 'm4b',
            text: 'Plays on almost every device. The official Windows and macOS apps of Jellyfin Desktop can\'t play it, so the server converts it as it plays there.' },
        { id: 'opus', name: 'Opus (m4b)', short: 'Opus', file: 'Opus m4b',
            text: 'The smallest files for the same quality. Plays in browsers, the Android app and every Jellyfin Desktop app. Older iPhones, iPads and Macs (before iOS 17, or Safari 17 on a Mac) may need the server to convert it as it plays.' },
        { id: 'mp3', name: 'MP3', short: 'MP3', file: 'MP3',
            text: 'Plays everywhere, old devices included, but takes about 1.5 to 2 times the space of Opus for the same quality. Chapters are kept as MP3 chapter tags.' }
    ];

    // One option of a choice of one: Jellyfin's list item, with its radio icons.
    function choiceRow(attr, value, on, label, text, aside, disabled) {
        return '<button type="button" class="listItem listItem-button abp-choice" role="radio" aria-checked="' + !!on + '" ' + attr + '="' + esc(value) + '"' + (disabled ? ' disabled' : '') + '>' +
            icon(on ? 'radio_button_checked' : 'radio_button_unchecked', 'listItemIcon listItemIcon-transparent') +
            '<div class="listItemBody"><div class="listItemBodyText">' + esc(label) + '</div><div class="listItemBodyText secondary">' + esc(text) + '</div></div>' +
            (aside ? '<div class="listItemAside secondary">' + esc(aside) + '</div>' : '') + '</button>';
    }

    // A book in several files can become one file, have each file converted, or both (one file in another format);
    // a one-file book can be converted. Combining starts in the files' own format where they share Opus (copied,
    // where their settings are the same) and in AAC otherwise, as Combine always made; converting starts with no format picked.
    function openCombine(book) {
        var title = combineTitle(book);
        var d = formDialog(title, '<div class="abp-combine"><div class="fieldDescription">Loading…</div></div>', 'abp-combine-dialog');
        var box = d.el.querySelector('.abp-combine');
        var poll = shownTimer(function () { ask(); }, 2000), watching = false; // a running job's status, 2 s after each answer
        var last = null; // the server's last answer
        var oneFile = null; // set from the first answer
        var format = null;
        var picked = false; // the admin picked the format (else it is the default)
        var formatOf = function (id) { return COMBINE_FORMATS.filter(function (f) { return f.id === id; })[0] || null; };
        var codecs = function () { return (last && last.Codecs) || []; };
        var allIn = function (id) { return codecs().length > 0 && codecs().every(function (c) { return c === id; }); };
        var usable = function (id) { return oneFile || !allIn(id); }; // converting files already in the format does nothing
        var fallback = function () { return oneFile ? (allIn('opus') ? 'opus' : 'aac') : null; };
        var form = function (s) {
            var many = s.FileCount > 1;
            var named = codecs().map(function (c) { var f = formatOf(c); return f ? f.short : c.toUpperCase(); }).join(' and ');
            var html = '<p>This book is ' + (many ? s.FileCount + ' files' : 'one file') + (named ? ' (' + esc(named) + ')' : '') + '.</p>';
            if (many && !s.CannotCombine) {
                html += '<h2 class="sectionTitle">Files</h2><div class="itemsContainer vertical-list abp-choices" role="radiogroup" aria-label="Files">' +
                    choiceRow('data-one', 'true', oneFile, 'One file', 'Combines the files into one, with chapters, tags and cover, so the book resumes and skips like a single file everywhere.') +
                    choiceRow('data-one', 'false', !oneFile, 'Keep the files', 'Converts each file on its own. Files already in the format stay as they are.') +
                    '</div>';
            }
            html += '<h2 class="sectionTitle">Format</h2><div class="itemsContainer vertical-list abp-choices" role="radiogroup" aria-label="Format">' +
                COMBINE_FORMATS.map(function (f) {
                    return choiceRow('data-format', f.id, format === f.id, f.name, f.text, allIn(f.id) ? 'Current' : '', !usable(f.id));
                }).join('') + '</div>';
            var f = formatOf(format);
            html += '<p class="fieldDescription">' + (oneFile ? 'Files that are all in that format, with the same settings, are joined without re-encoding. ' : '') +
                (many ? 'The originals are kept in a hidden folder until you delete them, and everyone\'s progress, bookmarks, speed and voice boost move to the new ' + (oneFile ? 'file.' : 'files.')
                    : 'The original is kept in a hidden folder until you delete it, and everyone\'s progress, bookmarks, speed and voice boost move to the new file.') + '</p>' +
                '<button type="button" class="raised button-submit block emby-button" data-act="combine"' + (f ? '' : ' disabled') + '>' +
                    esc(!f ? 'Pick a format' : oneFile ? 'Combine into one ' + f.file : 'Convert to ' + f.short) + '</button>';
            return html;
        };
        var show = function (s) {
            if (d.closed) {
                poll.stop();
                return;
            }
            last = s;
            var busy = s.State === 'queued' || s.State === 'running' || s.State === 'verifying';
            if (oneFile === null) {
                oneFile = s.FileCount > 1 && !s.CannotCombine;
            }
            if (!picked) {
                format = fallback();
            }
            var html = '';
            if (busy) {
                html += '<p>' + esc(s.Message || 'Working…') + '</p>' +
                    '<div class="itemProgressBar abp-combine-progress"><div class="itemProgressBarForeground" style="width:' + (s.Percent || 0) + '%;"></div></div>' +
                    '<p class="fieldDescription">' + Math.round(s.Percent || 0) + '%</p>';
            } else if (s.State === 'done' || s.State === 'failed') {
                html += '<p' + (s.State === 'failed' ? ' class="abp-error"' : '') + '>' + esc(s.Message || '') + '</p>';
            }
            if (!busy && s.CannotConvert) {
                html += '<p class="fieldDescription">' + esc(s.CannotConvert) + '</p>';
            }
            if (!busy && !s.CannotConvert && s.State !== 'done') {
                html += form(s);
            }
            if (s.OriginalFiles > 0) {
                html += '<p class="fieldDescription" style="margin-top:2em;">Original files kept: ' + s.OriginalFiles + ' (' + (s.OriginalBytes / 1073741824).toFixed(2) + ' GB).</p>' +
                    '<button type="button" class="raised button-delete block emby-button" data-act="delete-originals">Delete original files</button>';
            }
            box.innerHTML = html;
            poll.stop();
            if (busy) {
                watching = true;
                poll.soon();
            } else if (watching) {
                watching = false;
                if (s.State === 'done') {
                    toast(oneFile ? 'Combined' : 'Converted');
                    bookChanged(book.Id); // the page behind shows its new files
                }
            }
        };
        var ask = function () {
            api.get('Books/' + book.Id + '/Combine').then(show, function (err) {
                if (!d.closed && watching) { // a 404: over, how isn't known (the server restarted meanwhile, say)
                    return notFound(err) ? show({ CannotConvert: 'The files have changed. Open the book again from your library.' }) : poll.soon();
                }
            });
        };
        d.onClose = poll.stop;
        box.addEventListener('click', function (e) {
            var row = e.target.closest('.abp-choice');
            if (row) {
                var which = row.hasAttribute('data-one') ? 'data-one' : 'data-format';
                var value = row.getAttribute(which);
                if (which === 'data-one') {
                    oneFile = value === 'true';
                    picked = picked && usable(format);
                } else {
                    format = value;
                    picked = true;
                }
                show(last);
                var again = box.querySelector('[' + which + '="' + value + '"]'); // the list is drawn anew: keep the keyboard's place
                if (again) {
                    again.focus({ preventScroll: true });
                }
                return;
            }
            var act = e.target.closest('[data-act]');
            if (!act) {
                return;
            }
            if (act.getAttribute('data-act') === 'combine') {
                var f = formatOf(format);
                var many = last.FileCount > 1;
                if (!f) {
                    return;
                }
                var text = oneFile ? 'Combine the files of "' + book.Title + '" into one ' + f.file + '?'
                    : 'Convert ' + (many ? 'the files of "' + book.Title + '"' : '"' + book.Title + '"') + ' to ' + f.short + '?';
                confirmDialog({ title: title, text: text + (oneFile && last.JoinsInto === f.id ? '' : ' This can take a few minutes.'), confirmText: oneFile ? 'Combine' : 'Convert' }).then(function (ok) {
                    if (!ok) {
                        return;
                    }
                    act.disabled = true;
                    api.post('Books/' + book.Id + '/Combine', null, { OneFile: oneFile, Format: f.id }, true).then(show, function (r) {
                        toastWhy(r, 'Could not start (is the book playing?)').then(function () { act.disabled = false; });
                    });
                });
            } else if (act.getAttribute('data-act') === 'delete-originals') {
                confirmDialog({ title: L('Delete', 'Delete'), text: 'Delete the original files of "' + book.Title + '" for good?', confirmText: L('Delete', 'Delete'), danger: true }).then(function (ok) {
                    if (!ok) {
                        return;
                    }
                    api.del('Books/' + book.Id + '/Originals').then(function () {
                        toast('Original files deleted');
                        last.OriginalFiles = 0; // gone, whether or not the server answers now
                        show(last);
                        ask();
                    }, function (err) { toastWhy(err, 'Could not delete the original files'); });
                });
            }
        });
        fillDialog(d, box, api.get('Books/' + book.Id + '/Combine'), show, 'Could not load the files of this book.');
        return d;
    }

    // ------------------------------------------------------------------ Jellyfin's own detail pages

    // With "Open audiobooks in the plugin" off, Jellyfin's own pages stay; a book's page gets two more of its round
    // buttons: listen (resume) and chapters. Called on each route and DOM change (and each second, for a page shown
    // again by a class change), so they go in once the page's button bar is there, and again if it is drawn anew.
    // detailAsk: {id, bar, book, at, stale, failed}: the page last asked about, and when; no book while asking, or when it
    // isn't one's page; stale once the listener's progress has changed since (hookLiveUpdates), for "Listen" to become
    // "Resume"; failed: the server couldn't be asked (failedNow).
    var detailAsk = null;

    function detailButtons() {
        // With the plugin's pages on, a book's own page is the plugin's; only "Open in Jellyfin" shows Jellyfin's.
        if (!cfg || !cfg.ShowDetailButtons || (cfg.OpenLibrariesInBrowser && !nativeAsked(location.hash))) {
            return;
        }
        var m = /^#\/details\?(.*)$/i.exec(location.hash);
        if (!m) {
            return;
        }
        var id = new URLSearchParams(m[1]).get('id');
        if (!id) {
            return;
        }
        var bar = shown('.itemDetailPage .mainDetailButtons');
        if (!bar) {
            return;
        }
        var ask = detailAsk, same = ask && ask.id === id && ask.bar === bar;
        if (same && !(ask.stale && elapsed(ask.at) >= LIVE_GAP) && !due(ask.failed)) {
            if (ask.book && !bar.querySelector('.abp-detail-primary')) {
                addDetailButtons(bar, id, ask.book); // the bar drawn anew
            }
            return;
        }
        if (!same) {
            bar.querySelectorAll('.abp-detail-btn').forEach(function (n) { n.remove(); });
        }
        ask = detailAsk = { id: id, bar: bar, book: same ? ask.book : undefined, at: Date.now(), failed: same ? ask.failed : null };
        asking(ask.failed);
        // The book's card carries its progress, which is all the buttons need (no chapter list).
        resolveBook(normId(id)).then(function (book) {
            ask.failed = book === null ? failedNow(ask.failed) : null;
            if (book !== null) { // no answer: what the buttons show stays
                ask.book = book;
            }
            if (book && detailAsk === ask) {
                addDetailButtons(bar, id, book);
            }
        });
    }

    function addDetailButtons(bar, id, book) {
        var bookId = book && book.Id;
        if (!bookId || !location.hash.includes(id)) {
            return;
        }
        var label = isStarted(book) ? L('ButtonResume', 'Resume') + ' · ' + leftLabel(book) : 'Listen';
        var there = bar.querySelector('.abp-detail-primary');
        if (there) {
            setTitle(there, label);
            return;
        }
        var listen = el(detailButton('listen', 'headphones', label, 'abp-detail-btn abp-detail-primary'));
        var chap = el(detailButton('chapters', 'list', 'Chapters and bookmarks', 'abp-detail-btn'));
        listen.addEventListener('click', function () { playOrOpen(bookId); });
        chap.addEventListener('click', function () { openBook(bookId); });
        bar.insertBefore(chap, bar.firstChild);
        bar.insertBefore(listen, bar.firstChild);
    }

    // ================================================================== start-up

    // ------------------------------------------------------------------ routing

    // Jellyfin's own audiobook views (the library, author and series folders, book and chapter pages) show the
    // plugin's page in their place, at the same URL, so Back and Forward work as they do everywhere in Jellyfin.
    // A link with abpNative=1 (the menu's "Open in Jellyfin") still reaches Jellyfin's page.
    var locateCache = {};

    function nativeAsked(hash) {
        return /[?&]abpNative=1/.test(hash);
    }

    function routeItemId(hash) {
        // Jellyfin's Search names the library it was opened from (parentId: SearchButton.tsx 14-27 at 12.4): its own page.
        if (/^#\/search\b/.test(hash)) {
            return null;
        }
        var details = /^#\/details\?(?:.*&)?id=([0-9a-fA-F-]{32,36})/i.exec(hash);
        if (details) {
            return normId(details[1]);
        }
        var parent = /[?&](?:parentId|topParentId)=([0-9a-fA-F-]{32,36})/i.exec(hash);
        return parent ? normId(parent[1]) : null;
    }

    // Where in DogEar an item belongs; false when it is in no audiobook library (remembered), null when the server
    // couldn't be asked.
    function locate(id) {
        if (locateCache[id] !== undefined) {
            return Promise.resolve(locateCache[id]);
        }
        if (cfg.LibraryIds && cfg.LibraryIds.some(function (l) { return normId(l) === id; })) {
            locateCache[id] = { LibraryId: id };
            return Promise.resolve(locateCache[id]);
        }
        var cache = locateCache;
        return api.get('Locate/' + id).then(function (r) {
            cache[id] = r;
            return r;
        }, function (err) {
            if (notFound(err)) {
                cache[id] = false;
                return false;
            }
            return null;
        });
    }

    function screenFor(loc) {
        if (loc.BookId) {
            return { kind: 'book', arg: { id: loc.BookId } };
        }
        if (loc.Series) {
            return { kind: 'series', arg: { series: loc.Series, author: loc.Author || null } };
        }
        if (loc.Author) {
            return { kind: 'browser', arg: { libraryId: loc.LibraryId, search: loc.Author } };
        }
        return { kind: 'browser', arg: { libraryId: loc.LibraryId } };
    }

    function takeOver() {
        var href = location.href, hash = location.hash;
        if (onQueueRoute(hash)) {
            syncPlayerRoute();
            return;
        }
        if (!cfg.OpenLibrariesInBrowser || nativeAsked(hash)) {
            return;
        }
        var id = routeItemId(hash);
        if (!id) {
            return;
        }
        if (locateCache[id]) {
            document.documentElement.classList.add('abp-cover'); // known: hide Jellyfin's page from the start
        }
        locate(id).then(function (loc) {
            if (location.href !== href) {
                return;
            }
            routeFailed = loc === null ? failedNow(routeFailed) : null;
            if (!loc) {
                if (!screens.length) {
                    document.documentElement.classList.remove('abp-cover');
                }
                return;
            }
            var target = screenFor(loc);
            if (!screens.some(function (s) { return s.bound; })) {
                openScreen(target.kind, target.arg, { bound: true });
            }
        });
    }

    function onRoute() {
        if (!cfg) {
            return;
        }
        // Each step through safely: one that throws (another script's broken DOM) leaves the others to run.
        safely('android hooks', hookAndroid);
        // Links from the settings page's health report: #/home?abpBook=<id>
        var linked = /[?&]abpBook=([0-9a-fA-F-]{32,36})/.exec(location.hash);
        if (linked) {
            location.replace(location.href.replace(/([?&])abpBook=[^&]*&?/, '$1').replace(/[?&]$/, ''));
            setTimeout(function () { openBook(normId(linked[1])); }, 300);
        }
        safely('bar', updateBar);
        if (isHome()) {
            // One page load reaches here several times (settings arriving, Jellyfin's viewshow): rows fetched in the
            // last 3 s with no change reported since are current.
            if (shelfStale || elapsed(shelfAt) > 3000) {
                shelfStale = false;
                safely('home rows', refreshShelf);
            }
            // Jellyfin's later changes to the page (its sections arriving or rebuilt) are the page watcher's (boot).
            safely('home rows', placeShelf);
        }
        if (detailAsk && !detailAsk.book) {
            detailAsk = null; // a page that wasn't a book's, or couldn't be asked about, is asked about again on a new visit
        }
        safely('book buttons', detailButtons);
    }

    // Jellyfin's router changes pages with pushState, which fires no event; catch it right away so the plugin's pages
    // close (or take over) before Jellyfin's next page shows. A new entry at the same URL is a link to the page that's
    // already showing (the header's Home on the home page, say), so it closes the plugin's pages too; only Jellyfin's
    // dialogs, which add entries of their own (marked "dialogs"), leave them.
    function watchNavigation() {
        var h = window.history;
        ['pushState', 'replaceState'].forEach(function (name) {
            var original = h[name];
            if (typeof original !== 'function' || original.__abp) {
                return;
            }
            var wrapped = function (st) {
                var r = original.apply(this, arguments);
                if (onLocation()) {
                    setTimeout(onRoute, 50);
                } else if (!(st && st.usr && st.usr.dialogs && st.usr.dialogs.length)) {
                    syncHistory();
                }
                return r;
            };
            wrapped.__abp = true;
            h[name] = wrapped;
        });
    }

    // ------------------------------------------------------------------ sizes, styles and the stop button from the settings

    // Card and text size from the plugin settings; 1 is Jellyfin's own size (Custom CSS can override the variables).
    function applySizes() {
        var root = document.documentElement;
        var card = cfg.CardScale > 0 ? cfg.CardScale : 1, text = cfg.TextScale > 0 ? cfg.TextScale : 1;
        root.style.setProperty('--abp-card-scale', String(card));
        root.style.setProperty('--abp-text-scale', String(text));
        root.classList.toggle('abp-card-scaled', Math.abs(card - 1) > 0.01);
        root.classList.toggle('abp-text-scaled', Math.abs(text - 1) > 0.01);
    }

    // Jellyfin's page fills the space under the header; the phone layout's percentages depend on that height. vh first:
    // an engine with no dvh (old TVs; jellyfin-web 12.4 supports Chrome 27 on) ignores the second.
    // The other layouts take the height their content has (fill false).
    function fillBelowHeader(el, fill) {
        el.style.height = '';
        if (!fill) {
            return;
        }
        var top = Math.max(0, Math.round(el.getBoundingClientRect().top + window.scrollY)) + 'px';
        el.style.height = 'calc(100vh - ' + top + ')';
        el.style.height = 'calc(100dvh - ' + top + ')';
    }

    function addStyle(id, css) {
        if (document.getElementById(id)) {
            return;
        }
        var s = document.createElement('style');
        s.id = id;
        s.textContent = css;
        document.head.appendChild(s);
    }

    // Jellyfin's own Continue Listening row lists individual chapter files; ours replaces it. Its section has no class
    // of its own (homesections.js at 12.4 names sections by their place), only its row's data-monitor
    // (sections/resume.ts:18 at 12.4): an engine with no :has() (old TVs, Chrome before 105) hides it by script
    // (hideNativeRows). With DogEar's row off, Jellyfin's stays: home would list nothing being heard.
    var NATIVE_ROWS = '.itemsContainer[data-monitor="audioplayback,markplayed"]', rowsByScript = false;
    function nativeRowsCss() {
        if (cfg.HideNativeContinueListening && cfg.ShowHomeShelf) {
            addStyle('abp-native-rows-css', '.homeSectionsContainer > .verticalSection:has(' + NATIVE_ROWS + '){display:none !important}');
            rowsByScript = !(window.CSS && CSS.supports && CSS.supports('selector(:has(a))'));
        }
    }

    function hideNativeRows() {
        if (!rowsByScript || !isHome()) {
            return;
        }
        var rows = document.querySelectorAll('.homeSectionsContainer > .verticalSection ' + NATIVE_ROWS);
        for (var i = 0; i < rows.length; i++) {
            var section = rows[i].closest('.verticalSection');
            if (section && section.style.display !== 'none') {
                section.style.setProperty('display', 'none', 'important');
            }
        }
    }

    function nativeStopCss() {
        if (cfg.AlwaysShowNativeStopButton) {
            addStyle('abp-stop-css', '@media all and (max-width: 80em){.nowPlayingBarCenter .stopButton{display:inline-flex !important}}' +
                '.layout-mobile .nowPlayingBarRight .abp-native-stop{display:inline-flex !important}');
        }
    }

    // Mobile layout hides the centre controls; add a stop button next to play/pause there.
    function mobileStopButton() {
        if (!cfg || !cfg.AlwaysShowNativeStopButton) {
            return;
        }
        var right = document.querySelector('.layout-mobile .nowPlayingBar .nowPlayingBarRight');
        if (!right || right.querySelector('.abp-native-stop')) {
            return;
        }
        var b = el('<button type="button" class="mediaButton abp-native-stop paper-icon-button-light" title="' + esc(L('ButtonStop', 'Stop')) + '">' + icon('stop') + '</button>');
        b.addEventListener('click', function (e) {
            e.stopPropagation();
            askStop();
        });
        var pp = right.querySelector('.playPauseButton');
        right.insertBefore(b, pp ? pp.nextSibling : right.firstChild);
    }

    // ------------------------------------------------------------------ live updates

    // Refresh what shows books when progress changes on another device (Jellyfin pushes UserDataChanged over its
    // websocket). While anything plays, Jellyfin sends these every few seconds, and each refresh works out progress for
    // every book, so: a short pause to catch the burst, at most one refresh per 30 s from these messages, and none
    // while the page is hidden or elsewhere (it catches up when the home page is shown again).
    var LIVE_GAP = 30000;
    var liveTimer = null, liveAt = 0, shelfStale = false;

    function refreshStaleShelf() {
        clearTimeout(liveTimer);
        liveTimer = null;
        if (!shelfStale || document.hidden || !isHome()) {
            return;
        }
        var wait = Math.max(2500 - elapsed(shelfStale), LIVE_GAP - elapsed(liveAt));
        if (wait > 0) {
            liveTimer = setTimeout(refreshStaleShelf, wait);
            return;
        }
        shelfStale = false;
        liveAt = Date.now();
        refreshShelf();
    }

    // Jellyfin's websocket messages of the given types, through the ApiClient's subscribe (jellyfin-web 12). False when
    // there is no ApiClient yet.
    function onServerMessage(types, fn) {
        var c = client();
        if (c && typeof c.subscribe === 'function') {
            c.subscribe(types, fn);
            return true;
        }
        return false;
    }

    function hookLiveUpdates() {
        var c = client();
        if (!c || c.__abpLive) {
            return;
        }
        c.__abpLive = onServerMessage(['UserDataChanged', 'LibraryChanged'], function () {
            detailCache = {};
            if (detailAsk) {
                detailAsk.stale = true;
            }
            shelfStale = shelfStale || Date.now();
            if (!liveTimer) {
                refreshStaleShelf();
            }
        });
        onServerMessage(['LibraryChanged'], forgetUnknown);
    }

    // Items DogEar didn't know are asked about again: one may have become a book since, by a scan (LibraryChanged) or by a
    // library ticked in DogEar's settings (onLocation). New caches, so that an older answer still on its way lands in the
    // old ones.
    function forgetUnknown() {
        resolveCache = known(resolveCache);
        resolvePending = {};
        locateCache = known(locateCache);
        var id = state.itemId;
        if (id && !state.detail && !state.resolving && !state.resolveFailed) {
            // The file playing, of no book until now: followed (look) once it is one's, and left alone otherwise.
            resolveItem(id).then(function (bookId) {
                if (bookId !== false && state.itemId === id && !state.detail && !state.resolving) {
                    state.resolveFailed = { id: id, at: 0 };
                    tickSoon();
                }
            });
        }
    }

    function known(cache) {
        var kept = {};
        Object.keys(cache).forEach(function (id) {
            if (cache[id] !== false) {
                kept[id] = cache[id];
            }
        });
        return kept;
    }

    // ------------------------------------------------------------------ start-up and boot

    // ---- the user's settings: asked for at start and at sign-in, and again after a failure

    // Someone else signed in without the page reloading (Jellyfin's sign out and in): nothing kept for the last user
    // may show, not the cached books, the rows, nor where their items lead.
    function forgetUser() {
        clearTimeout(configRetry.timer);
        configRetry = { ms: 1000, timer: null };
        resolveCache = {};
        resolvePending = {};
        state.pickedBook = null; // their own pick
        detailCache = {};
        detailPending = {};
        locateCache = {};
        shelfBooks = {};
        places = {};
        screens.forEach(function (s) { s.later = {}; });
        if (cfg) {
            // Their own settings go too (admin entries, libraries); the rest, the same for all, stays for open pages.
            cfg.IsAdmin = false;
            cfg.LibraryIds = [];
            cfg.LibraryName = null;
        }
        // The last user's remotes here are told nothing more: the new user's book isn't theirs, nor the token to send it.
        watchers = {};
        reported = { key: null, at: 0, owed: false };
        observed = null;
        mySession = null; // a session's key holds the user (SessionManager.cs:481-482 at 12.4): theirs is another
        if (remote) {
            // Signed out and in between two of watchRemote's looks, which see Jellyfin's same choice of device: the last
            // user's control of it and its book go. No bye: the new user's token would send it for the last user's watch.
            leaveRemote(true);
        }
        // The last user's book goes too, with what was theirs in it (speed, a credits chapter picked, the sleep timer),
        // unless it plays here (anyones). A file in the player that isn't known as a book's is looked up again as this
        // user's (look).
        settingsKnown = {};
        state.ratePick = null;
        state.resolving = null;
        state.planned.creditsWait = null; // their Next into the end credits (creditsEnd)
        // A start of the last user's on its way, their next book's too. Not a move in the book playing once it is sent to
        // jellyfin-web, which has let go of the file before: that book plays on.
        if (!state.planned.file || fileIndexOf(state.itemId) < 0 || fileIndexOf(state.planned.file) < 0) {
            dropPlan();
        }
        if (state.goingOn) {
            state.goingOn.off = true; // not asked for yet
        }
        if (fileIndexOf(state.itemId) >= 0) {
            state.detail = anyones(state.detail);
        } else {
            if (!state.itemId) {
                clearSleep();
            }
            state.detail = null;
            state.creditsAllowed = null;
            state.itemId = null;
        }
        render();
        tickSoon();
        earlyHome = null;
        shelfAt = 0;
        shelfFailed = null;
        homeSections = null;
        Object.keys(shelves).forEach(function (key) {
            var sh = shelves[key];
            if (sh) {
                sh.innerHTML = '';
                sh.__abpHtml = '';
                sh.style.display = 'none';
            }
        });
    }

    // After a failed load of the settings a hidden page waits before asking again, on a timer of its own: 1 s, then 2,
    // 4 ... up to a minute. A shown page asks again each time (each second, each page), and as soon as a hidden page
    // shows; a page change and a sign-in ask at once, hidden or not (the sign-in once jellyfin-web has made DogEar's
    // player, which hands over its ServerConnections: hookSignIn).
    var configRetry = { ms: 1000, timer: null };

    // Jellyfin's sign-in without a reload (a sign-in, a session restored once the server answers, another user or
    // server): this user's settings are asked for at once, a hidden page too. jellyfin-web sends it from its own promise
    // of the sign-in, which an error here would break (jellyfin-web 12.4's src/lib/jellyfin-apiclient/connectionManager.js, onLocalUserSignIn 203-213).
    function hookSignIn() {
        var sc = jellyfin('ServerConnections'), events = jellyfin('events');
        if (!sc || !events || sc.__abpSignIn) {
            return;
        }
        sc.__abpSignIn = true;
        events.on(sc, 'localusersignedin', function () {
            autoCastDue = true;
            startOrRetry();
        });
        events.on(sc, 'connected', startOrRetry); // all it sends when the user's own details fail to load (616-627)
    }

    function start() {
        if (!signedIn()) {
            return false;
        }
        var uid = normId(client().getCurrentUserId());
        if (knownUser && knownUser !== uid) {
            forgetUser();
        }
        knownUser = uid;
        if (uid === userId || configLoading) {
            return true; // this user's settings are loaded, or on their way (a failed request clears userId to retry)
        }
        userId = uid;
        configLoading = true;
        // A load that starts on home asks for the rows right away, alongside the settings, instead of after them (one
        // round trip fewer before the rows show). Skipped when the last settings seen on this device had every row off.
        if (isHome() && !earlyHome && store('homeRows') !== '0') {
            var early = earlyHome = { at: Date.now(), promise: api.get('Home') };
            early.promise.catch(function () {
                early.promise = null; // asked again once the settings are in, not at each of their own tries
            });
        }
        // An answer for a user who has since signed out (start() found someone else while it was on its way, or the
        // ApiClient has: a start() that threw before it looked): the settings of the one signed in now are asked for
        // instead.
        var stale = function () {
            var c = client(); // none after a server switch: stale, not an error
            var current = c && typeof c.getCurrentUserId === 'function' ? safely('start', function () { return normId(c.getCurrentUserId()); }) : '';
            if (knownUser === uid && current === uid) {
                return false;
            }
            configLoading = false;
            userId = null;
            startOrRetry();
            return true;
        };
        api.get('Client/Config').then(function (conf) {
            if (!stale()) {
                settingsLoaded(conf);
            }
        }, function () {
            if (!stale()) {
                settingsFailed();
            }
        });
        return true;
    }

    // The settings came (start()): what waited for them.
    function settingsLoaded(conf) {
        configLoading = false;
        clearTimeout(configRetry.timer);
        configRetry.ms = 1000; // a later failure waits 1 s again
        cfg = conf;
        // Each step apart: one that throws leaves the rest to run, and nothing runs them again before the next load.
        // First what waited for the settings: a look at the player (a book started before they came found none).
        safely('look after settings', tickSoon);
        safely('home rows setting', function () { store('homeRows', homeRowsOn(conf) ? '1' : '0'); });
        safely('version', function () {
            window.__audiobooksPlugin.version = conf.Version || window.__audiobooksPlugin.version;
        });
        safely('sizes', applySizes);
        safely('stop button style', nativeStopCss);
        safely('home rows style', nativeRowsCss);
        safely('live updates', hookLiveUpdates);
        safely('remote messages', hookRemote);
        if (!watchEnvironment.done) {
            watchEnvironment.done = true; // first: one that throws isn't run again, half done, at the next load
            safely('page events', watchEnvironment);
            safely('audio events', watchAudioElement);
        }
        // The page's own work.
        safely('take over', takeOver);
        safely('route', onRoute);
        // What else waited for the settings: the Android app's hooks, and the device controlled from here (its
        // answer to the hello comes through hookRemote's subscription, above).
        safely('android hooks', hookAndroid);
        safely('device after settings', watchRemote);
    }

    // The settings didn't come (start()): asked for again later.
    function settingsFailed() {
        configLoading = false;
        userId = null; // retry later (plugin disabled or not logged in yet)
        var retryIn = 1000;
        if (document.hidden) {
            retryIn = configRetry.ms;
            configRetry.ms = Math.min(retryIn * 2, 60000);
        } else {
            configRetry.ms = 1000; // asked again each time: should the page hide, its first wait is 1 s
        }
        clearTimeout(configRetry.timer);
        configRetry.timer = setTimeout(startOrRetry, retryIn);
    }

    // start() where nothing else asks for the settings soon (the retry, a stale answer, Jellyfin's sign-in, a page
    // change): a throw counts as a failed load, so the retries go on (bare, it ended them: a hidden
    // page asked again only once shown). Settings already in stay so: the retry asks again only for another user
    // (cleared, they were asked for and taken again). Not with a load on its way, which settles itself: cleared under
    // it, the settings were asked for twice.
    function startOrRetry() {
        if (safely('start', start) === undefined && !configLoading) {
            var kept = userId;
            settingsFailed();
            userId = kept;
        }
    }

    // ---- boot: the styles, the hooks, the page watcher and the 1 s timer

    // Jellyfin's styles for the components the plugin's screens use (jellyfin-fallback.css), then the plugin's own,
    // at the end of <head>: after Jellyfin's main stylesheet, before its theme and the stylesheets it loads later.
    // That is where Jellyfin's own copies of those rules would sit, so the cascade treats them the same.
    function loadStyles() {
        var own = document.querySelector('link[href*="Audiobooks/Client/audiobooks.css"]');
        var base = own ? own.href : scriptSrc.replace(/audiobooks\.js/, 'audiobooks.css');
        if (!base || document.querySelector('link[data-abp-fallback]')) {
            return;
        }
        var fallback = document.createElement('link');
        fallback.rel = 'stylesheet';
        fallback.href = base.replace('audiobooks.css', 'jellyfin-fallback.css');
        fallback.setAttribute('data-abp-fallback', '');
        document.head.appendChild(fallback);
        if (!own) {
            own = document.createElement('link');
            own.rel = 'stylesheet';
            own.href = base;
        }
        document.head.appendChild(own);
    }

    // Jellyfin restores the session shortly after this script runs: start() is tried each 50 ms, so that it runs the
    // moment it has, rather than at the next run of the 1 s timer (that wait put the rows up to a second behind
    // Jellyfin's own). For a minute at most, and on a shown page only (watchShown): a hidden one asks for the settings as
    // jellyfin-web makes the player (hub.ready), as it signs in and at a page change.
    var startTries = 0, startTimer = null;
    function startSoon() {
        clearInterval(startTimer);
        if (startTries > 1200) {
            return;
        }
        startTimer = setInterval(function () {
            // A try that throws counts too (an ApiClient half made): uncounted, they would go on for the page's life.
            if (safely('start', start) || ++startTries > 1200) {
                startTries = Infinity;
                clearInterval(startTimer);
            }
        }, 50);
    }

    function boot() {
        loadStyles();
        hookPlayerEvents();
        watchNavigation();
        window.addEventListener('popstate', function () {
            var moved = onLocation();
            if (moved) {
                setTimeout(onRoute, 50);
            }
            syncHistory(moved);
        });
        window.addEventListener('hashchange', function () {
            startOrRetry(); // one that throws leaves the page change below: some browsers send no popstate
            if (onLocation()) {
                setTimeout(onRoute, 50);
            }
        });
        document.addEventListener('viewshow', function () { setTimeout(onRoute, 50); }, true);
        keepPlace();
        window.addEventListener('resize', function () {
            document.querySelectorAll('.abp-shelf, .emby-scroller-container.abp-series-row, .abp-people').forEach(function (sh) {
                if (sh.isConnected) {
                    updateScrollButtons(sh);
                }
            });
        });

        // A remote's OK (Enter) on a focused chapter or bookmark row presses it, as it does a button.
        document.addEventListener('keydown', function (e) {
            var t = e.target;
            // And on Upload cover (a label: its file input can't take focus, focusManager.js:51 at 12.4).
            if ((e.key === 'Enter' || e.keyCode === 13) && t && t.classList && t.classList.contains('focusable')
                && (t.classList.contains('abp-row') || t.classList.contains('abp-upload'))) {
                e.preventDefault();
                t.click();
            }
        });

        // The home page re-renders its sections; keep the rows in place.
        // DOM changes arrive in bursts (clocks, progress bars); check at most once per 50 ms. Rows waiting for the page
        // are the exception: they go up in the same change that brings Jellyfin's sections, so they show with
        // Jellyfin's own rows (the 50 ms wait, behind Jellyfin drawing its page, put them up to a quarter of a second
        // after on a phone). At most once per 50 ms too, in case something keeps taking them off again. A hidden page
        // isn't watched (onVisibility stops and starts it): it is checked as it shows, not at each change (Jellyfin's
        // bar redraws each 700 ms while a book plays).
        var moQueued = false, placedAt = 0;
        pageWatcher = new MutationObserver(function (records) {
            safely('page host', keepHost);
            if (!moQueued) { // the checks first, set even when placing the rows below throws (another script's DOM)
                moQueued = true;
                setTimeout(function () {
                    moQueued = false;
                    pageChecks();
                }, 50);
            }
            var waiting = elapsed(placedAt) > 50 && shelfWaiting(records);
            if (waiting) {
                placedAt = Date.now();
                placeShelf(waiting);
            }
        });

        document.addEventListener('visibilitychange', onVisibility);
        watchCacheRestore();
        if (!document.hidden) {
            watchShown();
        }
    }

    // What the page watcher checks after DOM changes, and as the page shows again: the plugin's pages for the route, the
    // home rows' place, the Favorites tab and a book's buttons, the stop button and the now-playing bar. Each runs
    // whatever the one before it threw (another script's broken DOM), its error still reported.
    function pageChecks() {
        if (safely('page change', onLocation)) {
            safely('route', onRoute);
        }
        safely('page host', keepHost); // its place can have gone while the page was hidden
        if (safely('home rows', shelfMisplaced)) {
            safely('home rows', placeShelf);
        }
        safely('home rows', hideNativeRows);
        if (cfg) {
            safely('favorites', watchFavorites);
            safely('book buttons', detailButtons);
        }
        safely('stop button', mobileStopButton);
        safely('bar', updateBar);
    }

    // The 1 s timer runs only while the page shows (root CLAUDE.md, "Scripts every device loads"). As the page shows
    // again, what it and the page's checks would have done while hidden is done at once: the settings asked for, the
    // hooks, a look at the player, the device controlled from here, the page's buttons and rows. Back from the
    // browser's cache (pageshow, persisted) that is done once: a visibilitychange can come before pageshow, after it,
    // or not at all (a page frozen while shown), and whichever of them comes first catches up.
    var secondTimer = null, pageWatcher = null; // pageWatcher: boot's, which watches the page while it shows
    var caughtUp = false; // shown again since the last pagehide (which comes before every stay in the browser's cache)
    function watchShown() { // what runs only while the page shows
        secondTimer = setInterval(eachSecond, 1000);
        pageWatcher.observe(document.body, { childList: true, subtree: true });
        startSoon();
    }

    function onVisibility() {
        if (document.hidden) {
            clearInterval(secondTimer);
            secondTimer = null;
            clearTimeout(remoteTimer);
            clearInterval(startTimer);
            pageWatcher.disconnect();
            dropPick();
            return;
        }
        dropPick(true);
        if (secondTimer) {
            return;
        }
        caughtUp = true;
        watchShown();
        if (cfg && remote) {
            // eachSecond looks for a device only while none is controlled from here. A page the browser held still meanwhile
            // may have been taken for closed, and its device told bye (fromRemote).
            safely('remote', helloAgain);
        }
        safely('each second', eachSecond);
        pageChecks(); // each of its steps in safely
        if (cfg) {
            tickSoon();
        }
    }

    // Back from the browser's cache (pageshow, persisted): caught up unless a visibilitychange did since the browser's
    // pagehide. Not jellyfin-web's own pagehide, which it sends from the page it leaves at every page change
    // (viewManager.js:95 at 12.4, dispatchViewEvent, bubbling up to window).
    function watchCacheRestore() {
        window.addEventListener('pagehide', function (e) {
            if (!(window.CustomEvent && e instanceof window.CustomEvent)) {
                caughtUp = false;
            }
        });
        window.addEventListener('pageshow', function (e) {
            if (e.persisted && !caughtUp) {
                clearInterval(secondTimer); // still set on a page frozen while shown (no visibilitychange either way)
                secondTimer = null;
                onVisibility();
            }
        });
    }

    // The 1 s timer, on a shown page only (onVisibility). A hidden page (a locked phone, a tab in the background) is
    // kept by the player's own events, the settings' retry and Jellyfin's sign-in (hookSignIn, with DogEar's player), and
    // Jellyfin's choice of device and its data on it reaching watchRemote by their events. Each step runs
    // whatever the one before it threw (another plugin's wrapper, another script's broken DOM), its error reported.
    function eachSecond() {
        if (!start()) {
            return;
        }
        if (cfg) {
            safely('android hooks', hookAndroid);
            // A device chosen without a change of player (its commands known only later, say). Once one is controlled
            // from here, watchRemote's own timer follows it.
            if (!remote) {
                safely('remote', watchRemote);
            }
            safely('favorites', watchFavorites); // tab switches only change classes, which the DOM observer doesn't see
            safely('book buttons', detailButtons);
            safely('way back', countWayBack);
            safely('failed page', askFailed);
            // Live updates keep the rows current; polling is the fallback for when the connection is down, and a failed
            // request is asked again sooner (refreshShelf). Not while one is on its way: it would be asked again at its end.
            if (isHome() && !shelfLoading && (elapsed(shelfAt) > (connectionOpen() ? 300000 : 60000)
                || due(shelfFailed))) {
                refreshShelf();
            }
        }
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }
})();
