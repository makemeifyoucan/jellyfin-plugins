/*
 * DogEar (audiobooks for Jellyfin) - web client.
 * Injected into jellyfin-web by the server (browser and the Android app, which loads the same page). It plays books
 * with Jellyfin's own player on the device (the playbackManager the Android app exposes, or the one jellyfin-web hands
 * the plugin's bridge in browsers), so progress reporting, background playback, the Android notification and casting
 * keep working; commands through the server are only the fallback. No jellyfin-web internals are imported.
 *
 * One script, one closure, in three parts (marked "// ===="), each in sections (marked "// ----"):
 *   playback   (first, the bridge hand-over and the shared state) utilities and diagnostics · book data ·
 *              the player element · smart rewind, credits, up next · reaching the player reliably · commands ·
 *              voice boost · speed · sleep timer · media keys / Android notification
 *   UI         Jellyfin's parts (translations, icons, toasts) · history: pages and dialogs · pages · dialogs ·
 *              cards, rows and lists · book actions · home rows · the Favorites tab · the book page · the series page ·
 *              the library page · the player · the now-playing bar · up next · edit metadata · identify · combine ·
 *              Jellyfin's own detail pages
 *   start-up   routing · sizes and styles from the settings · live updates · start-up and boot
 */
(function () {
    'use strict';

    // jellyfin-web loads the plugins listed in config.json (the server adds this one) and gives each its
    // playbackManager. With it the player plays, stops and seeks on this device directly, as the Android app always
    // could, instead of asking the server to send the command back over the websocket (seconds of delay, or lost,
    // whenever that connection is down or reconnecting). The script runs before jellyfin-web's own (see the server's
    // index.html injection), so the name exists when jellyfin-web looks for it.
    var bridgedPm = null;
    var bridgeDeps = null; // Jellyfin's toast, confirm, loading, globalize and appRouter, from the same hand-over
    if (!window.AudiobooksBridge) {
        window.AudiobooksBridge = function () {
            return Promise.resolve(function AudiobooksBridgePlugin(deps) {
                this.name = 'DogEar';
                this.id = 'audiobooks-bridge';
                this.type = 'audiobooks'; // no jellyfin-web feature looks for this type
                this.priority = 1000;
                bridgedPm = (deps && deps.playbackManager) || null;
                bridgeDeps = deps || null;
            });
        };
    }

    if (window.__audiobooksPlugin) {
        return;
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
        fileIndex: 0,
        pos: 0,                // ticks inside current file
        paused: true,
        playing: false,        // something from a book is loaded in the player
        offsetTicks: 0,        // transcoding offset correction
        src: null,             // the element's stream URL the offset below was worked out for
        srcSeenAt: 0,          // when that stream was first seen
        urlStart: 0,           // the StartTimeTicks it was started at (srcOffsetTicks)
        offsetKnown: false,    // whether its currentTime is known to be relative or absolute (offsetTicks)
        seekTarget: null,      // book ticks a seek is going to (null: none)
        lastSeekAt: 0,         // when the last seek was made
        switching: null,       // {at, target}: a change of file or book DogEar started (see look)
        resolving: false,      // the playing file's book is being loaded
        stopAsked: 0,          // when a stop was asked for here
        goneAt: 0,             // when the element's stream went away (a stop, or the gap between two files)
        lastServerSync: 0,
        pausedAt: 0,
        pausedSrc: null,
        creditsAllowed: null,  // {book, index, at}: a credits chapter the listener picked on purpose
        endHandledFor: null,   // book id whose end (auto-play next / finish) has been handled
        endedBook: null,       // book id whose last file the element played to its end (the book's end, see onStopped)
        upNextCancelled: null, // book id whose "up next" countdown was cancelled
        resolveFailed: null    // {id, at}: the playing file whose book couldn't be loaded (retryResolve)
    };
    var resolveCache = {};     // itemId -> bookId | false
    var detailCache = {};      // bookId -> {t, detail}
    var sleep = null;          // {mode:'time', endAt | left + pausedAt} | {mode:'chapter', book, end}
    var settingRate = false;
    // Continue Listening (top of home), Recently Added (above Jellyfin's "Latest" rows), New in Your Series and Listen
    // Again (after them), Audiobooks (Favorites tab)
    var shelves = { cl: null, ra: null, ns: null, la: null, fav: null };
    var shelfLoading = false;
    var earlyHome = null;      // {at, promise}: the home rows, asked for together with the settings when a load starts on home
    var shelfAt = 0; // last shelf refresh, so the periodic refresh doesn't repeat a fresh one
    var homeSections = null;   // the user's Jellyfin home sections in slot order, from the Home request (see homeSlot)

    // ================================================================== playback

    // ------------------------------------------------------------------ utilities

    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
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

    // At most once every two minutes; it ends up in Jellyfin's log (Dashboard › Logs) as "DogEar diagnostics".
    function sendDiagnostics(reason) {
        if (Date.now() - diagSentAt < 120000 || !client()) {
            return;
        }
        diagSentAt = Date.now();
        diag('report', reason);
        api.post('Diagnostics', null, { Reason: reason, UserAgent: navigator.userAgent, Events: diagLog.slice() }).catch(function () {});
    }

    var MEDIA_ERRORS = { 1: 'aborted', 2: 'network', 3: 'decode', 4: 'source not supported' };

    // Jellyfin's audio element. Its events are caught at the document (media events don't bubble, but capture sees
    // them), so an element Jellyfin swaps in is followed from its first event. Handlers run in the order added; one that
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
        return !!(node && node.classList && node.classList.contains('mediaPlayerAudio'));
    }

    // The element, whatever it holds (audioEl: only while it plays something).
    function playerElement() {
        return document.querySelector('audio.mediaPlayerAudio');
    }

    function watchAudioElement() {
        onPlayer('play pause ended stalled emptied waiting', function (a, name) {
            var g = graphs && graphs.get(a);
            diag('audio ' + name, { t: Math.round(a.currentTime || 0), item: itemIdFromSrc(a.src), webAudio: g ? g.ctx.state + (g.on ? ', boost on' : '') : undefined });
        });
        onPlayer('seeked playing pause emptied', function (a, name) { responded(name); });
        onPlayer('error', function (a) {
            var err = a.error;
            diag('audio error', { code: err && err.code, kind: err && MEDIA_ERRORS[err.code], msg: err && err.message, item: itemIdFromSrc(a.src) });
            if (state.detail || playingItemId(a)) {
                sendDiagnostics('audio error: ' + ((err && MEDIA_ERRORS[err.code]) || 'unknown'));
            }
        });
    }

    function watchEnvironment() {
        document.addEventListener('visibilitychange', function () {
            diag('page ' + (document.hidden ? 'hidden' : 'visible'), { webAudio: contextStates() });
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

    function el(html) {
        var d = document.createElement('div');
        d.innerHTML = html.trim();
        return d.firstChild;
    }

    function client() {
        return window.ApiClient;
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

    var api = {
        url: function (path, query) {
            return client().getUrl('Audiobooks/' + path, query);
        },
        get: function (path, query) {
            return client().getJSON(api.url(path, query));
        },
        post: function (path, query, body, json) {
            var req = { type: 'POST', url: api.url(path, query) };
            if (body !== undefined) {
                req.data = JSON.stringify(body);
                req.contentType = 'application/json';
            }
            if (json) {
                req.dataType = 'json';
            }
            return client().ajax(req);
        },
        del: function (path) {
            return client().ajax({ type: 'DELETE', url: api.url(path) });
        }
    };

    // ------------------------------------------------------------------ book data

    // Starting a book asks for its detail from two places at once (the play request and the player noticing the new
    // file); a request already on its way is shared instead of sent twice.
    var detailPending = {};

    function loadDetail(bookId, force) {
        var c = detailCache[bookId];
        if (!force && c && Date.now() - c.t < 15000) {
            return Promise.resolve(c.detail);
        }
        if (detailPending[bookId]) {
            return detailPending[bookId];
        }
        // The maps of the user who asked: an answer that arrives after someone else signed in goes nowhere (forgetUser).
        var cache = detailCache, pending = detailPending;
        var p = pending[bookId] = api.get('Books/' + bookId).then(function (d) {
            delete pending[bookId];
            cache[bookId] = { t: Date.now(), detail: d };
            return d;
        }, function (err) {
            delete pending[bookId];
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

    function chapters() {
        return (state.detail && state.detail.Chapters) || [];
    }

    function fileStart(fileIndex) {
        var f = state.detail && state.detail.Files[fileIndex];
        return f ? f.BookStartTicks : 0;
    }

    function bookPos() {
        return fileStart(state.fileIndex) + state.pos;
    }

    function currentChapter() {
        var list = chapters(), found = null;
        for (var i = 0; i < list.length; i++) {
            var c = list[i];
            if (c.FileIndex < state.fileIndex || (c.FileIndex === state.fileIndex && c.StartTicks <= state.pos + 5000)) {
                found = c;
            } else {
                break;
            }
        }
        return found || list[0] || null;
    }

    function rate() {
        if (remoteOn()) {
            return remote.last.rate || 1;
        }
        var a = audioEl();
        return (a && a.playbackRate) || 1;
    }

    // ------------------------------------------------------------------ the player element

    function audioEl() {
        var a = playerElement();
        // Jellyfin clears the element with src = '' on stop, which reads back as the page URL.
        return a && a.getAttribute('src') && playingItemId(a) ? a : null;
    }

    // Jellyfin's stream URLs: /Audio/<id>/stream.m4b for direct play, /audio/<id>/stream.mp3 or master.m3u8 for a transcode.
    function itemIdFromSrc(src) {
        var m = /\/audio\/([0-9a-f-]{32,36})\//i.exec(src || '');
        return m ? normId(m[1]) : null;
    }

    function isBlob(src) {
        return /^blob:/i.test(src || '');
    }

    // The item the element plays: from its URL, or, when hls.js plays a transcode through a blob: URL that names nothing,
    // from Jellyfin's player.
    function playingItemId(a) {
        var id = itemIdFromSrc(a.src);
        if (id || !isBlob(a.src)) {
            return id;
        }
        var item = fromPlayer('currentItem');
        return item && item.Id ? normId(item.Id) : null;
    }

    // Where Jellyfin's player is in the item, transcoding offset included (its getCurrentTicks), or null.
    function playerTicks() {
        var t = fromPlayer('getCurrentTicks');
        return typeof t === 'number' && t >= 0 ? t : null;
    }

    // What Jellyfin's local player answers, or null when there is none yet. playbackManager's currentItem and
    // getCurrentTicks take the player to ask (they throw without one), so the current player is passed.
    function fromPlayer(method) {
        var pm = localPlayer();
        try {
            if (!pm || typeof pm[method] !== 'function' || !playingHere()) {
                return null; // none, or another device is being controlled: not what this page's element plays
            }
            return pm[method](currentPlayer(pm));
        } catch (e) {
            return null;
        }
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

    // The StartTimeTicks a transcoded stream was started at (0 for direct play / HLS / copied timestamps).
    function srcOffsetTicks(src) {
        if (isDirect(src) || /\.m3u8/i.test(src) || /copytimestamps=true/i.test(src)) {
            return 0;
        }
        var m = /[?&]StartTimeTicks=(\d+)/i.exec(src);
        return m ? parseInt(m[1], 10) : 0;
    }

    function isDirect(src) {
        return /static=true/i.test(src || '');
    }

    function normId(id) {
        return String(id || '').replace(/-/g, '').toLowerCase();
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

    // Between two files Jellyfin's player has no source for a moment (it removes the old one, then asks the server for
    // the next one's playback info, and in browsers checks its URL, before setting it): only a source missing this long
    // is a stop.
    var GAP_MS = 5000;

    // Reads the live player state (see "when to look at the player" below), then sets when to look again.
    function tick() {
        lastTickAt = Date.now();
        look();
        syncMediaControls();
        reportToWatchers();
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
        if (!a) {
            if (state.playing || state.itemId) {
                state.goneAt = state.goneAt || Date.now();
                var asked = state.stopAsked && Date.now() - state.stopAsked < 15000; // a Stop pressed here: no need to wait
                // Jellyfin named what plays next (or playBook did): wait for it, however long it takes to start.
                var coming = state.switching && notYet(state.switching.at + 20000);
                if (!asked && (coming || notYet(state.goneAt + GAP_MS))) {
                    return;
                }
                state.goneAt = 0;
                state.stopAsked = 0;
                state.switching = null;
                state.playing = false;
                state.paused = true;
                onStopped();
            }
            return;
        }
        state.goneAt = 0;

        var id = playingItemId(a);
        if (state.resolving) {
            return;
        }

        trackStream(a);

        var failed = state.resolveFailed;
        if (failed && (failed.id !== id || !notYet(failed.at + 5000))) {
            state.resolveFailed = null;
            if (failed.id === id && state.itemId === id && !state.detail) {
                state.itemId = null; // resolved again just below
            }
        }

        if (id !== state.itemId) {
            state.itemId = id;
            if (fileIndexOf(id) < 0) {
                // A different book (or not a book at all) started. Jellyfin reuses one audio element, so the last
                // book's voice boost would carry over (its speed doesn't: a new file starts at the element's default):
                // back to plain until this turns out to be a book.
                state.playing = false;
                state.resolving = true;
                resetElement(a);
                resolveItem(id).then(function (bookId) {
                    if (!bookId) {
                        state.detail = null;
                        clearSleep(); // a book's timer, not this one's
                        if (bookId === null) {
                            retryResolve(id);
                        }
                        return;
                    }
                    return loadDetail(bookId, true).then(function (d) {
                        if (state.itemId === id) {
                            state.detail = d;
                            state.pos = 0; // not the last book's, in a file of the same index
                            locateFile(id);
                            state.playing = true;
                            applySavedRate();
                            applySavedBoost();
                        }
                    });
                }).catch(function (err) {
                    state.detail = null;
                    if (!notFound(err)) {
                        retryResolve(id);
                    }
                }).then(function () {
                    state.resolving = false;
                    tick(); // show the real position straight away
                });
                return;
            }
            locateFile(id);
            applySavedRate();
            applySavedBoost();
        }

        if (!state.detail) {
            return;
        }

        state.playing = true;
        // Until the player has switched to the file playBook planned, the old one is still loaded: reading it back would
        // undo the planned position, and acting on it (credits, the end, the sleep timer) would act on the wrong place.
        var sw = state.switching;
        if (sw) {
            if (id !== sw.target && notYet(sw.at + 20000)) {
                render();
                return;
            }
            state.switching = null;
        }
        locateFile(id);
        var wasPaused = state.paused;
        state.paused = a.paused;
        if (!wasPaused && a.paused) {
            state.pausedAt = Date.now();
            state.pausedSrc = a.src;
            pauseSleep();
        } else if (wasPaused && !a.paused) {
            resumeSleep();
            bedtimeDue = true;
        }

        if (!state.offsetKnown) {
            render(); // keep showing the last known / planned position until the stream's timeline is known
            return;
        }
        state.pos = livePos(a);
        validateOffset(a);
        if (bedtimeDue) {
            bedtimeDue = false;
            bedtimeSleep(); // once the position is the book's ("end of chapter" is this chapter's end)
        }

        rewindAfterPause(a, wasPaused);
        checkSleep();
        checkCreditsAndUpNext();
        render();
    }

    // ------------------------------------------------------------------ when to look at the player

    // The player is looked at when something happens to the element (a file loaded or emptied, play, pause, a seek, a
    // speed change, the end) or to Jellyfin's playback (a start, a stop), and at the next moment that matters: each check
    // that waits names its moment (notYet), and nextMoment adds the timer's and the book's (the next chapter, the sleep
    // timer's end, the book's end, the up-next countdown). While credits are skipped the book ends where its end credits
    // start (that moment); otherwise its end is Jellyfin's stop at the end of its last file. While the player
    // is open its time is shown each second of the stream (timeupdate). A slow check stays as a safety net, for an
    // element swapped without events.
    var SAFETY_MS = 10000;
    var SEEK_SETTLE_MS = 2500; // right after a seek the element can still report the old position
    var MEDIA_EVENTS = ['loadstart', 'loadedmetadata', 'emptied', 'play', 'playing', 'pause', 'ended', 'seeked', 'ratechange', 'timeupdate'];
    var lastTickAt = 0, tickQueued = false, wakeTimer = null, wakeAt = 0, shownSecond = -1, wakeTimes = [], bedtimeDue = false;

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
            // Only for a new second on the open player, or when a moment that matters is due and its timer hasn't
            // fired (browsers hold timers back in pages in the background, not the element's events).
            var second = Math.floor(a.currentTime || 0);
            if (!((playerScreen() && second !== shownSecond) || (wakeAt && Date.now() >= wakeAt))) {
                return;
            }
            shownSecond = second;
        }
        tickSoon();
    });

    // Jellyfin's own word on playback. A stop with nothing to play next (its Stop, the end of the queue, an error) is a
    // stop at once, not after GAP_MS. Between two files, and when a new item replaces the playing one, it names the next
    // item (playbackmanager.js, onPlaybackStopped and onPlaybackChanging): that is a switch, waited for (see look).
    function hookPlaybackEvents(pm) {
        if (!window.Events) {
            return;
        }
        window.Events.on(pm, 'playbackstart', tickSoon);
        window.Events.on(pm, 'playbackstop', function (e, info) {
            var next = info && info.nextItem;
            if (next && next.Id) {
                state.switching = state.switching || { at: Date.now(), target: normId(next.Id) };
            } else if (!audioEl()) {
                state.stopAsked = Date.now();
            }
            tickSoon();
        });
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
    // (its fade, its end, its last minute, its label's seconds on the open player), and while playing the next chapter,
    // the book's end and the up-next countdown (positions, at the element's speed).
    function nextMoment() {
        var now = Date.now(), at = wakeTimes;
        wakeTimes = [];
        if (sleep && sleep.mode === 'time' && sleep.pausedAt) {
            at.push(sleep.pausedAt + SLEEP_BREAK_MS);
        } else if (sleep && sleep.mode === 'time') {
            var left = sleep.endAt - now;
            // The fade steps once a second: each volume change is a progress report from Jellyfin's player.
            at.push(left > 10000 ? sleep.endAt - 10000 : now + 1000, sleep.endAt, sleep.endAt - 60000);
            if (playerScreen()) {
                at.push(now + (left > 0 ? left % 1000 || 1000 : 1000));
            }
        }
        var d = state.detail;
        if (d && state.playing && !state.paused && state.offsetKnown) {
            var pos = bookPos(), r = rate(), marks = [];
            var list = chapters();
            for (var i = 0; i < list.length; i++) {
                if (list[i].BookStartTicks > pos) {
                    marks.push(list[i].BookStartTicks); // the next chapter (they are in book order)
                    break;
                }
            }
            if (sleep && sleep.mode === 'chapter' && sleep.end) {
                marks.push(sleep.end - TICKS / 2);
            }
            var m = endMoments(d);
            marks.push(m.finish);
            if (autoNext(d)) {
                marks.push(m.upNext, m.reset);
                if (upNextShown()) {
                    at.push(now + 1000);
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

    // ------------------------------------------------------------------ smart rewind, credits, up next

    // How far to step back after a pause: more the longer you were away (same steps as the server's resume).
    function rewindSeconds(awayMs) {
        if (!cfg.SmartRewind) {
            return awayMs > 5 * 60 * 1000 ? (cfg.ResumeRewindSeconds || 0) : 0;
        }
        var s = awayMs / 1000;
        return s < 10 ? 0 : s < 60 ? 2 : s < 600 ? 5 : s < 3600 ? 10 : s < 86400 ? 20 : 30;
    }

    // Catches every way of unpausing (player, now-playing bar, lock screen, headset button).
    function rewindAfterPause(a, wasPaused) {
        if (!wasPaused || a.paused || !state.pausedAt) {
            return;
        }
        var away = Date.now() - state.pausedAt, sameStream = state.pausedSrc === a.src;
        state.pausedAt = 0;
        if (!sameStream || Date.now() - state.lastSeekAt < SEEK_SETTLE_MS) {
            return;
        }
        var secs = rewindSeconds(away);
        if (secs > 0) {
            seekInFile(Math.max(0, state.pos - secs * TICKS));
        }
    }

    // Where the book ends: where its end credits start while they are skipped (skippedCreditsStart). Otherwise its
    // measured length, or, on its last file played directly, where the element ends that file: a VBR file's real length
    // can fall short of the one Jellyfin measured (see the 'ended' handler), and Up next counts down to the real end. A
    // transcoded stream doesn't know its file's length.
    function bookEnd(d) {
        var credits = skippedCreditsStart(d);
        if (credits >= 0) {
            return credits;
        }
        var a = audioEl(), last = d.Files.length - 1, len = a ? a.duration : NaN;
        if (state.fileIndex === last && len > 0 && isFinite(len) && a.src === state.src && isDirect(a.src)) {
            return fileStart(last) + Math.floor(len * TICKS);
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

    // Credits skipped, and "Up next" in the book's last seconds. While credits are skipped the book ends where its end
    // credits start: it is marked finished there, then the next book starts or playback stops. Otherwise it ends with
    // its last file, end credits included (the stop there, onStopped).
    function checkCreditsAndUpNext() {
        var d = state.detail;
        if (!d || state.paused || notYet(state.lastSeekAt + SEEK_SETTLE_MS)) {
            return; // right after a seek the position can still be the old one
        }
        var c = currentChapter(), pos = bookPos();
        var allowed = state.creditsAllowed;
        if (allowed && (allowed.book !== d.Book.Id || (c && !c.IsCredits && !notYet(allowed.at + 3000)))) {
            state.creditsAllowed = allowed = null;
        }
        var credits = skippedCreditsStart(d) >= 0, m = endMoments(d);
        if (pos < m.reset) {
            state.endHandledFor = state.endHandledFor === d.Book.Id ? null : state.endHandledFor; // seeked back
            if (state.upNextCancelled === d.Book.Id) {
                state.upNextCancelled = null;
            }
        }

        var next = autoNext(d);
        if (next && state.endHandledFor !== d.Book.Id && pos < m.end && pos >= m.upNext) {
            showUpNext(next, Math.max(1, Math.ceil((m.end - pos) / rate() / TICKS)));
        } else {
            hideUpNext();
        }

        var to = skipCreditsTo(chapters());
        if (c && c.Index < to && !(allowed && allowed.index === c.Index)) {
            goChapter(to, true); // opening credits: on to the first real chapter
        } else if (credits && pos >= m.finish) {
            bookEnded(); // the end credits: the book is over
        }
    }

    // The book's end and the places before it that the loop wakes at (nextMoment) and acts on (checkCreditsAndUpNext):
    // where the book ends while end credits are skipped (just short of their start), where Up next starts counting
    // down, and before which a seek back resets Up next.
    function endMoments(d) {
        var end = bookEnd(d), cd = countdownSeconds();
        return { end: end, finish: end - TICKS / 2, upNext: end - cd * rate() * TICKS, reset: end - (cd + 15) * TICKS };
    }

    // Seconds of "Up next" before the next book starts.
    function countdownSeconds() {
        return Math.max(0, cfg.AutoPlayCountdownSeconds || 0);
    }

    function autoNext(d) {
        return cfg.AutoPlayNextInSeries && d.NextBook && state.upNextCancelled !== d.Book.Id ? d.NextBook : null;
    }

    // The book is over (played to the end, at the start of skipped end credits, or "Start now" in Up next): mark it
    // finished, then start the next book of the series if there is one. If it still plays (at the end credits), with no
    // next book, playback stops there. (The server doesn't let Jellyfin's stop report that follows reopen it, see
    // BookService.JustFinished.)
    function bookEnded() {
        var d = state.detail;
        if (!d || state.endHandledFor === d.Book.Id) {
            return;
        }
        state.endHandledFor = d.Book.Id;
        var next = autoNext(d);
        hideUpNext();
        if (!next && audioEl()) {
            askStop();
            toast('Finished: ' + d.Book.Title);
        }
        api.post('Books/' + d.Book.Id + '/Finished', { played: true }).catch(function () {}).then(function () {
            if (next) {
                return playBook(next.Id, {}).then(function () { toast('Now playing: ' + next.Title); });
            }
        }).then(refreshShelfSoon);
    }

    // A transcoded stream started at StartTimeTicks=S reports currentTime either from 0 (relative) or from S
    // (absolute timestamps), depending on server and container. Jellyfin's own client assumes relative, which is
    // wrong for some setups and made the position read double. Decide per stream from its first readings.
    function trackStream(a) {
        if (a.src === state.src) {
            if (!state.offsetKnown && (a.currentTime > 0.3 || (a.readyState >= 1 && !notYet(state.srcSeenAt + 5000)))) {
                var local = a.currentTime * TICKS;
                state.offsetTicks = Math.abs(local - state.urlStart) < Math.abs(local) ? 0 : state.urlStart;
                state.offsetKnown = true;
                state.lastServerSync = Date.now() - 7000; // double-check with the server ~3 s later
            }
            return;
        }
        state.src = a.src;
        state.urlStart = srcOffsetTicks(a.src);
        state.offsetTicks = 0;
        state.offsetKnown = state.urlStart === 0;
        state.srcSeenAt = Date.now();
        state.lastServerSync = Date.now();
        if (!state.offsetKnown) {
            trackStream(a);
        }
    }

    function livePos(a) {
        var pos = Math.floor(a.currentTime * TICKS) + state.offsetTicks;
        if (isBlob(a.src)) {
            var t = playerTicks(); // hls.js: Jellyfin's player knows the stream's timeline
            if (t != null) {
                pos = t;
            }
        }
        return inFile(pos);
    }

    // A position within the playing file.
    function inFile(pos) {
        var f = state.detail && state.detail.Files[state.fileIndex];
        return f && f.RuntimeTicks > 0 ? Math.max(0, Math.min(pos, f.RuntimeTicks)) : Math.max(0, pos);
    }

    // For transcoded streams only: confirm the choice against the position Jellyfin's player reports to the server.
    // Only ever picks between the two plausible timelines, and never right after a seek (the server lags behind).
    function validateOffset(a) {
        if (!state.urlStart || notYet(state.lastServerSync + 10000) || notYet(state.lastSeekAt + 15000)) {
            return;
        }
        state.lastServerSync = Date.now();
        var src = state.src;
        api.get('NowPlaying').then(function (np) {
            if (!np || !np.IsPlaying || normId(np.ItemId) !== state.itemId || src !== state.src || Date.now() - state.lastSeekAt < 15000) {
                return;
            }
            var local = Math.floor(a.currentTime * TICKS);
            var best = Math.abs(local - np.PositionTicks) <= Math.abs(local + state.urlStart - np.PositionTicks) ? 0 : state.urlStart;
            var gain = Math.abs(local + state.offsetTicks - np.PositionTicks) - Math.abs(local + best - np.PositionTicks);
            if (best !== state.offsetTicks && gain > 20 * TICKS) {
                state.offsetTicks = best;
            }
        }, function () { /* ignore */ });
    }

    // The element played a file to its end. Heard before jellyfin-web's own handler (capture), which empties the element
    // and goes on to stop or to the next item before look can read the position there: so it is read here, and the file
    // counts as heard to its end (the chapter ticks, the player's time). The book's last file ends the book (onStopped),
    // even short of the length Jellyfin measured: a VBR file's real length can fall a minute or more short of it. As on
    // the server (PlaybackMonitor.LastFileEndTicks), only within 2 minutes of it: an end further off is the stream cut
    // short (a transcode stopped, the server restarting), not the end of the file.
    var FILE_END_SLACK_TICKS = 2 * 60 * TICKS;
    onPlayer('ended', function (a) {
        var d = state.detail, i = fileIndexOf(playingItemId(a)), f = d && d.Files[i];
        state.endedBook = null;
        if (!f) {
            return;
        }
        if (i === state.fileIndex && a.src === state.src && state.offsetKnown && f.RuntimeTicks > 0) {
            if (livePos(a) < f.RuntimeTicks - FILE_END_SLACK_TICKS) {
                return; // cut short
            }
            state.pos = f.RuntimeTicks;
        }
        if (i === d.Files.length - 1) {
            state.endedBook = d.Book.Id;
        }
    });
    onPlayer('playing', function () {
        state.endedBook = null; // playing again
    });

    onPlayer('seeking', function (a) {
        state.lastSeekAt = Date.now();
        // Where it lands in the book, known in direct play (the element's time is already the new one); see checkSleep.
        var i = isDirect(a.src) && state.offsetTicks === 0 ? fileIndexOf(playingItemId(a)) : -1;
        state.seekTarget = i >= 0 ? fileStart(i) + Math.floor(a.currentTime * TICKS) : null;
    });

    // The position now, for an action that needs it. Only the position: a pause or a resume is look's to see (the sleep
    // timer, bedtime and smart rewind act on the change).
    function syncNow() {
        if (remoteOn()) {
            remoteSync();
            return;
        }
        var a = audioEl();
        if (a && state.detail && playingItemId(a) === state.itemId && state.offsetKnown) {
            locateFile(state.itemId);
            state.pos = livePos(a);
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

    // The file playing now. Another file than the one the position was read in starts from its beginning as far as is
    // known, until its position is read: what is drawn before that (the new file's speed redraws the player) would
    // otherwise put the listener as far into it as they were into the last one, and tick the chapter just begun.
    // A planned start (playBook) sets the file and the position together, so its file is no change here.
    function locateFile(id) {
        var i = fileIndexOf(id);
        if (i >= 0 && i !== state.fileIndex) {
            state.fileIndex = i;
            state.pos = 0;
        }
    }

    // Within this of a file's end it counts as finished (the server's ResumeCalculator.EndToleranceTicks).
    var END_TOLERANCE_TICKS = 3 * TICKS;

    function onStopped() {
        hideUpNext();
        var d = state.detail;
        if (d && (state.endedBook === d.Book.Id || bookPos() >= d.Book.DurationTicks - END_TOLERANCE_TICKS)) {
            bookEnded(); // played to the very end
        }
        state.endedBook = null;
        state.itemId = null;
        state.src = null;
        clearSleep();
        resetElement(playerElement());
        render();
        updateBar();
        if (state.detail) {
            delete detailCache[state.detail.Book.Id];
        }
        refreshShelfSoon();
    }

    // ------------------------------------------------------------------ reaching the player reliably

    // Commands sent through the server reach this device over its live connection, and Jellyfin drops them without
    // a word when that connection is closed (phones after sleep, Wi-Fi/mobile switches, the app coming back from the
    // background). So: in the Android app, drive Jellyfin's own player directly (it exposes it to the page); in a
    // browser, reopen the connection first, and if the server says the device isn't connected, reconnect and retry.
    var LOCAL_COMMANDS = { Seek: 'seek', Stop: 'stop', Pause: 'pause', Unpause: 'unpause', PlayPause: 'playPause', NextTrack: 'nextTrack', PreviousTrack: 'previousTrack' };

    function localPlayer() {
        var pm = playbackManager();
        return pm && typeof pm.play === 'function' ? pm : null;
    }

    function connectionOpen() {
        var c = client();
        return !c || typeof c.isWebSocketOpen !== 'function' || c.isWebSocketOpen();
    }

    function ensureConnection() {
        if (connectionOpen()) {
            return Promise.resolve(true);
        }
        diag('connection closed, reopening');
        var c = client();
        try {
            (c.ensureWebSocket || c.openWebSocket).call(c);
        } catch (e) {
            diag('reopen failed', String(e));
        }
        return new Promise(function (resolve) {
            var started = Date.now();
            (function check() {
                if (connectionOpen()) {
                    diag('connection open', { ms: Date.now() - started });
                    resolve(true);
                } else if (Date.now() - started > 4000) {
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
        if (command === 'Stop') {
            state.stopAsked = Date.now(); // a stop, not the gap between two files (look)
        }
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
    var RESPONSE_EVENTS = { Seek: ['seeked'], Stop: ['emptied', 'pause'], Pause: ['pause'], Unpause: ['playing'], PlayPause: ['pause', 'playing'] };
    var awaiting = null; // {command, at}

    function expectResponse(command) {
        awaiting = RESPONSE_EVENTS[command] ? { command: command, at: Date.now() } : null;
    }

    function responded(eventName) {
        if (!awaiting || RESPONSE_EVENTS[awaiting.command].indexOf(eventName) < 0) {
            return;
        }
        var ms = Date.now() - awaiting.at, command = awaiting.command;
        awaiting = null;
        diag('responded', { c: command, ms: ms });
        if (ms > SLOW_MS) {
            sendDiagnostics('slow ' + command.toLowerCase() + ': ' + Math.round(ms / 100) / 10 + ' s');
        }
    }

    // ------------------------------------------------------------------ commands

    function playingOneOf(ids) {
        var a = audioEl(), id = a && playingItemId(a);
        return !!id && (ids || []).some(function (x) { return normId(x) === id; });
    }

    // Jellyfin's own bugs around playback (a leftover player after a video, a sleeping audio output, Now Playing's
    // stop on phones) are worked around by the Web Client Fixes plugin, when installed; it also wraps pm.play.
    function startLocally(pm, plan) {
        try {
            var r = pm.play({ ids: plan.ItemIds, serverId: client().serverId(), startIndex: plan.StartIndex || 0, startPositionTicks: plan.StartPositionTicks || 0 });
            if (r && r.catch) {
                r.catch(function (e) { diag('local play failed', String(e && e.message || e)); });
            }
        } catch (e) {
            diag('local play failed', String(e && e.message || e));
        }
    }

    // A few seconds after Play, check that the book really started; retry once, then report.
    var playToken = 0;

    // Watches the first seconds after Play. Only a book that never reached the player is sent again; one that
    // arrived but doesn't move gets its audio output woken up; one that was stopped or paused is left alone.
    function watchStart(plan, retry) {
        var token = ++playToken;
        if (!plan.ItemIds || !plan.ItemIds.length) {
            return;
        }
        var startedAt = Date.now(), pressedAt = plan.pressedAt || startedAt, seen = false, t0 = 0, woke = 0;
        (function poll() {
            if (token !== playToken) {
                return; // stopped, or something else was started since
            }
            if (!playingHere()) {
                // Jellyfin sent the book to the device this page controls (Cast to device): it never reaches this
                // page's element, so sending it again would only restart it there.
                diag('playing on another device; not watched');
                return;
            }
            var a = audioEl(), loaded = playingOneOf(plan.ItemIds), waited = Date.now() - startedAt;
            if (loaded && !seen) {
                seen = true;
                t0 = a.currentTime || 0;
            }
            if (seen && !loaded) {
                diag('stopped before it got going; no retry');
                return;
            }
            if (loaded && Math.abs((a.currentTime || 0) - t0) > 0.25) {
                diag('started', { ms: Date.now() - pressedAt });
                if (Date.now() - pressedAt > SLOW_MS + 1000) {
                    sendDiagnostics('slow start: ' + Math.round((Date.now() - pressedAt) / 100) / 10 + ' s');
                }
                return;
            }
            if (loaded && a.paused && waited > 1500) {
                diag('paused before starting', { webAudio: contextStates() });
                wakeAudio('paused before starting');
                return; // the listener (or the system) paused it: their call
            }
            if (waited < 8000) {
                setTimeout(poll, 500);
                return;
            }
            if (!seen) {
                diag('not started after 8 s', { retry: retry.tried });
                if (!retry.tried) {
                    retry.tried = true;
                    retry.run().then(function () { watchStart(plan, retry); });
                    return;
                }
                toast('Playback didn\'t start on this device. Please try again.');
                sendDiagnostics('book did not start');
                return;
            }
            // Loaded and "playing" but the clock isn't moving: the audio output is asleep.
            if (woke < 2) {
                woke++;
                diag('loaded but not moving', { webAudio: contextStates(), t: a.currentTime });
                wakeAudio('not moving');
                startedAt = Date.now() - 4000; // look again in 4 s
                setTimeout(poll, 500);
                return;
            }
            toast('The audio on this device is stuck. Tap play, or reopen the app if it stays silent.');
            sendDiagnostics('book loaded but not moving');
        })();
    }

    function playBook(bookId, opts) {
        opts = opts || {};
        if (remoteDogEar()) {
            // DogEar on the device controlled from here starts it, as it would from its own player, and reports it.
            var to = remote, name = to.name || 'the other device', asked = to.asked = normId(bookId);
            sendRemote(to.id, 'play', { tab: to.tab, book: bookId, opts: opts }).then(function (s) {
                if (s !== 'sent') {
                    toast('Could not start playback on ' + name);
                    return;
                }
                setTimeout(function () {
                    if (remote === to && to.asked === asked && !(to.last && normId(to.last.book) === asked)) {
                        toast('The book didn\'t start on ' + name);
                    }
                }, 15000);
            });
            return loadDetail(bookId).then(function () {}, function () { toast('Could not start playback'); });
        }
        var switching = state.switching = { at: Date.now(), target: null }; // see look
        var q = {};
        if (opts.chapterIndex != null) {
            q.chapterIndex = opts.chapterIndex;
        }
        if (opts.bookPositionTicks != null) {
            q.bookPositionTicks = Math.max(0, Math.floor(opts.bookPositionTicks));
        }
        if (opts.fromStart) {
            q.fromStart = true;
        }
        var pm = localPlayer();
        if (pm) {
            q.deliver = false; // we start it here; the server only works out where
        }
        wakeAudio('play pressed'); // while the tap still counts
        var pressedAt = Date.now();
        diag('play', { book: bookId, local: !!pm, q: q, online: navigator.onLine, connection: connectionOpen() });
        var send = function () { return api.post('Books/' + bookId + '/Play', q, undefined, true); };
        // The book's details don't depend on the Play request (it changes nothing they show): asked for alongside it.
        delete detailCache[bookId];
        var detail = loadDetail(bookId, true);
        detail.catch(function () {});
        return (pm ? send() : viaServer(send)).then(function (plan) {
            if (plan && !plan.Error && plan.ItemIds) {
                switching.target = normId(plan.ItemIds[plan.StartIndex || 0]);
            } else {
                switching.at = 0; // nothing to wait for
            }
            if (plan && plan.Error) {
                toast(plan.Error === 'not-connected' ? 'This device lost its connection to the server. Please try again.' : 'Could not start playback: ' + plan.Error);
                diag('play error', plan.Error);
                sendDiagnostics('play error: ' + plan.Error);
                return;
            }
            plan.pressedAt = pressedAt;
            diag('plan', { ms: Date.now() - pressedAt });
            if (pm) {
                startLocally(pm, plan);
            }
            // A retry (the first attempt never started) asks again with the same options, "from the beginning" too:
            // the server clears the place only once the book really starts.
            watchStart(plan, {
                tried: false,
                run: function () {
                    if (pm) {
                        startLocally(pm, plan);
                        return Promise.resolve();
                    }
                    return viaServer(send).catch(function () {});
                }
            });
            return detail.then(function (d) {
                state.detail = d;
                state.fileIndex = plan.StartIndex || 0;
                state.pos = plan.StartPositionTicks || 0;
                state.lastSeekAt = Date.now();
                state.seekTarget = bookPos();
                var picked = opts.chapterIndex != null && d.Chapters[opts.chapterIndex];
                state.creditsAllowed = picked && picked.IsCredits ? { book: d.Book.Id, index: picked.Index, at: Date.now() } : null;
                if (opts.chapterIndex != null) {
                    retargetSleep(); // a chapter picked
                }
                render();
            });
        }, function () {
            switching.at = 0;
            toast('Could not start playback');
        });
    }

    function chapterEnd(c) {
        return c.BookStartTicks + c.DurationTicks;
    }

    // Seek to a place in a chapter (kept within it).
    function seekInChapter(c, intoTicks) {
        return seekBook(c.BookStartTicks + Math.max(0, Math.min(c.DurationTicks, intoTicks)));
    }

    // Seek anywhere in the book; crosses files when needed.
    function seekBook(targetBookTicks) {
        if (!state.detail) {
            return;
        }
        var total = state.detail.Book.DurationTicks;
        targetBookTicks = Math.max(0, Math.min(targetBookTicks, total - TICKS));
        if (remoteDogEar()) {
            remoteDo('seek', { n: targetBookTicks }, { pos: targetBookTicks });
            return;
        }
        var start = fileStart(state.fileIndex);
        var f = state.detail.Files[state.fileIndex];
        if (f && targetBookTicks >= start && targetBookTicks < start + f.RuntimeTicks) {
            seekInFile(targetBookTicks - start);
        } else {
            playBook(state.detail.Book.Id, { bookPositionTicks: targetBookTicks });
        }
    }

    function seekInFile(ticks) {
        state.lastSeekAt = Date.now();
        state.seekTarget = fileStart(state.fileIndex) + ticks;
        var a = audioEl();
        if (a && isDirect(a.src) && state.offsetTicks === 0) {
            a.currentTime = ticks / TICKS;   // instant for direct play
        } else {
            control('Seek', ticks);
        }
        state.pos = ticks;
        render();
    }

    // The chapter and skip commands read the position themselves (syncNow), wherever they are called from.
    function skip(seconds) {
        syncNow();
        if (remoteDogEar()) {
            remoteDo('skip', { n: seconds }, { pos: Math.max(0, bookPos() + seconds * TICKS) }); // from where it really is there
            return;
        }
        seekBook(bookPos() + seconds * TICKS);
    }

    function togglePlay() {
        if (remoteOn()) {
            remoteDo('playpause', {}, { paused: !state.paused });
            return;
        }
        if (remoteDogEar()) {
            if (!remote.last.book && state.detail) {
                playBook(state.detail.Book.Id); // nothing plays there: the book shown here starts there
            }
            return; // or another book does, still loading here
        }
        var a = audioEl();
        if (!a) {
            if (state.detail) {
                playBook(state.detail.Book.Id);
            }
            return;
        }
        if (a.paused) {
            wakeAudio('play pressed');
            var p = a.play();
            if (p && p.catch) {
                p.catch(function () { control('Unpause'); });
            }
        } else {
            playToken++; // paused on purpose: no start-up retry
            a.pause();
        }
    }

    // auto: a skip made by the player itself (credits); otherwise the listener chose this chapter.
    function goChapter(index, auto) {
        syncNow(); // the file playing now
        var list = chapters();
        if (!state.detail || index < 0 || index >= list.length) {
            return;
        }
        var c = list[index];
        if (!auto && c.IsCredits) {
            state.creditsAllowed = { book: state.detail.Book.Id, index: index, at: Date.now() };
        }
        if (remoteDogEar()) {
            remoteDo('chapter', { n: index }, { pos: c.BookStartTicks }); // credits picked there are allowed there too
            return;
        }
        if (c.FileIndex === state.fileIndex && audioEl()) {
            seekInFile(c.StartTicks);
            retargetSleep();
        } else {
            playBook(state.detail.Book.Id, { chapterIndex: index });
        }
    }

    function prevChapter() {
        syncNow();
        var c = currentChapter();
        if (!c) {
            return;
        }
        var into = bookPos() - c.BookStartTicks;
        // 0 turns the restart off: Previous always goes to the chapter before (the first chapter restarts).
        var threshold = (cfg && cfg.PreviousChapterThresholdSeconds != null ? cfg.PreviousChapterThresholdSeconds : 5) * TICKS;
        goChapter(threshold > 0 && into > threshold ? c.Index : Math.max(0, c.Index - 1));
    }

    function nextChapter() {
        syncNow();
        var c = currentChapter(), next = c && chapters()[c.Index + 1], credits = state.detail ? skippedCreditsStart(state.detail) : -1;
        if (next && credits >= 0 && next.BookStartTicks >= credits) {
            // The end credits, skipped: the book ends there (on the device playing it, at the seek).
            if (remoteDogEar()) {
                seekBook(credits);
            } else {
                bookEnded();
            }
        } else if (next) {
            goChapter(next.Index);
        }
    }

    function stop() {
        if (remoteDogEar()) {
            remoteDo('stop');
            return;
        }
        clearSleep();
        playToken++; // the listener stopped it: no start-up retry
        askStop();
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

    // ------------------------------------------------------------------ voice boost

    // A compressor plus make-up gain that lifts quiet narration and tames loud passages. An audio element can be
    // routed into Web Audio only once, and Jellyfin's player already does that for audio normalization, so our
    // nodes are slipped in between the element and whatever Jellyfin connects it to. If Jellyfin didn't route the
    // element, we route it ourselves, but only from a tap (a context created without one would start silent).
    var graphs = window.WeakMap ? new WeakMap() : null;
    var IOS = /iP(hone|ad|od)/.test(navigator.userAgent) || (/Macintosh/.test(navigator.userAgent) && navigator.maxTouchPoints > 1);

    function audioContextClass() {
        return window.AudioContext || window.webkitAudioContext || null;
    }

    function boostSupported() {
        return !!(cfg && cfg.EnableVoiceBoost && graphs && audioContextClass() && !IOS); // Web Audio breaks speed on iOS
    }

    function hookWebAudio() {
        var AC = audioContextClass();
        if (!AC || !graphs || !AC.prototype || AC.prototype.__abpHooked || !AC.prototype.createMediaElementSource) {
            return;
        }
        var orig = AC.prototype.createMediaElementSource;
        AC.prototype.__abpHooked = true;
        AC.prototype.createMediaElementSource = function (elem) {
            var src = orig.call(this, elem);
            if (cfg && cfg.EnableVoiceBoost && !IOS) {
                try {
                    addBoostNodes(this, src, elem);
                    setTimeout(applySavedBoost, 0); // Jellyfin builds its graph a moment after the book loads
                } catch (e) { /* leave Jellyfin's graph as it is */ }
            } else {
                graphs.set(elem, { ctx: this, plain: true, on: false });
            }
            return src;
        };
    }

    function addBoostNodes(ctx, src, elem) {
        var input = ctx.createGain(), output = ctx.createGain(), comp = ctx.createDynamicsCompressor(), makeup = ctx.createGain();
        comp.threshold.value = -32;
        comp.knee.value = 12;
        comp.ratio.value = 4;
        comp.attack.value = 0.005;
        comp.release.value = 0.3;
        makeup.gain.value = 2; // about +6 dB
        var connect = src.connect, disconnect = src.disconnect;
        connect.call(src, input);
        input.connect(output);
        // Whatever Jellyfin connects the element to now hangs off our output.
        src.connect = function () { return output.connect.apply(output, arguments); };
        src.disconnect = function () { return output.disconnect.apply(output, arguments); };
        src.__abpRaw = { connect: connect, disconnect: disconnect };
        graphs.set(elem, { ctx: ctx, input: input, output: output, comp: comp, makeup: makeup, on: false });
    }

    // The Web Client Fixes plugin keeps Jellyfin's audio output awake (Android suspends it, Jellyfin never resumes
    // it); when installed, the plugin asks it before starting a book and when a start looks frozen.
    function wakeAudio(reason) {
        var fixes = window.__webClientFixes;
        return !!(fixes && typeof fixes.wakeAudio === 'function' && fixes.wakeAudio(reason));
    }

    // The sound path built on the player's element (see the createMediaElementSource hook), if any.
    function elementGraph() {
        var a = audioEl();
        return a && graphs ? graphs.get(a) : null;
    }

    function contextStates() {
        var fixes = window.__webClientFixes;
        if (fixes && typeof fixes.contextStates === 'function') {
            return fixes.contextStates();
        }
        var g = elementGraph();
        return g ? g.ctx.state : 'none';
    }

    function setBoost(on, fromTap) {
        var a = audioEl();
        if (!a || !boostSupported()) {
            return false;
        }
        var g = graphs.get(a);
        if (g && g.plain) {
            return false; // Jellyfin's graph was built while boost was turned off in the settings
        }
        if (!g && on && fromTap) {
            var AC = audioContextClass(), ctx = new AC();
            var src = ctx.createMediaElementSource(a); // hooked: adds our nodes
            src.connect(ctx.destination);
            g = graphs.get(a);
        }
        if (!g) {
            return false;
        }
        if (g.ctx.state === 'suspended' && g.ctx.resume) {
            g.ctx.resume();
        }
        routeBoost(g, on);
        return true;
    }

    // Wires the voice boost's nodes into the element's graph, or takes them out.
    function routeBoost(g, on) {
        g.input.disconnect();
        g.comp.disconnect();
        g.makeup.disconnect();
        if (on) {
            g.input.connect(g.comp);
            g.comp.connect(g.makeup);
            g.makeup.connect(g.output);
        } else {
            g.input.connect(g.output);
        }
        g.on = on;
    }

    // The element back to Jellyfin's own sound (another item plays on it, or nothing). Its speed needs nothing: only
    // playbackRate is set, and loading the next file puts it back to the element's default.
    function resetElement(a) {
        if (!a) {
            return;
        }
        var g = graphs && graphs.get(a);
        if (g && !g.plain && g.on) {
            routeBoost(g, false);
        }
    }

    function boostOn() {
        if (remoteOn()) {
            return !!remote.last.boost;
        }
        var g = elementGraph();
        return !!(g && g.on);
    }

    // Per book, like speed, and the same on every device (see saveSettings). Never creates a context on its own (see
    // above).
    function applySavedBoost() {
        var a = audioEl();
        // Only on the book's own file, as applySavedRate: Jellyfin may build its graph for an item that is no book.
        if (a && fileIndexOf(playingItemId(a)) >= 0 && boostSupported()) {
            setBoost(savedBoost(state.detail), false);
        }
    }

    function savedBoost(d) {
        return !!(d.Settings && d.Settings.Boost);
    }

    // Voice boost on or off on this device, kept for the book when it took.
    function applyBoost(on, fromTap) {
        if (!setBoost(on, fromTap)) {
            return false;
        }
        saveSettings(state.detail, { Boost: on });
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
        toast(!ok ? 'Voice boost isn\'t available in this browser' : on ? 'Voice boost on' : 'Voice boost off');
        render();
    }

    // ------------------------------------------------------------------ speed

    var SPEEDS = [0.75, 0.9, 1, 1.1, 1.2, 1.25, 1.3, 1.5, 1.75, 2, 2.5, 3];

    // Speed and voice boost are kept per user on the server (with the book's detail), so a book plays the same on every
    // device.
    function saveSettings(d, changes) {
        d.Settings = Object.assign({}, d.Settings, changes);
        api.post('Books/' + d.Book.Id + '/Settings', null, changes).catch(function () { diag('settings not saved', changes); });
    }

    // The book's own speed, else the last one picked for any book; 0 for none.
    function savedSpeed(d) {
        var s = d.Settings || {};
        return s.Speed > 0 ? s.Speed : s.DefaultSpeed > 0 ? s.DefaultSpeed : 0;
    }

    function applySavedRate() {
        var a = audioEl(), id = a && playingItemId(a);
        // Only on the book's own file: a new item loads before the player knows whether it is one.
        if (!a || fileIndexOf(id) < 0) {
            return;
        }
        var saved = savedSpeed(state.detail);
        if (saved > 0 && Math.abs(a.playbackRate - saved) > 0.001) {
            setRate(saved, true);
        }
    }

    function setRate(r, silent) {
        if (remoteDogEar()) {
            remoteDo('speed', { n: r }, { rate: r }); // saved for the book there
            return;
        }
        var a = audioEl();
        if (!a) {
            return;
        }
        writeRate(a, r);
        if (state.detail && !silent) {
            saveSettings(state.detail, { Speed: r, DefaultSpeed: r }); // the last speed picked is the default for new books
        }
        render();
    }

    // The element's speed, unseen by the ratechange listener. Only playbackRate: a new file starts at the element's
    // defaultPlaybackRate (1), so a book's speed doesn't carry into what plays next; loadedmetadata sets it on each of
    // the book's files.
    function writeRate(a, r) {
        settingRate = true;
        try {
            a.playbackRate = r;
            a.preservesPitch = true;
        } catch (e) { /* older engines */ }
        settingRate = false;
    }

    // New files reset the element's rate; reapply, before they play. Changes made by Jellyfin's own menu are adopted.
    onPlayer('loadedmetadata', applySavedRate);
    // ratechange arrives after the change (a queued event), when settingRate is false again: only a rate on one of the
    // loaded book's files is the book's, not the default a new item starts at while that book is still loaded.
    onPlayer('ratechange', function (a) {
        if (!settingRate && state.detail && !state.resolving && a.playbackRate > 0 && a.readyState > 0
            && fileIndexOf(playingItemId(a)) >= 0
            && Math.abs(((state.detail.Settings || {}).Speed || 0) - a.playbackRate) > 0.001) {
            saveSettings(state.detail, { Speed: a.playbackRate });
        }
    });

    // ------------------------------------------------------------------ sleep timer

    // Puts back the volume the timer's fade-out turned down: Jellyfin saves the element's volume as the listener's own,
    // so a fade cut short (stop, pause, +5, a new timer, off) would otherwise stay; the fade picks up again from there.
    // The element itself, as audioEl() has none once playback stopped.
    function restoreSleepVolume() {
        if (!sleep) {
            return;
        }
        var a = playerElement();
        if (sleep.vol != null && a) {
            a.volume = sleep.vol;
        }
        sleep.vol = null;
    }

    function clearSleep() {
        restoreSleepVolume();
        sleep = null;
    }

    // The timer pauses with the book (a break doesn't use up the listening time left), and is over once the book has
    // been paused this long: a timer found the next day would pause it at noon.
    var SLEEP_BREAK_MS = 15 * 60000;

    // The user's last timer (minutes, or 'chapter') and bedtime hour, kept on the server with the book settings: the
    // same on every device, offered first in the timer's menu.
    var sleepPrefs = { loaded: false, timer: null, bedtime: null };

    // From the first book detail that has them; changed here after that.
    function sleepPrefsFrom(d) {
        var st = d && d.Settings;
        if (st && !sleepPrefs.loaded) {
            sleepPrefs = { loaded: true, timer: st.SleepTimer || null, bedtime: st.BedtimeHour >= 0 ? st.BedtimeHour : null };
        }
        return sleepPrefs;
    }

    function sleepChoiceName(choice) {
        return choice === 'chapter' ? 'End of chapter' : choice + ' minutes';
    }

    function setSleep(option, how) {
        var bedtime = how === 'bedtime';
        if (option === 'chapter') {
            syncNow(); // the chapter playing now (away from the player, the position is only read at moments that matter)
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
            sleep = timerFor(option);
        }
        toast(option === 'off' ? 'Sleep timer off'
            : (bedtime ? 'Bedtime: p' : 'P') + (option === 'chapter' ? 'ausing at the end of this chapter' : 'ausing in ' + option + ' minutes'));
        if (option !== 'off' && !bedtime && state.detail) {
            sleepPrefsFrom(state.detail).timer = option;
            if (!there) {
                saveSettings(state.detail, { SleepTimer: option });
            }
        }
        render();
    }

    // The timer an option sets: "End of chapter" ends with the chapter playing now; minutes set while the book is paused
    // start paused.
    function timerFor(option) {
        var now = Date.now();
        if (option === 'off') {
            return null;
        }
        if (option === 'chapter') {
            var c = currentChapter();
            return { mode: 'chapter', book: state.detail.Book.Id, end: chapterEnd(c), at: now };
        }
        var t = { mode: 'time', endAt: now + option * 60000 };
        return state.paused ? Object.assign(t, { left: option * 60000, pausedAt: now }) : t;
    }

    // A timer as a report carries it to remotes (remoteReport, and what a remote shows until the next report); shownSleep
    // turns it back.
    function sleepReport(s) {
        return !s ? null : s.mode === 'chapter' ? { mode: 'chapter', end: s.end || 0 }
            : { mode: 'time', left: Math.max(0, Math.round(sleepLeft(s))), paused: !!s.pausedAt };
    }

    // A paused timer keeps the time it had left (pausedAt set), with the volume back meanwhile.
    function pauseSleep() {
        if (sleep && sleep.mode === 'time' && !sleep.pausedAt) {
            sleep.left = Math.max(0, sleep.endAt - Date.now());
            sleep.pausedAt = Date.now();
            restoreSleepVolume();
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
            restoreSleepVolume();
            Object.assign(sleep, more);
        }
        toast('Sleep timer: 5 more minutes');
        if (navigator.vibrate) {
            try {
                navigator.vibrate(60);
            } catch (e) { /* not allowed */ }
        }
        render();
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
        if (strength < 12 || (shake.jolts.length && now - shake.jolts[shake.jolts.length - 1] < 150)) {
            return;
        }
        shake.jolts = shake.jolts.filter(function (t) { return now - t < 1500; }).concat(now);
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
        var prefs = sleepPrefsFrom(state.detail);
        if (!sleep && prefs.bedtime != null && prefs.timer && state.detail && inBedtime(prefs.bedtime)) {
            setSleep(prefs.timer, 'bedtime');
        }
    }

    // "End of chapter": the end of the chapter playing now (set, a chapter picked, or a jump past the old end).
    function retargetSleep() {
        var c = sleep && sleep.mode === 'chapter' && currentChapter();
        if (c) {
            sleep.end = chapterEnd(c);
            sleep.at = Date.now();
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
            render();
            return;
        }
        if (state.paused) {
            return;
        }
        var a = audioEl();
        if (!a) {
            return;
        }
        var due = false;
        if (sleep.mode === 'time') {
            var left = sleepLeft(sleep);
            if (left < 10000 && left > 0) {
                // Fade out over the last 10 s.
                if (sleep.vol == null) {
                    sleep.vol = a.volume;
                }
                a.volume = Math.max(0.05, sleep.vol * (left / 10000));
            }
            due = left <= 0;
        } else if (sleep.mode === 'chapter') {
            if (state.lastSeekAt > sleep.at) {
                if (notYet(state.lastSeekAt + SEEK_SETTLE_MS)) {
                    return; // right after a seek the position can still be the old one
                }
                sleep.at = Date.now();
                // Where the jump landed (the player's own jumps, Jellyfin's slider in direct play), else where it is
                // now: a jump to just before the end that has played past it since still pauses there.
                var landed = state.seekTarget != null ? state.seekTarget : bookPos();
                if (landed >= sleep.end - TICKS / 2) {
                    retargetSleep(); // got past the end by a jump (Next, Jellyfin's own slider), not by listening
                }
            }
            due = bookPos() >= sleep.end - TICKS / 2;
        }
        if (due) {
            a.pause();
            clearSleep();
            listenForShake(false);
            toast('Sleep timer: paused');
        }
    }

    // ------------------------------------------------------------------ media keys / Android notification

    // Next/previous jump chapters in books whose chapters live inside a file (e.g. one big m4b).
    function chapterNavActive() {
        return !!(state.playing && state.detail && state.detail.HasEmbeddedChapters);
    }

    // Media keys reach jellyfin-web's media session handlers, which call playbackManager.nextTrack and previousTrack
    // (mediaSessionSubscriber.ts), hooked in hookPlayer. Only without Jellyfin's playbackManager are they caught here.
    function hookMediaSession() {
        var ms = navigator.mediaSession;
        if (!ms || !ms.setActionHandler || ms.__abpHooked || playbackManager()) {
            return;
        }
        ms.__abpHooked = true;
        var original = ms.setActionHandler.bind(ms);
        var saved = {};
        var wrap = function (action) {
            return function (details) {
                if (chapterNavActive()) {
                    return action === 'nexttrack' ? nextChapter() : prevChapter();
                }
                if (saved[action]) {
                    return saved[action](details);
                }
                control(action === 'nexttrack' ? 'NextTrack' : 'PreviousTrack');
            };
        };
        ms.setActionHandler = function (action, handler) {
            if (action === 'nexttrack' || action === 'previoustrack') {
                saved[action] = handler;
                return original(action, handler ? wrap(action) : null);
            }
            return original(action, handler);
        };
        ['nexttrack', 'previoustrack'].forEach(function (a) {
            try {
                original(a, wrap(a));
            } catch (e) { /* unsupported */ }
        });
    }

    function hookAndroid() {
        var nav = window.NavigationHelper;
        // The Android app sends its back button / side swipe to NavigationHelper.goBack(), which exits the app when
        // Jellyfin's router is on a start page. Close our screens first.
        if (nav && typeof nav.goBack === 'function' && !nav.__abpBack) {
            nav.__abpBack = true;
            var originalBack = nav.goBack;
            nav.goBack = function () {
                if (closeTop()) {
                    return;
                }
                return originalBack.apply(nav, arguments);
            };
        }
        hookPlayer();
    }

    // Jellyfin's playbackManager, from the Android app or jellyfin-web's plugin hand-over.
    function playbackManager() {
        var nav = window.NavigationHelper;
        return (nav && nav.playbackManager) || bridgedPm;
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
        // Seeking to a percentage (the now-playing bar's slider) seeks in the chapter while the bar shows the chapter.
        var seekPercent = pm.seekPercent;
        if (typeof seekPercent === 'function') {
            pm.seekPercent = function (percent, player) {
                if (prevPress) {
                    prevPress = false;
                    return prevChapter(); // the bar's Previous (see below)
                }
                var b = barChapters() && (remoteOn() || isHere(player)) && barChapter();
                if (b) {
                    return seekInChapter(b.c, Math.floor(b.c.DurationTicks * percent / 100));
                }
                return seekPercent.apply(pm, arguments);
            };
        }
        // Seeking to a time (the lock screen's seekto in a browser, the Android app's notification) seeks in the
        // chapter while they show the chapter (see "lock screen and notification").
        var seekMs = pm.seekMs;
        if (typeof seekMs === 'function') {
            pm.seekMs = function (ms, player) {
                var s = controlsShown;
                if (s && typeof ms === 'number' && controlsChapters() && isHere(player)) {
                    // The app's notification has the chapter in listening time (see "lock screen and notification").
                    var t = Math.round(ms * (TICKS / 1000) * (nativeInfo ? s.rate : 1));
                    return seekInChapter(s.c, t);
                }
                return seekMs.apply(pm, arguments);
            };
            pm.seekMs.__abpChapters = true;
        }
        ['nextTrack', 'previousTrack'].forEach(function (name) {
            var orig = pm[name];
            if (typeof orig !== 'function') {
                return;
            }
            pm[name] = function () {
                prevPress = false;
                if (chapterNavActive()) {
                    return name === 'nextTrack' ? nextChapter() : prevChapter();
                }
                return orig.apply(pm, arguments);
            };
        });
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
    // there that DogEar hasn't reported (a page reloaded there forgets its remotes). The playing device reports when the
    // book, pause, speed, voice boost or the sleep timer change or the position jumps (a seek), and after each action,
    // until the remote says bye (it answers a report with one if it no longer controls that device). In between, the remote moves the position on at the book's speed, and Jellyfin's own session data for the device
    // (its progress reports to the server, about every 10 seconds) keeps that right, from file to file too. Several
    // pages can share a session (browser tabs): each has an id (tab), and a remote follows one.
    var JUMP_TICKS = 3 * TICKS;    // a position this far off where it was heading has jumped (a seek)
    var SESSION_SETTLE_MS = 3000;  // Jellyfin's session data this soon after a report or an action can be from before it
    var HELLO_WAIT_MS = 8000;      // a book playing there this long that DogEar hasn't reported: hello again
    var REMOTE_GONE_MS = 10000;    // Jellyfin's session data showing nothing playing there this long: it stopped
    var TAB = Math.random().toString(36).slice(2, 10);
    var remote = null;   // here, controlling another device (see watchRemote)
    var watchers = {};   // there, controlled from other devices: their session id -> what they call this one
    var reported = { key: null, at: 0, owed: false }; // the report last sent to them, when, and one held back
    var observed = null; // the position at the last look, to see a jump
    var byeAt = {};      // devices told bye from here, and when (see fromRemote)
    var mySession = null; // this session's id, which a remote signs its messages with

    function hookRemote() {
        var c = client();
        if (c && !c.__abpRemote) {
            c.__abpRemote = onServerMessage(['GeneralCommand'], onRemoteMessage);
        }
    }

    function onRemoteMessage(msg) {
        var cmd = msg && msg.Data, args = cmd && cmd.Arguments, op = args && args.Abp;
        if (!op || cmd.Name !== 'SendKey' || !args.From || normId(cmd.ControllingUserId) !== knownUser) {
            return;
        }
        var data = null;
        try {
            data = JSON.parse(args.Json || '{}');
        } catch (e) { /* not DogEar's */ }
        if (!data || typeof data !== 'object') {
            return;
        }
        if (op === 'state') {
            fromRemote(args.From, data);
        } else {
            remoteOp(args.From, args.To, op, data);
        }
    }

    // A message for DogEar on another session, signed with this session's id, or on the playing device with the id the
    // remote knows it by (from). Resolves to 'sent', 'failed', or 'gone' (the server has no such session).
    function sendRemote(to, op, data, from) {
        var c = client();
        if (!c || !to) {
            return Promise.resolve('failed');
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
        var c = client();
        if (mySession || !c || typeof c.getSessions !== 'function' || typeof c.deviceId !== 'function') {
            return Promise.resolve(mySession);
        }
        return c.getSessions({ DeviceId: c.deviceId() }).then(function (list) {
            mySession = (list && list[0] && list[0].Id) || null;
            return mySession;
        }, function () {
            return null;
        });
    }

    // ---- on the playing device

    // A remote's message: it is listened to from then on (until its bye). Actions are for one page (tab) and one book:
    // one meant for another book (it changed meanwhile) is answered with a report at once.
    function remoteOp(from, me, op, d) {
        if (op === 'bye') {
            delete watchers[from];
            return;
        }
        watchers[from] = me;
        if (d.tab && d.tab !== TAB) {
            return; // for another page open on this session
        }
        var n = Number(d.n), at = Date.now(), b = state.detail;
        var mine = op === 'play' || (op !== 'hello' && state.playing && b && playingHere() && normId(d.book) === normId(b.Book.Id));
        if (op === 'play') {
            playBook(String(d.book || ''), d.opts && typeof d.opts === 'object' ? d.opts : {});
        } else if (mine) {
            syncNow();
            switch (op) {
                case 'seek': if (isFinite(n)) { seekBook(n); } break;
                case 'skip': if (isFinite(n)) { skip(n); } break;
                case 'chapter': if (isFinite(n)) { goChapter(n); } break;
                case 'playpause': togglePlay(); break;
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

    // Whether voice boost can be switched on this device from elsewhere: on the sound path Jellyfin built.
    function boostSwitchable() {
        var g = elementGraph();
        return !!(g && !g.plain && boostSupported());
    }

    // What the playing device tells its remotes: which page it is, the book, the position in it (while a seek settles,
    // where it went, moved on since: what the element will say once it has), pause, speed, voice boost and the sleep
    // timer.
    function remoteReport() {
        var d = state.detail;
        if (!state.playing || !d || !playingHere()) {
            return { tab: TAB, book: null };
        }
        var since = Date.now() - state.lastSeekAt;
        var pos = state.seekTarget != null && since < SEEK_SETTLE_MS
            ? state.seekTarget + (state.paused ? 0 : since * (TICKS / 1000) * rate()) : bookPos();
        return {
            tab: TAB, book: d.Book.Id, pos: Math.max(0, Math.floor(pos)), paused: !!state.paused, rate: rate(),
            boost: boostOn(), boostOk: boostSwitchable(), sleep: sleepReport(sleep)
        };
    }

    // After each look at the player: to every remote, when something changed, or the position isn't where the last look
    // had it heading (a seek; a new file isn't a change), or forced (an action). While a book switches the old file is
    // still loaded: the report waits until it has.
    function reportToWatchers(force) {
        var ids = Object.keys(watchers);
        if (!ids.length) {
            return;
        }
        if (state.switching) {
            reported.owed = reported.owed || !!force;
            return;
        }
        var now = Date.now(), r = remoteReport(), sl = r.sleep, was = observed;
        observed = r.book ? { book: r.book, pos: r.pos, paused: r.paused, rate: r.rate, at: now } : null;
        var key = JSON.stringify([r.book, r.paused, r.rate, r.boost, r.boostOk, sl && sl.mode, sl && sl.paused, sl && sl.end,
            sl && sl.mode === 'time' ? Math.round((sl.paused ? sl.left : now + sl.left) / 2000) : 0]);
        var jumped = !!(was && r.book === was.book && Math.abs(r.pos - movedOn(was, was.at)) > JUMP_TICKS);
        if (!force && !reported.owed && !jumped && key === reported.key) {
            return;
        }
        reported = { key: key, at: now, owed: false };
        ids.forEach(function (id) {
            sendRemote(id, 'state', r, watchers[id]).then(function (s) {
                if (s === 'gone') {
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
        return !!(remote && remote.last && remote.last.book && state.detail && state.detail.Book.Id === remote.last.book);
    }

    // Jellyfin controls another device from here, and DogEar there answers (whether or not a book plays there).
    function remoteDogEar() {
        return !!(remote && remote.last);
    }

    // The player DogEar's state follows: this device's, or the one controlled from here while DogEar there reports.
    function followsPlayer() {
        return playingHere() || remoteOn();
    }

    // Each second: follows Jellyfin's choice of device (hello to DogEar on a new one), shows the book playing there,
    // keeps its position by Jellyfin's session data, and moves the shown position on.
    function watchRemote() {
        var p = remotePlayer(), now = Date.now();
        if (remote && (!p || p.id !== remote.id)) {
            leaveRemote();
        }
        if (!p) {
            return;
        }
        if (!remote) {
            remote = { id: p.id, name: p.name, tab: null, last: null, got: 0, sleepAt: 0, helloDue: now, helloFor: null, asked: null,
                session: null, sessionAt: now, item: null, itemAt: now, checked: null, sawItem: false, loading: null, failedAt: 0, storedAt: 0 };
        }
        remote.name = p.name || remote.name;
        if (now - remote.storedAt >= 2000) {
            remote.storedAt = now;
            store('remote.' + remote.id, now); // other pages here: this one controls it (fromRemote allows 5 s)
        }
        if (remote.helloDue && now >= remote.helloDue) {
            hello(remote);
        }
        followSession(now);
        if (remote.last && remote.last.book && !remoteOn() && !remote.loading && now - remote.failedAt > 5000) {
            showRemoteBook(); // its book didn't load: again
        }
        if (remoteOn()) {
            syncNow();
            var page = topScreen();
            if (page && (page.kind === 'player' || (page.kind === 'book' && page.detail && page.detail.Book.Id === state.detail.Book.Id))) {
                render(); // the time on the open player, the chapter playing on the book's page
            }
            paintBar(true);
            updateShake();
        }
    }

    function hello(to) {
        to.helloDue = 0;
        sendRemote(to.id, 'hello').then(function (s) {
            if (s === 'failed' && !to.last) {
                to.helloDue = Date.now() + 10000; // this session's id not known yet, or the connection down: again
            }
        });
    }

    // Jellyfin's own data on the controlled device (the session player's state, as the server last sent it): the file
    // playing there, its position and pause, and when the device last reported them. Between the device's reports
    // Jellyfin 12's server moves the position on itself, at normal speed in whole seconds: only a new report (its time,
    // LastPlaybackCheckIn) is news; without that time, any new position is.
    function remoteSession() {
        var pm = localPlayer(), player = pm && currentPlayer(pm), s = null;
        try {
            s = player && typeof player.getPlayerState === 'function' ? player.getPlayerState() : null;
        } catch (e) { /* none yet */ }
        var item = s && s.NowPlayingItem, ps = (s && s.PlayState) || {};
        if (!item || !item.Id) {
            return null;
        }
        var r = { item: normId(item.Id), pos: ps.PositionTicks || 0, paused: !!ps.IsPaused };
        r.key = [r.item, s.LastPlaybackCheckIn || r.pos, r.paused].join();
        return r;
    }

    // Each report in Jellyfin's session data, once settled after a report or an action here, puts the shown position and
    // pause right when they are off (a file of the book playing there tells where in the book it is). A book playing
    // there that DogEar hasn't reported: hello again, once until it answers. Nothing playing there for a while: it
    // stopped (its page closed or reloaded before DogEar there could say).
    function followSession(now) {
        var s = remoteSession(), key = s ? s.key : '';
        var changed = key !== remote.session, settled = now - remote.got > SESSION_SETTLE_MS;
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
            var r = remote.last, t = fileStart(i) + s.pos;
            if (changed && settled && (Math.abs(t - movedOn(r, remote.got)) > JUMP_TICKS || s.paused !== !!r.paused)) {
                remote.last = Object.assign({}, r, { pos: t, paused: s.paused });
                remote.got = now;
            }
        } else if (s) {
            if (remote.checked !== s.item && now - remote.itemAt >= HELLO_WAIT_MS) {
                var to = remote;
                to.checked = s.item;
                resolveItem(s.item).then(function (book) {
                    var b = book && normId(book);
                    if (b && remote === to && to.helloFor !== b && !(to.last && normId(to.last.book) === b)) {
                        to.helloFor = b;
                        hello(to);
                    }
                }, function () { /* not a book */ });
            }
        } else if (remoteOn() && remote.sawItem && settled && now - remote.sessionAt >= REMOTE_GONE_MS) {
            fromRemote(remote.id, { tab: remote.tab, book: null });
        }
    }

    function leaveRemote() {
        var id = remote.id;
        remote = null;
        remoteStopped();
        store('remote.' + id, null);
        sendRemote(id, 'bye');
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

    // A report. From the device controlled here: shown, if it is from the page followed there, or another page there
    // playing a book while that one doesn't. From a device no longer controlled from here (a page here that did closed
    // or reloaded): told bye, unless another page here controls it.
    function fromRemote(from, r) {
        if (!remote || from !== remote.id) {
            var now = Date.now();
            if (now - (Number(store('remote.' + from)) || 0) > 5000 && now - (byeAt[from] || 0) > 60000) {
                byeAt[from] = now;
                sendRemote(from, 'bye');
            }
            return;
        }
        if (remote.tab && r.tab !== remote.tab && !(r.book && !(remote.last && remote.last.book))) {
            return;
        }
        remote.tab = r.tab || remote.tab;
        remote.last = r;
        remote.got = remote.sleepAt = Date.now(); // the time of its position, and of its sleep timer's time left
        remote.helloFor = null;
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
        syncNow();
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
                state.detail = d;
                showRemote();
            }
        }, function () {
            to.loading = null;
            to.failedAt = Date.now();
        });
    }

    // Where the book is on that device now: its last report (or Jellyfin's session data), moved on at its speed since.
    // And whether it's paused: look doesn't watch a player there.
    function remoteSync() {
        var r = remote.last, at = remoteAt(movedOn(r, remote.got));
        state.paused = !!r.paused;
        state.fileIndex = at.file;
        state.pos = at.pos;
    }

    // A position, moved on at its speed since it was taken.
    function movedOn(r, since) {
        return (r.pos || 0) + (r.paused ? 0 : (Date.now() - since) * (TICKS / 1000) * (r.rate || 1));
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
        syncNow();
        var before = to.last, got = to.got, sleepAt = to.sleepAt, shown = null;
        if (changes) {
            shown = to.last = Object.assign({}, before, { pos: bookPos() }, changes);
            to.got = Date.now();
            to.sleepAt = 'sleep' in changes ? to.got : sleepAt;
            syncNow();
            render();
        }
        sendRemote(to.id, op, Object.assign({ tab: to.tab, book: state.detail.Book.Id }, data)).then(function (s) {
            if (s === 'sent') {
                return;
            }
            toast('Couldn\'t reach ' + name);
            if (shown && remote === to && to.last === shown) {
                to.last = before;
                to.got = got;
                to.sleepAt = sleepAt;
                syncNow();
                render();
            }
        });
        return true;
    }

    // The file and position a book position is at.
    function remoteAt(bookTicks) {
        var total = state.detail.Book.DurationTicks, t = Math.max(0, Math.min(bookTicks, total - TICKS)), i = indexAt(state.detail.Files, t);
        return { file: i, pos: t - fileStart(i) };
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
            return { mode: 'chapter', end: s.end };
        }
        return s.paused ? { mode: 'time', left: s.left, pausedAt: remote.sleepAt } : { mode: 'time', endAt: remote.sleepAt + s.left };
    }

    // Whether voice boost is offered: where the book plays can switch it.
    function boostShown() {
        return remoteOn() ? !!(remote.last.boostOk || remote.last.boost) : boostSupported();
    }

    // Book here, or another device's book and whether boost is offered there: a change rebuilds the player.
    function playerMode() {
        return remoteOn() ? 'remote:' + remote.name + ':' + boostShown() : 'here';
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

    // Jellyfin's own translation where it has the same words (so menus read the same in any language), else English.
    function L(key, fallback, arg) {
        var g = bridgeDeps && bridgeDeps.globalize;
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

    function serverId() {
        var c = client();
        return (c && c.serverId && c.serverId()) || '';
    }

    // Jellyfin's toast when the bridge handed it over, else the same markup.
    function toast(text) {
        var native = bridgeDeps && bridgeDeps.toast;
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
        var l = bridgeDeps && bridgeDeps.loading;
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

    // ------------------------------------------------------------------ history: pages and dialogs

    var screens = [];       // open plugin pages, bottom to top: {key, kind, arg, el, bound, entry}
    var dialogs = [];       // open dialogs and menus, bottom to top
    var closedKeys = {};    // pages closed while their history entry stayed behind: never reopened by Back/Forward
    var itemSeq = 0;
    var pageHref = location.href;   // the page the open plugin pages belong to
    var nativeScroll = 0;
    var nativePushState = window.history.pushState;

    function newKey(prefix) {
        return prefix + Date.now().toString(36) + (++itemSeq);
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

    // Closes a page or dialog the way Back would, so the history stays in step; without an entry, directly.
    function closeItem(item) {
        if (!item || item.closed) {
            return;
        }
        var chain = historyChain();
        for (var i = chain.length - 1; item.entry && i >= 0; i--) {
            if (chain[i].key === item.key) {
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

    // After Back/Forward: close what this entry doesn't have, reopen what it has.
    function syncHistory() {
        var chain = historyChain();
        var has = {};
        chain.forEach(function (c) { has[c.key] = true; });
        dialogs.slice().reverse().forEach(function (d) {
            if (d.entry && !has[d.key]) {
                dropDialog(d);
            }
        });
        screens.slice().reverse().forEach(function (s) {
            if (!s.bound && !has[s.key]) {
                dropScreen(s, true);
            }
        });
        chain.forEach(function (c) {
            if (c.kind !== 'dialog' && SCREENS[c.kind] && !closedKeys[c.key] && !screens.some(function (s) { return s.key === c.key; })) {
                openScreen(c.kind, c.arg, { key: c.key, replay: true });
            }
        });
    }

    // The app moved to another page (link, header button, Back to another URL): what was open belonged to the old one.
    function onLocation() {
        if (location.href === pageHref) {
            return false;
        }
        pageHref = location.href;
        dialogs.slice().reverse().forEach(dropDialog);
        screens.slice().reverse().forEach(function (s) { dropScreen(s, false); });
        if (cfg) {
            takeOver();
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

    // opts.bound: the page stands in for the current route (no history entry of its own); opts.replay: reopened by
    // Back/Forward under its old key.
    function openScreen(kind, arg, opts) {
        opts = opts || {};
        var s = { key: opts.key || newKey('p'), kind: kind, arg: arg || null, bound: !!opts.bound };
        s.el = el('<div class="abp-page abp-ui ' + SCREEN_CLASSES[kind] + '" data-abp-key="' + s.key + '"></div>');
        var top = topScreen();
        if (!top) {
            nativeScroll = window.scrollY || 0;
        }
        if (s.bound && top) {
            // The route's page goes underneath anything opened on top of it.
            s.el.classList.add('hide');
            screens.unshift(s);
        } else {
            if (top) {
                top.scroll = window.scrollY || 0;
                top.el.classList.add('hide');
            }
            screens.push(s);
        }
        pageHost().appendChild(s.el);
        document.documentElement.classList.add('abp-cover');
        if (topScreen() === s) {
            window.scrollTo(0, 0);
        }
        if (!s.bound && !opts.replay) {
            pushEntry(s);
        }
        SCREENS[kind](s);
        return s;
    }

    function dropScreen(s, restore) {
        var i = screens.indexOf(s);
        if (i < 0) {
            return;
        }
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
                if (top.onShow) {
                    top.onShow();
                }
                window.scrollTo(0, top.scroll || 0);
            }
        } else {
            document.documentElement.classList.remove('abp-cover');
            if (restore) {
                window.scrollTo(0, nativeScroll);
            }
        }
    }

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

    // Now Playing is Jellyfin's own route; while a book plays the plugin's player stands in for it there.
    function openPlayer() {
        if (/^#\/queue\b/i.test(location.hash)) {
            syncPlayerRoute();
            return;
        }
        var r = bridgeDeps && bridgeDeps.appRouter;
        if (r && typeof r.showNowPlaying === 'function') {
            try {
                r.showNowPlaying();
                return;
            } catch (e) { /* fall back to the URL */ }
        }
        location.hash = '#/queue';
    }

    function syncPlayerRoute() {
        var onQueue = /^#\/queue\b/i.test(location.hash);
        var player = findScreen('player');
        var book = !!(state.playing && state.detail);
        if (onQueue && book && !player) {
            openScreen('player', null, { bound: true });
        } else if (player && (!onQueue || !state.detail)) {
            dropScreen(player, false);
        }
    }

    // ------------------------------------------------------------------ dialogs

    // Jellyfin's dialog: backdrop, container and the dialog itself, with its opening animation and a history entry.
    // opts: html, cls, size ('small' | 'fullscreen'), anchor (menus), animation, onClose
    function openDialog(opts) {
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
        d.el.addEventListener('click', function (e) {
            if (e.target.closest('[data-act="close"], .btnCancel')) {
                e.preventDefault();
                closeItem(d);
            }
        });
        dialogs.push(d);
        pushEntry(d);
        return d;
    }

    function dropDialog(d) {
        var i = dialogs.indexOf(d);
        if (i < 0) {
            return;
        }
        dialogs.splice(i, 1);
        d.closed = true;
        d.backdrop.classList.remove('dialogBackdropOpened');
        d.el.style.animation = 'scaledown 120ms ease-out normal both';
        setTimeout(function () {
            d.backdrop.remove();
            d.container.remove();
        }, 150);
        if (d.onClose) {
            d.onClose(d.result);
        }
    }

    function closeDialog(d, result) {
        if (!d || d.closed) {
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

    // Jellyfin's confirm dialog (its own when the bridge handed it over). Resolves true when confirmed.
    function confirmDialog(o) {
        var native = bridgeDeps && bridgeDeps.confirm;
        if (typeof native === 'function') {
            try {
                return native({ title: o.title || '', text: o.text, confirmText: o.confirmText, primary: o.danger ? 'delete' : '' })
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

    // A dialog of Jellyfin's own (its confirm, say) is closed by Jellyfin, not taken for one of ours.
    function nativeDialogOpen() {
        return !!document.querySelector('.dialogContainer:not(.abp-ui)');
    }

    document.addEventListener('keydown', function (e) {
        if (e.key === 'Escape' && closeTop()) {
            e.preventDefault(); // Jellyfin's TV layout would go back as well
            e.stopPropagation();
        }
    }, true);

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
    function gridCards(books) {
        return books.map(function (b) { return cardHtml(b, 'squareCard'); }).join('');
    }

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

    function chapterIndexAt(d, bookTicks) {
        return indexAt(d.Chapters, bookTicks);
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

    // Where the listener is, for a book's chapter ticks: the player's position while the book is in it, and where it
    // stopped for details drawn while it played (a book's details are loaded afresh after a stop, with the server's
    // progress); otherwise the progress the details were loaded with.
    function heardTo(d) {
        var p = d.Book.Progress || {};
        if (state.detail && state.detail.Book.Id === d.Book.Id && (state.playing || d.heardTicks != null)) {
            d.heardTicks = bookPos();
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
        var p = d.Book.Progress || {};
        var playingThis = playingBook(d.Book.Id);
        var heard = heardTo(d), live = d.heardTicks != null;
        var cur = playingThis ? (currentChapter() || {}).Index
            : live ? (heard >= d.Book.DurationTicks - TICKS ? -1 : chapterIndexAt(d, heard))
            : (p.IsStarted && !p.IsFinished ? chapterIndexAt(d, heard) : -1);
        return d.Chapters.map(function (c) {
            var done = chapterHeard(c, heard);
            var now = c.Index === cur;
            return '<div class="listItem listItem-border abp-row focusable' + (now ? ' abp-current' : '') + (done ? ' abp-done' : '') + (c.IsCredits ? ' abp-credits' : '') + '" tabindex="0" data-chapter="' + c.Index + '">' +
                '<div class="listItem-indexnumberleft">' + (now && playingThis
                    ? '<span class="playlistIndexIndicatorImage abp-eq' + (state.paused ? ' playlistIndexIndicatorPausedImage' : '') + '"></span>'
                    : (c.Index + 1)) + '</div>' +
                '<div class="listItemBody itemAction listItemBody-noleftpadding"><div class="listItemBodyText"><bdi>' + esc(c.Title) + '</bdi></div>' +
                    (c.IsCredits ? '<div class="listItemBodyText secondary">Credits' + (cfg.SkipCredits ? ' · skipped unless picked' : '') + '</div>' : '') + '</div>' +
                '<div class="secondary listItemMediaInfo"><div class="mediaInfoItem">' + fmt(c.DurationTicks) + '</div></div>' +
                '<div class="listViewUserDataButtons">' +
                    '<button type="button" class="listItemButton paper-icon-button-light emby-button" data-mark="' + c.Index + '" title="' + (done ? 'Listened' : 'Mark listened up to here') + '">' +
                        icon('check', playedIconClass(done)) + '</button>' +
                    '<button type="button" class="listItemButton itemAction paper-icon-button-light" data-chapter-menu="' + c.Index + '" title="' + esc(L('ButtonMore', 'More')) + '">' + icon('more_vert') + '</button>' +
                '</div></div>';
        }).join('');
    }

    function bookmarkRowsHtml(d) {
        return d.Bookmarks.map(function (bm) {
            var c = d.Chapters[chapterIndexAt(d, bm.BookPositionTicks)];
            return '<div class="listItem listItem-border abp-row abp-bm focusable" tabindex="0" data-bm="' + esc(bm.Id) + '" data-pos="' + bm.BookPositionTicks + '">' +
                '<div class="listItem-indexnumberleft">' + icon('bookmark') + '</div>' +
                '<div class="listItemBody itemAction listItemBody-noleftpadding"><div class="listItemBodyText"><bdi>' + esc(bm.Note || 'Bookmark') + '</bdi></div>' +
                    (c ? '<div class="listItemBodyText secondary">' + esc(c.Title) + ' \u00b7 ' + fmt(bm.BookPositionTicks - c.BookStartTicks) + '</div>' : '') + '</div>' +
                '<div class="secondary listItemMediaInfo"><div class="mediaInfoItem">' + fmt(bm.BookPositionTicks) + '</div></div>' +
                '<div class="listViewUserDataButtons"><button type="button" class="listItemButton paper-icon-button-light abp-bm-del" title="' + esc(L('Delete', 'Delete')) + '">' + icon('delete') + '</button></div>' +
                '</div>';
        }).join('');
    }

    // ------------------------------------------------------------------ book actions (cards, buttons, menus)

    function togglePlayed(b) {
        var finished = isFinished(b);
        var req = finished ? api.del('Books/' + b.Id + '/Progress') : api.post('Books/' + b.Id + '/Finished');
        return req.then(function () {
            bookChanged(b.Id);
        }, function () { toast('Could not update progress'); });
    }

    function toggleFavorite(b) {
        var c = client();
        if (!c || !c.updateFavoriteStatus) {
            return Promise.resolve();
        }
        return c.updateFavoriteStatus(c.getCurrentUserId(), b.Id, !b.IsFavorite).then(function () {
            bookChanged(b.Id);
        }, function () { toast('Could not update favorites'); });
    }

    // Whether the book is the one playing now.
    function playingBook(id) {
        return !!(state.playing && state.detail && state.detail.Book.Id === id);
    }

    // A chapter picked from a list: moves the player when the book plays, otherwise starts the book there.
    function playChapter(bookId, index) {
        if (playingBook(bookId)) {
            goChapter(index);
        } else {
            playBook(bookId, { chapterIndex: index });
        }
    }

    // A chapter row's own buttons (listened up to here, its menu), on a book's page and in the player. Whether it was one.
    function chapterRowClick(d, t) {
        var mark = t.closest('[data-mark]');
        if (mark) {
            markListened(d.Book, d.Chapters[parseInt(mark.getAttribute('data-mark'), 10)]);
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
        screens.forEach(function (s) {
            if (s.refresh) {
                s.refresh();
            }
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
        shelf.innerHTML = items.length ? rowHtml(title, items.map(card || function (b) { return cardHtml(b); }).join(''), mode ? { link: 'browse', linkArg: mode } : {}) : '';
        shelf.style.display = items.length ? '' : 'none'; // an empty row is hidden, as Jellyfin's are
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
    // marked finished): one refresh after the last of them.
    var shelfSoon = null;

    function refreshShelfSoon() {
        clearTimeout(shelfSoon);
        shelfSoon = setTimeout(refreshShelf, 1500);
    }

    // One request builds the rows. Titles as Jellyfin's own: "Continue Listening", "Recently Added in <library>".
    function refreshShelf() {
        if (!cfg || shelfLoading || !homeRowsOn(cfg)) {
            return;
        }
        if (!isHome()) {
            shelfAt = 0; // off home: they're fetched on the way back (onRoute)
            return;
        }
        shelfLoading = true;
        shelfAt = Date.now();
        var forUser = knownUser;
        var early = earlyHome && Date.now() - earlyHome.at < 15000 ? earlyHome.promise : null;
        earlyHome = null; // used once; later refreshes ask again
        (early || api.get('Home', { limit: cfg.HomeShelfLimit })).then(function (home) {
            shelfLoading = false;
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
            shelfLoading = false;
        });
    }

    function visible(selector) {
        var nodes = document.querySelectorAll(selector);
        for (var i = 0; i < nodes.length; i++) {
            if (nodes[i].offsetParent !== null || nodes[i].getClientRects().length) {
                return nodes[i];
            }
        }
        return null;
    }

    function isHome() {
        return /^#\/(home|home\.html)?(\?|$)/i.test(location.hash) || location.hash === '' || location.hash === '#/';
    }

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
        container = container || visible('.homeSectionsContainer');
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
        HOME_ROWS.forEach(function (key) {
            if (shelves[key]) {
                updateScrollButtons(shelves[key]);
            }
        });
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
            container = container || visible('.homeSectionsContainer');
            return !!container && !shelfInPlace(container, key);
        });
    }

    // The container for rows that have their books but aren't on the page (home showing for the first time, or Jellyfin
    // rebuilding its sections), found without asking the browser for layout, so it can run on every DOM change: not in
    // a page Jellyfin keeps hidden, nor in a tab that isn't showing. Jellyfin fills the container with its slots and
    // names it in one step (homesections.js loadSections), so the rows can go up with them. records: the DOM changes;
    // only one that added something can have brought the container.
    function shelfWaiting(records) {
        var waiting = HOME_ROWS.some(function (key) {
            var row = shelves[key];
            return row && row.firstChild && !row.isConnected;
        });
        if (!waiting || !records.some(function (r) { return r.addedNodes.length; }) || !isHome()) {
            return null;
        }
        var list = document.querySelectorAll('.homeSectionsContainer');
        for (var i = 0; i < list.length; i++) {
            if (!list[i].closest('.hide, .pageTabContent:not(.is-active)')) {
                return list[i];
            }
        }
        return null;
    }

    // ------------------------------------------------------------------ the Favorites tab
    // Jellyfin's Favorites tab lists favourites by type, and audiobooks (AudioBook items and book folders) are not
    // among its types, so the plugin adds an "Audiobooks" row in its markup, directly after Jellyfin's "Books" row.

    var FAVORITES_LIMIT = 20; // Jellyfin's favourites rows show 20 items
    var favLoading = false, favVisible = false;

    function favoritesTab() {
        return visible('.homePage #favoritesTab .sections');
    }

    function refreshFavorites() {
        if (!cfg || favLoading) {
            return;
        }
        favLoading = true;
        var forUser = knownUser;
        api.get('Books', { filter: 'favorites' }).then(function (books) {
            favLoading = false;
            if (knownUser !== forUser) {
                return;
            }
            // Jellyfin sorts favourites by series, then name.
            books.sort(function (a, b) {
                return compareNames(a.Series || a.Title, b.Series || b.Title) || inSeriesOrder(a, b);
            });
            fillShelf('fav', L('HeaderAudioBooks', 'Audiobooks'), books.slice(0, FAVORITES_LIMIT), 'favorites');
            placeFavorites();
        }, function () {
            favLoading = false;
        });
    }

    function placeFavorites(tab) {
        var container = tab || favoritesTab(), row = shelves.fav;
        if (!container || !row) {
            return;
        }
        var books = container.querySelector('a[href*="type=Book&"]');
        var anchor = books;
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

    // Like Jellyfin's rows, the row refreshes each time the tab is shown.
    // Only home has the tab (Jellyfin keeps the home page, hidden, under other pages).
    function watchFavorites() {
        var tab = isHome() ? favoritesTab() : null, shown = !!tab;
        if (shown && !favVisible) {
            refreshFavorites();
        }
        favVisible = shown;
        if (shown && shelves.fav && shelves.fav.parentNode !== tab) {
            placeFavorites(tab);
        }
    }

    // ------------------------------------------------------------------ the book page (Jellyfin's item detail page)

    function detailButton(act, iconName, title, cls, iconCls) {
        return '<button type="button" class="button-flat detailButton emby-button ' + (cls || '') + '" data-act="' + act + '" title="' + esc(title) + '">' +
            '<div class="detailButton-content">' + icon(iconName, 'detailButton-icon' + (iconCls ? ' ' + iconCls : '')) + '</div></button>';
    }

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

    function overviewHtml(text) {
        if (!text) {
            return '';
        }
        return '<div class="detailSectionContent"><p class="overview detail-clamp-text"><bdi>' + esc(text).replace(/\n/g, '<br>') + '</bdi></p>' +
            '<div class="overview-controls"><a href="#" class="overview-expand emby-button hide" data-act="overview">' + esc(L('ShowMore', 'Show more')) + '</a></div></div>';
    }

    // As Jellyfin does: "Show more" only when the clamped overview actually overflows.
    function checkOverview(page) {
        var ov = page.querySelector('.overview'), btn = page.querySelector('.overview-expand');
        if (ov && btn) {
            btn.classList.toggle('hide', Math.abs(ov.scrollHeight - ov.offsetHeight) <= 2);
        }
    }

    function listSection(title, rowsHtml, cls) {
        return '<div class="verticalSection detailVerticalSection ' + (cls || '') + '">' +
            '<h2 class="sectionTitle sectionTitle-cards">' + esc(title) + '</h2>' +
            '<div class="itemsContainer padded-right vertical-list" style="text-align:left;">' + rowsHtml + '</div></div>';
    }

    // Loads a page's content with Jellyfin's spinner, and draws it unless the page was closed meanwhile.
    function loadScreen(s, request, draw, what) {
        spinner(true);
        return request.then(function (data) {
            spinner(false);
            if (!s.closed) {
                draw(s, data);
            }
        }, function () {
            spinner(false);
            if (!s.closed) {
                s.el.innerHTML = '<div class="padded-left padded-right abp-empty">Could not load ' + what + '.</div>';
            }
        });
    }

    SCREENS.book = function (s) {
        var id = s.arg.id;
        s.books = {};
        var load = function (force) {
            return loadScreen(s, loadDetail(id, force), drawBook, 'this book');
        };
        s.refresh = function () {
            delete detailCache[id];
            return load(true);
        };
        s.el.addEventListener('click', function (e) { bookPageClick(s, e); });
        wireCards(s.el, function (bid) { return s.books[bid]; });
        load(true);
    };

    function drawBook(s, d) {
        var b = d.Book;
        s.detail = d;
        s.books[b.Id] = b;
        var started = isStarted(b), finished = isFinished(b);
        var narrators = d.People.filter(function (x) { return x.Role === 'Narrator'; });
        var people = d.People.filter(function (x) { return x.Id; });
        var content = overviewHtml(d.Overview) +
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

    // A series, by its author when there is one.
    function seriesQuery(series, author) {
        return author ? { series: series, author: author } : { series: series };
    }

    // "More from <series>": the other books of the series as a card row, then the ones not in the library.
    function seriesRow(s, b) {
        api.get('Books', seriesQuery(b.Series, b.Author)).then(function (books) {
            var box = s.el.querySelector('.abp-series-row');
            if (!box || s.closed) {
                return;
            }
            sortSeries(books);
            books.forEach(function (x) { s.books[x.Id] = x; });
            var others = books.filter(function (x) { return x.Id !== b.Id; });
            if (others.length) {
                box.className = 'verticalSection detailVerticalSection emby-scroller-container abp-series-row';
                box.innerHTML = rowHtml('More from ' + b.Series, others.map(function (x) { return cardHtml(x); }).join(''), { inPage: true, link: 'series' });
                wireRow(box);
            }
        }, function () {});
        missingBooks(s.el.querySelector('.abp-missing'), b.Series, b.Author);
    }

    // Reading order: by series number (unnumbered last), then by title.
    function inSeriesOrder(a, b) {
        var ai = a.SeriesIndex == null ? 1e9 : a.SeriesIndex, bi = b.SeriesIndex == null ? 1e9 : b.SeriesIndex;
        return ai - bi || compareTitles(a.Title, b.Title);
    }

    function sortSeries(books) {
        return books.sort(inSeriesOrder);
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
                row.remove();
                delete detailCache[b.Id];
            }, function () { toast('Could not delete the bookmark'); });
            return;
        }
        if (chapterRowClick(d, t)) {
            return;
        }
        var bm = t.closest('[data-bm]');
        if (bm) {
            playBook(b.Id, { bookPositionTicks: parseInt(bm.getAttribute('data-pos'), 10) });
            return;
        }
        var ch = t.closest('[data-chapter]');
        if (ch) {
            playChapter(b.Id, parseInt(ch.getAttribute('data-chapter'), 10));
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
                var ov = s.el.querySelector('.overview');
                var clamped = ov.classList.toggle('detail-clamp-text');
                act.textContent = clamped ? L('ShowMore', 'Show more') : L('ShowLess', 'Show less');
                break;
        }
    }

    function markListened(b, c) {
        api.post('Books/' + b.Id + '/Position', null, { BookPositionTicks: chapterEnd(c) }).then(function () {
            toast('Listened up to ' + c.Title);
            bookChanged(b.Id);
        }, function () { toast('Could not update progress'); });
    }

    function chapterMenu(d, c, anchor) {
        var playingThis = playingBook(d.Book.Id);
        if (playingThis) {
            syncNow(); // away from the player the position is only read at moments that matter
        }
        var here = state.pos, hereInBook = playingThis ? bookPos() : 0, firstOfFile = !d.Chapters[c.Index - 1] || d.Chapters[c.Index - 1].FileIndex !== c.FileIndex;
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
                if (playingThis && state.fileIndex === c.FileIndex && !firstOfFile && here > prev.StartTicks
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
                playChapter(d.Book.Id, c.Index);
            } else if (id === 'mark') {
                markListened(d.Book, c);
            } else if (id === 'bookmark') {
                saveBookmark(d, c.FileIndex, c.StartTicks, c.Title);
            }
        });
    }

    // ------------------------------------------------------------------ the chapter editor (admins)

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
        return near ? '"' + near.Title + '"' : file && file.RuntimeTicks > 0 && file.RuntimeTicks - at < MIN_CHAPTER_TICKS ? 'the end of its file' : null;
    }

    function tooCloseText(near) {
        return 'Too close to ' + near + ': a chapter is at least 2 seconds long';
    }

    // A chapter starting where the book is playing (the moment it was asked for).
    function addChapterHere() {
        syncNow();
        var d = state.detail, fileIndex = state.fileIndex, at = state.pos, c = currentChapter();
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
            description: 'Starts at ' + fmt(bookPos()) + (c ? ', in "' + c.Title + '"' : '') + '.'
        }).then(function (text) {
            if (text === null) {
                return null;
            }
            var list = chapterEdits(d);
            list.push({ FileIndex: fileIndex, StartTicks: at, Title: text.trim() });
            return saveChapters(d, list, 'Chapter added');
        });
    }

    function saveChapters(d, list, done) {
        var id = d.Book.Id;
        return api.post('Books/' + id + '/Chapters', null, { Chapters: list }).then(function () {
            toast(done);
            bookChanged(id);
        }, function (err) {
            toast(err && err.status === 400 ? 'These chapters can\'t be saved' : 'Could not save the chapters');
        });
    }

    // After a change to a book (its progress, favourite, bookmarks, an admin's edit): its cached details are dropped, the
    // player's copy is loaded afresh if it is that book, and every page showing books redraws.
    function bookChanged(id) {
        delete detailCache[id];
        if (state.detail && state.detail.Book.Id === id) {
            loadDetail(id, true).then(function (fresh) {
                if (state.detail && state.detail.Book.Id === id) {
                    // This device's speed and boost stay: saveSettings changes them before the server has them, and an
                    // answer that left before a change was stored would put the old ones back.
                    fresh.Settings = state.detail.Settings;
                    state.detail = fresh;
                    render();
                }
            }, function () {});
        }
        refreshAll();
    }

    // Books of the series that aren't in the library (from Audible; needs one book matched to Audible).
    function missingBooks(box, series, author) {
        if (!box) {
            return;
        }
        api.get('Series/Missing', seriesQuery(series, author)).then(function (list) {
            if (!list || !list.length || !box.isConnected) {
                return;
            }
            box.innerHTML = listSection('Not in your library', list.map(function (m) {
                return '<div class="listItem listItem-border abp-row abp-missing-row">' +
                    '<div class="listItem-indexnumberleft">' + esc(m.Sequence) + '</div>' +
                    '<div class="listItemBody listItemBody-noleftpadding"><div class="listItemBodyText"><bdi>' + esc(m.Title) + '</bdi>' +
                        (m.IsNew ? '<span class="abp-new-badge">New</span>' : '') + '</div>' +
                        (m.Upcoming ? '<div class="listItemBodyText secondary">Coming soon</div>' : '') + '</div>' +
                    '<div class="secondary listItemMediaInfo"><div class="mediaInfoItem">' + (m.Year || '') + '</div></div></div>';
            }).join(''), 'abp-missing-list');
        }, function () { /* no Audible match or offline: show nothing */ });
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
            misc: [books.length + (books.length === 1 ? ' book' : ' books'), finished ? finished + ' finished' : null, human(total)],
            buttons: next ? detailButton('next', 'play_arrow', (isStarted(next) ? 'Continue: ' : 'Start: ') + next.Title, 'btnPlay').replace('data-act="next"', 'data-act="next" data-arg="' + esc(next.Id) + '"') : '',
            content: '',
            // Full width under the cover, as Jellyfin lists a collection's items.
            secondary: '<div class="verticalSection detailVerticalSection"><h2 class="sectionTitle sectionTitle-cards padded-right">' + esc(L('Books', 'Books')) + '</h2>' +
                '<div class="itemsContainer vertical-wrap padded-right abp-grid">' + gridCards(books) + '</div></div>' +
                '<div class="abp-missing padded-right"></div>'
        });
        missingBooks(s.el.querySelector('.abp-missing'), name, author);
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

    function saveCollapsed(group, list) {
        store('browser.collapsed.' + group, list.length ? JSON.stringify(list) : null);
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
        var st = s.view = {
            group: opts.group || store('browser.group') || 'author',
            mode: opts.mode || 'all',
            search: opts.search || '',
            all: [],
            withPeople: false,
            shownKeys: [],
            groups: {}
        };
        if (!nameOf(GROUPS, st.group)) {
            st.group = 'author';
        }
        s.el.innerHTML =
            '<div class="abp-toolbar padded-left padded-right">' +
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
            '</div>' +
            '<div class="abp-groups"></div>';
        var wrap = s.el.querySelector('.abp-groups');
        var filter = s.el.querySelector('.abp-filter');

        var load = function (people) {
            var q = opts.libraryId ? { libraryId: opts.libraryId } : {};
            if (people) {
                q.people = true;
            }
            return api.get('Books', q).then(function (books) {
                books.forEach(function (b) {
                    // What a search looks in, lower-cased once per load rather than on every key typed.
                    b.searchText = [b.Title, b.Author, b.Series].concat(b.Narrators || [], b.Genres || []).filter(Boolean).join('\n').toLowerCase();
                });
                st.all = books;
                st.withPeople = st.withPeople || !!people;
                draw();
            }, function () {
                wrap.innerHTML = '<div class="padded-left padded-right abp-empty">Could not load audiobooks.</div>';
            });
        };

        var draw = function () {
            var qtext = st.search.trim().toLowerCase();
            if (store('browser.group') !== st.group) {
                store('browser.group', st.group); // written when it changes, not on every keystroke
            }
            if ((st.group === 'narrator' || qtext) && !st.withPeople) {
                st.withPeople = true; // narrators come from the server on request (they cost a lookup per book the first time)
                load(true);
            }
            s.el.querySelector('.abp-view-title').textContent = nameOf(GROUPS, st.group);
            s.el.querySelector('.abp-badge').classList.toggle('hide', st.mode === 'all');
            var list = st.all.filter(function (b) {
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
            count.classList.toggle('hide', !st.all.length);
            if (!list.length) {
                wrap.innerHTML = '<div class="padded-left padded-right abp-empty">' + (st.all.length
                    ? 'Nothing matches.'
                    : 'No audiobooks found. Books need to be in a library with content type “Books”.') + '</div>';
                st.shownKeys = [];
                return;
            }
            var groups = {}, order = [];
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
            st.shownKeys = order;
            st.groups = groups;
            var collapsed = {}; // while searching, every match shows
            (qtext ? [] : collapsedSet(st.group)).forEach(function (k) { collapsed['g' + k] = true; });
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
        };

        var setGroupOpen = function (btn, open) {
            var key = btn.getAttribute('data-group');
            var list = collapsedSet(st.group).filter(function (x) { return x !== key; });
            if (!open) {
                list.push(key);
            }
            saveCollapsed(st.group, list);
            var box = btn.closest('.abp-group');
            box.classList.toggle('abp-collapsed', !open);
            btn.setAttribute('aria-expanded', String(open));
            var chev = btn.querySelector('.abp-chev');
            chev.classList.toggle('expand_more', open);
            chev.classList.toggle('chevron_right', !open);
            // Collapsed groups hold no cards.
            box.querySelector('.abp-grid').innerHTML = open ? gridCards(st.groups[key] || []) : '';
        };

        // Redraws once typing pauses: a big library is a lot of cards to rebuild for every letter.
        var typing = null;
        filter.addEventListener('input', function () {
            clearTimeout(typing);
            typing = setTimeout(function () {
                st.search = filter.value;
                draw();
            }, 150);
        });
        wireCards(s.el, function (id) {
            for (var i = 0; i < st.all.length; i++) {
                if (st.all[i].Id === id) {
                    return st.all[i];
                }
            }
            return null;
        });
        s.el.addEventListener('click', function (e) {
            if (e.target.closest('.card')) {
                return;
            }
            var head = e.target.closest('[data-group]');
            if (head) {
                setGroupOpen(head, head.getAttribute('aria-expanded') !== 'true');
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
                        draw();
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
                    var box = s.el.querySelector('.abp-searchbox');
                    box.classList.toggle('hide', !box.classList.contains('hide') && !filter.value);
                    if (!box.classList.contains('hide')) {
                        filter.focus();
                    }
                    break;
                case 'expand-all':
                case 'collapse-all':
                    saveCollapsed(st.group, act.getAttribute('data-act') === 'collapse-all' ? st.shownKeys.slice() : []);
                    draw();
                    break;
                case 'stats':
                    openStats();
                    break;
            }
        });
        s.refresh = function () {
            return load(st.withPeople);
        };
        load(st.group === 'narrator' || !!st.search);
    };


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
        return n + (n === 1 ? ' day' : ' days');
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
                return '<div class="listItem listItem-border abp-row"><div class="listItemBody listItemBody-noleftpadding"><div class="listItemBodyText">' + y.Year + '</div></div>' +
                    '<div class="secondary listItemMediaInfo"><div class="mediaInfoItem">' + y.Count + (y.Count === 1 ? ' book' : ' books') + '</div></div></div>';
            }).join('') : '<div class="secondaryText">None yet.</div>', 'abp-finished-years') +
            (top.length ? listSection('Most listened this month', top.map(function (t, i) {
                return '<button type="button" class="listItem listItem-button listItem-border abp-row" data-open-book="' + esc(t.Book.Id) + '">' +
                    '<div class="listItem-indexnumberleft">' + (i + 1) + '</div>' +
                    '<div class="listItemBody listItemBody-noleftpadding"><div class="listItemBodyText"><bdi>' + esc(t.Book.Title) + '</bdi></div>' +
                        (t.Book.Author ? '<div class="listItemBodyText secondary"><bdi>' + esc(t.Book.Author) + '</bdi></div>' : '') + '</div>' +
                    '<div class="secondary listItemMediaInfo"><div class="mediaInfoItem">' + esc(listenedText(t.Seconds)) + '</div></div></button>';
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
        s.onShow = load; // back from a book: the time listened since counts
        load();
    };

    // ------------------------------------------------------------------ the player (Jellyfin's Now Playing page)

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
        buildPlayer(s);
    };

    function buildPlayer(s) {
        var d = state.detail;
        if (!d) {
            return;
        }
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
        var fav = npButton('favorite', 'btnUserRating', L('AddToFavorites', 'Add to favorites'), icon('favorite', 'abp-fav-icon'));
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
                                '<div class="nowPlayingArtist"><a href="#" data-act="info">' + esc([b.Author, seriesLine(b)].filter(Boolean).join(' \u00b7 ')) + '</a></div>' +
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
                    '<div class="playlist itemsContainer vertical-list nowPlayingPlaylist abp-chapter-list' + (mobile ? ' hide' : '') + '"></div>' +
                '</div>' +
            '</div>';
        if (mobile) {
            // Jellyfin's page fills the space under the header; the layout's percentages depend on that height.
            s.el.style.height = 'calc(100dvh - ' + Math.max(0, Math.round(s.el.getBoundingClientRect().top + window.scrollY)) + 'px)';
        }
        var range = s.el.querySelector('.abp-range');
        s.dragging = false; // the slider is being dragged: renderPlayer leaves it alone
        range.addEventListener('input', function () {
            s.dragging = true;
            var c = currentChapter();
            if (c) {
                s.el.querySelector('.abp-t-el').textContent = fmt(c.DurationTicks * range.value / 1000);
            }
            paintRange(range);
        });
        range.addEventListener('change', function () {
            s.dragging = false;
            var c = currentChapter();
            if (c) {
                seekInChapter(c, Math.floor(c.DurationTicks * range.value / 1000));
            }
        });
        s.bookId = b.Id;
        s.mode = playerMode();
        s.parts = playerParts(s.el);
        render();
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

    // Writes only what changed: render runs every second while the player is open.
    function setText(node, text) {
        if (node && node.textContent !== text) {
            node.textContent = text;
        }
    }

    function playerParts(root) {
        var q = function (sel) { return root.querySelector(sel); };
        return {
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

    function playerScreen() {
        var s = topScreen();
        return s && s.kind === 'player' ? s : null;
    }

    function render() {
        updateBar();
        syncPlayerRoute();
        var s = playerScreen();
        if (s && state.detail) {
            renderPlayer(s);
        }
        var page = topScreen();
        if (page && page.kind === 'book' && page.detail && state.detail && page.detail.Book.Id === state.detail.Book.Id) {
            markNowPlaying(page.el.querySelector('.abp-chapters .itemsContainer'), page.detail); // the rows, not the heading
        }
    }

    function renderPlayer(s) {
        if (!s.parts || s.bookId !== state.detail.Book.Id || s.mode !== playerMode()) {
            buildPlayer(s);
            return;
        }
        var parts = s.parts, d = state.detail, c = currentChapter(), r = rate(), list = chapters(), pos = bookPos();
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
            setText(parts.remaining, '-' + fmt((c.DurationTicks - into) / r));
        }
        var total = d.Book.DurationTicks || 1;
        var left = Math.round(100 * pos / total) + '% · ' + human((total - pos) / r) + ' left' + (Math.abs(r - 1) > 0.01 ? ' at ' + r + '×' : '');
        setText(parts.left, left);
        renderBookBar(parts.bookBar, list.length > 1 ? Math.min(100, Math.round(1000 * pos / total) / 10) : null, left);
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
        for (var i = 0; i < parts.favs.length; i++) {
            parts.favs[i].classList.toggle('ratingbutton-icon-withrating', !!d.Book.IsFavorite);
        }
        markNowPlaying(parts.list, d);
    }

    // The chapter list redraws only when the chapter, progress, pause state or the chapters heard change.
    function markNowPlaying(list, d) {
        if (!list) {
            return;
        }
        var c = currentChapter(), heard = heardTo(d);
        var key = d.Book.Id + ':' + (c ? c.Index : -1) + ':' + (state.paused ? 1 : 0) + ':' + ((d.Book.Progress || {}).BookPositionTicks || 0) + ':' +
            d.Chapters.filter(function (x) { return chapterHeard(x, heard); }).length;
        if (list.__abpKey === key) {
            return;
        }
        list.__abpKey = key;
        // The rows take focus (a TV remote moves between them): the focused one is focused again once redrawn, or
        // pressing OK on a chapter (which changes the current chapter) would leave the remote nowhere.
        var focused = document.activeElement, row = focused && list.contains(focused) && focused.closest ? focused.closest('[data-chapter]') : null;
        var at = row && row.getAttribute('data-chapter');
        list.innerHTML = chapterRowsHtml(d);
        var again = at != null && list.querySelector('[data-chapter="' + at + '"]');
        if (again) {
            again.focus();
        }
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
        syncNow();
        switch (btn.getAttribute('data-act')) {
            case 'info': openBook(d.Book.Id); break;
            case 'chapters':
            case 'playlist':
                var list = s.el.querySelector('.abp-chapter-list');
                if (isMobileLayout()) {
                    list.classList.toggle('hide');
                } else {
                    list.scrollIntoView({ behavior: 'smooth', block: 'start' });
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

    function playerMenu(anchor) {
        var d = state.detail;
        // Only what the page doesn't already have a button for (speed, sleep, bookmark and stop are on it).
        var b = d.Book;
        var items = [{ id: 'book', name: 'Go to book', icon: 'info' }];
        pushBookLinks(items, b);
        if (cfg.IsAdmin) {
            items.push({ divider: true });
            if (chaptersAreMarks(d) && state.pos > 0) {
                items.push({ id: 'chapter', name: 'Add chapter here', asideText: fmt(bookPos()), icon: 'playlist_add' });
            }
            items.push({ id: 'edit', name: L('EditMetadata', 'Edit metadata'), icon: 'edit' });
        }
        return actionSheet({ anchor: anchor, items: items }).then(function (id) {
            switch (id) {
                case 'book': return openBook(b.Id);
                case 'series':
                case 'author': return openBookLink(id, b);
                case 'chapter': return addChapterHere();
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
        var prefs = sleepPrefsFrom(state.detail), last = prefs.timer;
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
        items.push({ divider: true }, { id: 'bedtime', name: 'Bedtime', icon: 'bedtime', asideText: prefs.bedtime == null ? L('Off', 'Off') : 'From ' + hourText(prefs.bedtime) });
        return actionSheet({ anchor: anchor, title: 'Sleep timer', items: items }).then(function (v) {
            if (v === 'bedtime') {
                return bedtimeMenu(anchor);
            }
            if (v) {
                setSleep(v);
            }
            return null;
        });
    }

    function hourText(h) {
        return h + ':00';
    }

    // From which hour starting a book also starts the last timer (until 6:00).
    function bedtimeMenu(anchor) {
        var prefs = sleepPrefsFrom(state.detail);
        var items = [{ id: 'off', name: L('Off', 'Off'), selected: prefs.bedtime == null }].concat([20, 21, 22, 23, 0, 1].map(function (h) {
            return { id: String(h), name: 'From ' + hourText(h), selected: prefs.bedtime === h };
        }));
        return actionSheet({ anchor: anchor, title: 'Start the timer at bedtime', items: items }).then(function (v) {
            if (!v || !state.detail) {
                return;
            }
            var hour = v === 'off' ? null : parseInt(v, 10);
            prefs.bedtime = hour;
            saveSettings(state.detail, { BedtimeHour: hour == null ? -1 : hour });
            toast(hour == null ? 'Bedtime timer off' : 'From ' + hourText(hour) + ', starting a book starts ' + (prefs.timer ? 'the ' + sleepChoiceName(prefs.timer).toLowerCase() + ' timer' : 'the timer you pick next'));
        });
    }

    function addBookmark() {
        if (!state.detail) {
            return Promise.resolve();
        }
        syncNow();
        var c = currentChapter();
        return saveBookmark(state.detail, state.fileIndex, state.pos, c ? c.Title + ' @ ' + fmt(bookPos() - c.BookStartTicks) : '');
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

    // ------------------------------------------------------------------ the now-playing bar

    // Jellyfin's now-playing bar opens Now Playing (its own route), where the plugin's player stands in while a book
    // plays. The tooltip says so.
    function updateBar() {
        hookBarPosition();
        var info = document.querySelector('.nowPlayingBar .nowPlayingBarInfoContainer');
        if (!info) {
            return;
        }
        var book = !!(state.playing && state.detail);
        if (book && info.title !== 'Open the audiobook player') {
            info.title = 'Open the audiobook player';
        } else if (!book && info.title === 'Open the audiobook player') {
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

    // The bar's slider and time, found again only once Jellyfin has replaced them (it keeps one bar).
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
        var b = barChapters() && barChapter();
        var f = !b && fileToo && state.detail && state.detail.Files[state.fileIndex];
        var into = b ? b.into : state.pos, length = b ? b.c.DurationTicks : f ? f.RuntimeTicks : 0;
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

    // The chapter playing and how far into it, read from the element now (Jellyfin's bar is ahead of the plugin's
    // event-driven position away from the player).
    function barChapter() {
        syncNow();
        return chapterInto();
    }

    // The chapter playing and how far into it, at the position last read.
    function chapterInto() {
        var c = currentChapter();
        return c ? { c: c, into: Math.max(0, Math.min(c.DurationTicks, bookPos() - c.BookStartTicks)) } : null;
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
                    var shift = fileStart(state.fileIndex) - c.BookStartTicks, len = c.DurationTicks;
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

    // ------------------------------------------------------------------ lock screen and notification

    // While the now-playing bar shows the chapter of a book playing here (barChapters), so do the system's media
    // controls: the browser's lock screen and media hub (navigator.mediaSession), and the Android app's notification,
    // which jellyfin-web fills through NativeShell.updateMediaSession (mediaSessionSubscriber.ts). Their title is the
    // chapter's and their album the book's, their position and length are the chapter's, and a seek there seeks within
    // the chapter: both reach playbackManager.seekMs (the browser's seekto handler, the notification's seek bar), hooked
    // in hookPlayer. jellyfin-web writes them only at its playback events (start, pause, a new item), so DogEar writes them
    // again when the chapter changes, the position jumps, the speed changes or playback pauses (syncMediaControls, after
    // each look).
    //
    // A browser takes the chapter's position with the speed (setPositionState) and moves it on itself. Reading the
    // session's metadata gives jellyfin-web, its only reader, its own back, so it writes again only when its item's text
    // changes. The Android app moves its notification on at 1x and takes a new title and length only with a new item id
    // (RemotePlayerService, notify): it gets the chapter in listening time at the book's speed, so its bar keeps up and
    // ends with the chapter, under an id made of the file's, the chapter's and the speed.
    var controlsShown = null; // the chapter the media controls show: { c, pos (into it), at, rate, paused }
    var jellyfinMeta = null;  // jellyfin-web's own metadata for the browser's session, the last it set
    var nativeInfo = null;    // jellyfin-web's own data for the app's notification, the last it sent (null once hidden)
    var nativeUpdate = null;  // the app's NativeShell.updateMediaSession, hooked
    var nativeOurs = false;   // the app's notification shows what DogEar sent, not jellyfin-web's

    // Only while their seeks reach DogEar (jellyfin-web's playbackManager hooked): otherwise a seek there would be taken
    // as the file's time.
    function controlsChapters() {
        var pm = playbackManager();
        return !!(pm && pm.seekMs && pm.seekMs.__abpChapters) && barChapters() && !remoteOn();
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
                return nativeUpdate.apply(shell, arguments);
            };
            var hide = shell.hideMediaSession;
            if (typeof hide === 'function') {
                shell.hideMediaSession = function () {
                    nativeInfo = null; // nothing to put back once playback stopped
                    nativeOurs = false;
                    return hide.apply(shell, arguments);
                };
            }
        }
    }

    function chapterMeta(m, c) {
        try {
            return new window.MediaMetadata({ title: c.Title, artist: m.artist, album: state.detail ? state.detail.Book.Title : m.album, artwork: m.artwork });
        } catch (e) {
            return null;
        }
    }

    // jellyfin-web's last data for the app's notification, with these changes.
    function sendNative(changes) {
        nativeUpdate.call(window.NativeShell, Object.assign({}, nativeInfo, { action: 'timeupdate' }, changes));
    }

    // Writes the chapter into the media controls when it changed, the position jumped from where they would have moved
    // it, the speed changed or playback paused or went on; puts jellyfin-web's own back when they no longer show it.
    // force: jellyfin-web is writing them now (paused: what it says), so the position is read afresh. Returns whether
    // they show the chapter.
    function syncMediaControls(force, paused) {
        if (!sessionHooked() && !nativeUpdate) {
            return false;
        }
        var b = controlsChapters() && (force ? barChapter() : chapterInto());
        if (!b || !(b.c.DurationTicks > 0)) {
            if (controlsShown) {
                controlsShown = null;
                restoreMediaControls();
            }
            return false;
        }
        var r = rate(), p = paused == null ? !!state.paused : paused, s = controlsShown;
        if (!force && s && (state.goneAt || state.switching)) {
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
            sendNative({
                itemId: nativeInfo.itemId + '#' + b.c.Index + '@' + r,
                title: b.c.Title,
                album: state.detail.Book.Title,
                duration: Math.round(b.c.DurationTicks / perMs),
                position: Math.round(b.into / perMs),
                isPaused: p
            });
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
            var a = audioEl();
            if (a && playingItemId(a) === normId(nativeInfo.itemId)) {
                sendNative({ position: Math.round(livePos(a) / (TICKS / 1000)), isPaused: !!a.paused });
            }
            nativeOurs = false;
        }
    }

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

    function openEdit(book) {
        spinner(true);
        return api.get('Books/' + book.Id + '/Edit').then(function (e) {
            spinner(false);
            var d = formDialog(L('EditMetadata', 'Edit metadata'),
                '<form class="abp-form">' +
                    '<div class="abp-edit-cover">' +
                        '<div class="abp-edit-image">' + coverInner(imageUrl(book, 300)) + '</div>' +
                        '<div class="abp-edit-cover-fields">' +
                            '<label class="raised emby-button abp-upload">' + icon('upload') + '<span>Upload cover</span><input type="file" name="cover" accept="image/*" hidden></label>' +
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
                '</form>',
                'abp-edit');
            var form = d.el.querySelector('form');
            var f = function (name) { return form.querySelector('[name="' + name + '"]'); };
            var coverFile = null;
            f('cover').addEventListener('change', function () {
                coverFile = f('cover').files && f('cover').files[0];
                d.el.querySelector('.abp-cover-note').textContent = coverFile ? coverFile.name : '';
                if (coverFile && window.URL && URL.createObjectURL) {
                    d.el.querySelector('.abp-edit-image').innerHTML = '<img class="abp-img" alt="" src="' + URL.createObjectURL(coverFile) + '">';
                }
            });
            form.addEventListener('submit', function (ev) {
                ev.preventDefault();
                var list = function (v) { return v.split(',').map(function (x) { return x.trim(); }).filter(Boolean); };
                var num = function (v) { var n = parseFloat(v); return isNaN(n) ? null : n; };
                var body = {
                    Title: f('Title').value.trim() || null,
                    Author: f('Author').value.trim() || null,
                    Series: f('Series').value.trim(),
                    SeriesIndex: num(f('SeriesIndex').value),
                    Year: f('Year').value.trim() ? parseInt(f('Year').value, 10) || null : null,
                    Publisher: f('Publisher').value.trim() || null,
                    Narrators: list(f('Narrators').value),
                    Genres: list(f('Genres').value),
                    Asin: f('Asin').value.trim() || null,
                    Overview: f('Overview').value
                };
                var saveBtn = form.querySelector('[type=submit]');
                saveBtn.disabled = true;
                var steps = Promise.resolve();
                if (coverFile) {
                    steps = steps.then(function () {
                        return client().ajax({ type: 'POST', url: api.url('Books/' + book.Id + '/Image'), data: coverFile, contentType: coverFile.type || 'image/jpeg' });
                    });
                } else if (f('coverUrl').value.trim()) {
                    steps = steps.then(function () {
                        return api.post('Books/' + book.Id + '/ImageUrl', null, { Url: f('coverUrl').value.trim() });
                    });
                }
                steps.then(function () {
                    return api.post('Books/' + book.Id + '/Edit', null, body);
                }).then(function () {
                    toast('Saved');
                    detailCache = {}; // its title, series and author show on other books' pages too
                    closeDialog(d);
                    bookChanged(book.Id);
                }, function () {
                    saveBtn.disabled = false;
                    toast('Could not save changes');
                });
            });
        }, function () {
            spinner(false);
            toast('Could not load this book for editing (admins only).');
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
        var search = function () {
            results.innerHTML = '<div class="fieldDescription abp-searching">Searching…</div>';
            api.get('Books/' + book.Id + '/Metadata/Search', { title: d.el.querySelector('[name=t]').value, author: d.el.querySelector('[name=a]').value }).then(function (list) {
                found = list;
                if (!list.length) {
                    results.innerHTML = '<div class="fieldDescription">No results.</div>';
                    return;
                }
                results.innerHTML = '<h2 class="sectionTitle">Results</h2><div class="itemsContainer vertical-list">' + list.map(function (r, i) {
                    return '<div class="listItem listItem-border abp-result" data-result="' + i + '">' +
                        '<div class="listItemImage listItemImage-large">' + (r.CoverUrl ? '<img class="abp-img" alt="" loading="lazy" src="' + esc(r.CoverUrl) + '">' : '') + '</div>' +
                        '<div class="listItemBody three-line">' +
                            '<div class="listItemBodyText">' + esc(r.Title) + (r.Subtitle ? ': ' + esc(r.Subtitle) : '') + '</div>' +
                            '<div class="listItemBodyText secondary">' + esc(r.Authors.join(', ')) + (r.Year ? ' · ' + r.Year : '') +
                                (r.Narrators.length ? ' · narrated by ' + esc(r.Narrators.join(', ')) : '') + '</div>' +
                            '<div class="listItemBodyText secondary">' + esc(r.Source) + (r.Series ? ' · ' + esc(r.Series) + (r.SeriesIndex ? ' #' + esc(r.SeriesIndex) : '') : '') +
                                (r.DurationMinutes ? ' · ' + human(r.DurationMinutes * 60 * TICKS) : '') + ' · match ' + Math.round(r.Score * 100) + '%</div>' +
                        '</div></div>';
                }).join('') + '</div>';
            }, function () {
                results.innerHTML = '<div class="fieldDescription">Search failed.</div>';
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
                }, function () { toast('Could not apply that match'); });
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

    function combineTitle(book) {
        return book.FileCount > 1 ? 'Combine or convert' : 'Convert format';
    }

    // One option of a choice of one: Jellyfin's list item, with its radio icons.
    function choiceRow(attr, value, on, label, text, aside, disabled) {
        return '<button type="button" class="listItem listItem-button abp-choice" role="radio" aria-checked="' + !!on + '" ' + attr + '="' + esc(value) + '"' + (disabled ? ' disabled' : '') + '>' +
            icon(on ? 'radio_button_checked' : 'radio_button_unchecked', 'listItemIcon listItemIcon-transparent') +
            '<div class="listItemBody"><div class="listItemBodyText">' + esc(label) + '</div><div class="listItemBodyText secondary">' + esc(text) + '</div></div>' +
            (aside ? '<div class="listItemAside secondary">' + esc(aside) + '</div>' : '') + '</button>';
    }

    // A book in several files can become one file, have each file converted, or both (one file in another format);
    // a one-file book can be converted. Combining starts in the files' own format where they share Opus (copied, not
    // re-encoded) and in AAC otherwise, as Combine always made; converting starts with no format picked.
    function openCombine(book) {
        var title = combineTitle(book);
        var d = formDialog(title, '<div class="abp-combine"><div class="fieldDescription">Loading…</div></div>', 'abp-combine-dialog');
        var box = d.el.querySelector('.abp-combine');
        var poll = null;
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
            html += '<p class="fieldDescription">' + (oneFile ? 'Files all in that format already are joined without re-encoding. ' : '') +
                (many ? 'The originals are kept in a hidden folder until you delete them, and everyone\'s progress, bookmarks, speed and voice boost move to the new ' + (oneFile ? 'file.' : 'files.')
                    : 'The original is kept in a hidden folder until you delete it, and everyone\'s progress, bookmarks, speed and voice boost move to the new file.') + '</p>' +
                '<button type="button" class="raised button-submit block emby-button" data-act="combine"' + (f ? '' : ' disabled') + '>' +
                    esc(!f ? 'Pick a format' : oneFile ? 'Combine into one ' + f.file : 'Convert to ' + f.short) + '</button>';
            return html;
        };
        var show = function (s) {
            if (d.closed) {
                clearInterval(poll);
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
            if (busy && !poll) {
                poll = setInterval(function () { api.get('Books/' + book.Id + '/Combine').then(show, function () {}); }, 2000);
            } else if (!busy && poll) {
                clearInterval(poll);
                poll = null;
                if (s.State === 'done') {
                    toast(oneFile ? 'Combined. Jellyfin will pick up the new file shortly.' : 'Converted. Jellyfin will pick up the change shortly.');
                }
            }
        };
        d.onClose = function () { clearInterval(poll); };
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
                    again.focus();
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
                confirmDialog({ title: title, text: text + (oneFile && allIn(f.id) ? '' : ' This can take a few minutes.'), confirmText: oneFile ? 'Combine' : 'Convert' }).then(function (ok) {
                    if (!ok) {
                        return;
                    }
                    act.disabled = true;
                    api.post('Books/' + book.Id + '/Combine', null, { OneFile: oneFile, Format: f.id }, true).then(show, function (r) {
                        // Jellyfin's ApiClient rejects with the response, which says why.
                        var why = r && typeof r.json === 'function' ? r.json().then(function (j) { return j && j.Message; }, function () { return null; }) : Promise.resolve(null);
                        why.then(function (message) {
                            toast(message || 'Could not start (is the book playing?)');
                            act.disabled = false;
                        });
                    });
                });
            } else if (act.getAttribute('data-act') === 'delete-originals') {
                confirmDialog({ title: L('Delete', 'Delete'), text: 'Delete the original files of "' + book.Title + '" for good?', confirmText: L('Delete', 'Delete'), danger: true }).then(function (ok) {
                    if (!ok) {
                        return;
                    }
                    api.del('Books/' + book.Id + '/Originals').then(function () {
                        toast('Original files deleted');
                        api.get('Books/' + book.Id + '/Combine').then(show);
                    }, function () { toast('Could not delete the original files'); });
                });
            }
        });
        api.get('Books/' + book.Id + '/Combine').then(show, function () {
            box.innerHTML = '<p class="fieldDescription">Could not load the files of this book.</p>';
        });
        return d;
    }

    // ------------------------------------------------------------------ Jellyfin's own detail pages

    // With "Open audiobooks in the plugin" off, Jellyfin's own pages stay; a book's page gets two more of its round
    // buttons: listen (resume) and chapters. Called on each route and DOM change (and each second, for a page shown
    // again by a class change), so they go in once the page's button bar is there, and again if it is drawn anew.
    var detailAsk = null; // {id, bar, book}: the page last asked about; book undefined while asking, null when not a book

    function detailButtons() {
        // With the plugin's pages on, a book's own page is the plugin's; only "Open in Jellyfin" shows Jellyfin's.
        if (!cfg || !cfg.ShowDetailButtons || (cfg.OpenLibrariesInBrowser && !/[?&]abpNative=1/.test(location.hash))) {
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
        var bar = visible('.itemDetailPage .mainDetailButtons');
        if (!bar) {
            return;
        }
        var ask = detailAsk;
        if (ask && ask.id === id && ask.bar === bar) {
            if (ask.book) {
                addDetailButtons(bar, id, ask.book); // nothing when they are there
            }
            return;
        }
        bar.querySelectorAll('.abp-detail-btn').forEach(function (n) { n.remove(); });
        ask = detailAsk = { id: id, bar: bar, book: undefined };
        // The book's card carries its progress, which is all the buttons need (no chapter list).
        resolveBook(normId(id)).then(function (book) {
            ask.book = book || null;
            if (book && detailAsk === ask) {
                addDetailButtons(bar, id, book);
            }
        });
    }

    function addDetailButtons(bar, id, book) {
        var bookId = book && book.Id;
        if (!bookId || !location.hash.includes(id) || bar.querySelector('.abp-detail-btn[data-for="' + id + '"]')) {
            return;
        }
        var label = isStarted(book) ? L('ButtonResume', 'Resume') + ' · ' + leftLabel(book) : 'Listen';
        var listen = el(detailButton('listen', 'headphones', label, 'abp-detail-btn abp-detail-primary'));
        var chap = el(detailButton('chapters', 'list', 'Chapters and bookmarks', 'abp-detail-btn'));
        listen.setAttribute('data-for', id);
        chap.setAttribute('data-for', id);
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

    function routeItemId(hash) {
        var details = /^#\/details\?(?:.*&)?id=([0-9a-fA-F-]{32,36})/i.exec(hash);
        if (details) {
            return normId(details[1]);
        }
        var parent = /[?&](?:parentId|topParentId)=([0-9a-fA-F-]{32,36})/i.exec(hash);
        return parent ? normId(parent[1]) : null;
    }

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
                cache[id] = false; // not in an audiobook library; a failed request is asked again next time
            }
            return false;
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
        if (/^#\/queue\b/i.test(hash)) {
            syncPlayerRoute();
            return;
        }
        if (!cfg.OpenLibrariesInBrowser || /[?&]abpNative=1/.test(hash)) {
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
        // Links from the settings page's health report: #/home?abpBook=<id>
        var linked = /[?&]abpBook=([0-9a-fA-F-]{32,36})/.exec(location.hash);
        if (linked) {
            location.replace(location.href.replace(/([?&])abpBook=[^&]*&?/, '$1').replace(/[?&]$/, ''));
            setTimeout(function () { openBook(normId(linked[1])); }, 300);
        }
        updateBar();
        if (isHome()) {
            // One page load reaches here several times (settings arriving, Jellyfin's viewshow): rows fetched in the
            // last 3 s with no change reported since are current.
            if (shelfStale || Date.now() - shelfAt > 3000) {
                shelfStale = false;
                refreshShelf();
            }
            // Jellyfin's later changes to the page (its sections arriving or rebuilt) are the page watcher's (boot).
            placeShelf();
        }
        if (detailAsk && !detailAsk.book) {
            detailAsk = null; // a page that wasn't a book's, or couldn't be asked about, is asked about again on a new visit
        }
        detailButtons();
    }

    // ------------------------------------------------------------------ sizes and styles from the settings

    // Card and text size from the plugin settings; 1 is Jellyfin's own size (Custom CSS can override the variables).
    function applySizes() {
        var root = document.documentElement;
        var card = cfg.CardScale > 0 ? cfg.CardScale : 1, text = cfg.TextScale > 0 ? cfg.TextScale : 1;
        root.style.setProperty('--abp-card-scale', String(card));
        root.style.setProperty('--abp-text-scale', String(text));
        root.classList.toggle('abp-card-scaled', Math.abs(card - 1) > 0.01);
        root.classList.toggle('abp-text-scaled', Math.abs(text - 1) > 0.01);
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

    // Jellyfin's own Continue Listening row lists individual chapter files; ours replaces it.
    function nativeRowsCss() {
        if (cfg.HideNativeContinueListening) {
            addStyle('abp-native-rows-css', '.homeSectionsContainer > .verticalSection:has(.itemsContainer[data-monitor="audioplayback,markplayed"]){display:none !important}');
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
        var wait = Math.max(2500 - (Date.now() - shelfStale), LIVE_GAP - (Date.now() - liveAt));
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
            shelfStale = shelfStale || Date.now();
            if (!liveTimer) {
                refreshStaleShelf();
            }
        });
    }

    // ------------------------------------------------------------------ start-up and boot

    // Someone else signed in without the page reloading (Jellyfin's sign out and in): nothing kept for the last user
    // may show, not the cached books, the rows, nor where their items lead.
    function forgetUser() {
        sleepPrefs = { loaded: false, timer: null, bedtime: null };
        resolveCache = {};
        resolvePending = {};
        detailCache = {};
        detailPending = {};
        locateCache = {};
        shelfBooks = {};
        earlyHome = null;
        shelfAt = 0;
        homeSections = null;
        Object.keys(shelves).forEach(function (key) {
            var sh = shelves[key];
            if (sh) {
                sh.innerHTML = '';
                sh.style.display = 'none';
            }
        });
    }

    function start() {
        var c = client();
        if (!c || !c.getCurrentUserId || !c.getCurrentUserId() || !c.accessToken || !c.accessToken()) {
            return false;
        }
        var uid = normId(c.getCurrentUserId());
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
            earlyHome = { at: Date.now(), promise: api.get('Home') };
            earlyHome.promise.catch(function () {});
        }
        api.get('Client/Config').then(function (conf) {
            configLoading = false;
            cfg = conf;
            store('homeRows', homeRowsOn(conf) ? '1' : '0');
            window.__audiobooksPlugin.version = conf.Version || window.__audiobooksPlugin.version;
            applySizes();
            nativeStopCss();
            nativeRowsCss();
            hookLiveUpdates();
            hookRemote();
            hookMediaSession();
            if (!watchEnvironment.done) {
                watchEnvironment.done = true;
                watchEnvironment();
                watchAudioElement();
            }
            takeOver();
            onRoute();
        }, function () {
            configLoading = false;
            userId = null; // retry later (plugin disabled or not logged in yet)
        });
        return true;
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

    function boot() {
        loadStyles();
        hookWebAudio();
        watchNavigation();
        // Jellyfin restores the session shortly after this script runs; start the moment it has, rather than at the
        // next run of the 1 s timer below (that wait put the rows up to a second behind Jellyfin's own).
        var tries = 0;
        var startSoon = setInterval(function () {
            if (start() || ++tries > 1200) {
                clearInterval(startSoon);
            }
        }, 50);
        window.addEventListener('popstate', function () {
            if (onLocation()) {
                setTimeout(onRoute, 50);
            }
            syncHistory();
        });
        window.addEventListener('hashchange', function () {
            start();
            if (onLocation()) {
                setTimeout(onRoute, 50);
            }
        });
        document.addEventListener('viewshow', function () { setTimeout(onRoute, 50); }, true);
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
            if ((e.key === 'Enter' || e.keyCode === 13) && t && t.classList && t.classList.contains('abp-row') && t.classList.contains('focusable')) {
                e.preventDefault();
                t.click();
            }
        });

        // The home page re-renders its sections; keep the rows in place.
        // DOM changes arrive in bursts (clocks, progress bars); check at most once per 50 ms. Rows waiting for the page
        // are the exception: they go up in the same change that brings Jellyfin's sections, so they show with Jellyfin's
        // own rows (the 50 ms wait, behind Jellyfin drawing its page, put them up to a quarter of a second after on a
        // phone). At most once per 50 ms too, in case something keeps taking them off again.
        var moQueued = false, placedAt = 0;
        var mo = new MutationObserver(function (records) {
            var waiting = Date.now() - placedAt > 50 && shelfWaiting(records);
            if (waiting) {
                placedAt = Date.now();
                placeShelf(waiting);
            }
            if (moQueued) {
                return;
            }
            moQueued = true;
            setTimeout(function () {
                moQueued = false;
                if (onLocation()) {
                    onRoute();
                }
                if (shelfMisplaced()) {
                    placeShelf();
                }
                if (cfg) {
                    watchFavorites();
                    detailButtons();
                }
                mobileStopButton();
                updateBar();
            }, 50);
        });
        mo.observe(document.body, { childList: true, subtree: true });

        setInterval(function () {
            if (!start()) {
                return;
            }
            if (cfg) {
                if (Date.now() - lastTickAt >= SAFETY_MS) {
                    tick(); // the safety net (see "when to look at the player")
                }
                hookAndroid();
                watchRemote();
                watchFavorites(); // tab switches only change classes, which the DOM observer doesn't see
                detailButtons();
                // Live updates keep the rows current; polling is the fallback for when the connection is down.
                if (isHome() && !document.hidden && Date.now() - shelfAt > (connectionOpen() ? 300000 : 60000)) {
                    refreshShelf();
                }
            }
        }, 1000);
    }

    if (document.readyState === 'loading') {
        document.addEventListener('DOMContentLoaded', boot);
    } else {
        boot();
    }
})();
