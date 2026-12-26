// ================================================================ fixture: the Chromecast world
'use strict';
const { settle, wait } = require('./run');
const { appliedCount, appliedDetails } = require('./checks');
const { UA } = require('./page');
const { jellyfinPlayback } = require('./playback');

// jellyfin-web 12.z's Chromecast player (plugins/chromecastPlayer/plugin.js), cut down to what the two cast fixes
// touch: CastPlayer holds the session (initializeCastPlayer, sessionListener, onSessionConnected,
// sessionUpdateListener, launchApp, sendMessage), ChromecastPlayer is the player playbackManager knows (tryPair, seek,
// currentTime, getPlayerStateInternal), and initializeChromecast announces it with 'chromecastloaded' before adding
// its own handlers. chrome.cast is the Android app's bridge (assets/native/chrome.cast.js and ChromecastConnection;
// the default), whose initialize hands the session it is connected to to the session listener again, as a new
// Session object, and whose messages reach only the newest one; or, with opts.app false, Chrome's cast library, which
// hands nothing back. The receiver (jellyfin-chromecast) reports playbackstart as it starts playing (after a pause
// too) and answers Identify with playbackstop while it has something (IdentifyHandler). playbackManager is the shared
// fake's (jellyfinPlayback), with the Chromecast player in its list beside Jellyfin's own: trySetActivePlayer pairs,
// Disconnect is setDefaultPlayerActive (the Chromecast doesn't list EndSession). The playing bar (nowPlayingBar.js) shows what the active player plays from its
// statechange and playbackstart, and goes on its playbackstop, as Remote Control closes. opts.jellyfin: a Jellyfin
// without the bug (rejoin: a reconnect taken as the same connection; noReinit: no setting up again on playbackstart;
// pair 'rejoins' or 'asks': tryPair taking the session back, or asking for a Chromecast, while one is connected).
// world.noChoice: the device list (requestSession) closes without a Chromecast picked. opts.before(window): as
// setup's.
const CAST_NS = 'urn:x-cast:com.connectsdk';
const EPISODE = { Id: 'ep1', Name: 'Episode 1', Type: 'Episode', MediaType: 'Video' };
const castWorld = async (fixes, opts = {}) => {
    const app = opts.app !== false, jf = opts.jellyfin || {};
    // the page's Events, the shared fake's
    const events = { on: (...args) => win.Events.on(...args), trigger: (...args) => win.Events.trigger(...args) };
    let win = null, pm = null, sessionCount = 0, currentResolve = null, currentReject = null;
    const c = { noChoice: false, sent: [], sessions: [], newest: null, requests: 0, initializes: 0, activations: 0, pairErrors: 0, bar: null, closed: 0, timeupdates: 0 };
    const receiver = {
        item: null, position: 0,
        // To the sender: the bridge hands it to its newest Session (Chrome's library has one a session).
        send(type, data) { const s = c.newest; setTimeout(() => s.listeners.forEach(fn => fn(CAST_NS, JSON.stringify({ type, data }))), 0); },
        state() { return { ItemId: this.item.Id, NowPlayingItem: this.item, PlayState: { PositionTicks: this.position * 1e7, VolumeLevel: 50 } }; },
        hear(m) {
            if (m.command === 'Identify' && this.item) { this.send('playbackstop', this.state()); }
            if (m.command === 'Seek') { this.position = m.options.position || 0; } // an unknown position arrives as null: 0:00
        },
        play(item) { this.item = item; this.send('playbackstart', this.state()); },
        progress(seconds) { this.position = seconds; this.send('playbackprogress', this.state()); }
    };
    class Session {
        constructor(id) {
            Object.assign(this, { sessionId: id, status: 'connected', media: [], receiver: { friendlyName: 'Living Room TV' }, listeners: [], updates: [] });
            c.sessions.push(this);
            c.newest = this;
        }
        addMessageListener(ns, fn) { if (ns === CAST_NS) { this.listeners.push(fn); } }
        addMediaListener() {}
        addUpdateListener(fn) { this.updates.push(fn); }
        sendMessage(ns, message, ok) { const m = JSON.parse(message); c.sent.push(m); receiver.hear(m); if (ok) { ok(); } }
    }
    const chromeCast = {
        isAvailable: true,
        SessionRequest: function (appId) { this.appId = appId; },
        ApiConfig: function (sessionRequest, sessionListener, receiverListener) { Object.assign(this, { sessionRequest, sessionListener, receiverListener }); },
        initialize(config, ok) {
            c.initializes++;
            setTimeout(() => {
                ok();
                config.receiverListener('available');
                // the app's SESSION_LISTENER, sent again while connected
                if (app && c.newest && c.newest.status === 'connected') { config.sessionListener(new Session(c.newest.sessionId)); }
            }, 0);
        },
        requestSession(ok, err) {
            c.requests++;
            setTimeout(() => (c.noChoice ? err({ code: 'cancel' }) : ok(new Session('s' + (++sessionCount)))), 0);
        }
    };
    const sendConnectionResult = isOk => {
        const resolve = currentResolve, reject = currentReject;
        currentResolve = currentReject = null;
        if (isOk) {
            if (resolve) { resolve(); }
        } else if (reject) {
            reject();
        } else {
            pm.removeActivePlayer('Google Cast');
        }
    };
    class CastPlayer {
        constructor() { Object.assign(this, { deviceState: 0, session: null, hasReceivers: false }); this.initializeCastPlayer(); }
        initializeCastPlayer() {
            const chrome = win.chrome;
            if (!chrome || !chrome.cast || !chrome.cast.isAvailable) { return; }
            Promise.resolve({ Configuration: { CastReceiverId: 'F007D354' } }).then(user => { // apiClient.getUser(userId)
                const config = new chrome.cast.ApiConfig(new chrome.cast.SessionRequest(user.Configuration.CastReceiverId), this.sessionListener.bind(this), this.receiverListener.bind(this));
                chrome.cast.initialize(config, () => { this.isInitialized = true; }, () => {});
            });
        }
        sessionListener(e) { this.session = e; if (this.session) { this.onSessionConnected(e); } }
        receiverListener(e) { this.hasReceivers = e === 'available'; }
        messageListener(ns, message) { message = JSON.parse(message); if (message.type) { events.trigger(this, message.type, [message.data]); } }
        sessionUpdateListener(isAlive) { if (!isAlive) { this.session = null; this.deviceState = 0; sendConnectionResult(false); } }
        launchApp() { win.chrome.cast.requestSession(this.onRequestSessionSuccess.bind(this), this.onLaunchError.bind(this)); }
        onRequestSessionSuccess(e) { this.onSessionConnected(e); }
        onSessionConnected(session) {
            const again = jf.rejoin && this.deviceState === 1 && this.connectedId === session.sessionId;
            this.session = session;
            this.deviceState = 1;
            this.connectedId = session.sessionId;
            session.addMessageListener(CAST_NS, this.messageListener.bind(this));
            session.addMediaListener(() => {});
            session.addUpdateListener(this.sessionUpdateListener.bind(this));
            if (again) { return; }
            events.trigger(this, 'connect');
            this.sendMessage({ options: {}, command: 'Identify' });
        }
        onLaunchError() { this.deviceState = 3; sendConnectionResult(false); }
        sendMessage(message) { return this.sendMessageInternal(Object.assign(message, { userId: 'u1', accessToken: 'token', serverAddress: 'http://srv' })); }
        sendMessageInternal(message) { this.session.sendMessage(CAST_NS, JSON.stringify(message), () => {}, () => {}); return Promise.resolve(); }
    }
    class ChromecastPlayer {
        constructor() { Object.assign(this, { name: 'Google Cast', id: 'chromecast', isLocalPlayer: false, lastPlayerData: {} }); }
        tryPair() {
            const castPlayer = this._castPlayer;
            if (jf.pair === 'rejoins' && castPlayer.deviceState === 1) { return Promise.resolve(); }
            if ((castPlayer.deviceState !== 1 || jf.pair === 'asks') && castPlayer.isInitialized) {
                return new Promise((resolve, reject) => { currentResolve = resolve; currentReject = reject; castPlayer.launchApp(); });
            }
            currentResolve = currentReject = null;
            return Promise.reject(new Error('tryPair failed'));
        }
        getCurrentTargetInfo() {
            const s = this._castPlayer.session;
            return { name: 'Google Cast', id: 'Google Cast', playerName: 'Google Cast', isLocalPlayer: false, deviceName: s && s.receiver ? s.receiver.friendlyName : null, deviceType: 'cast',
                supportedCommands: ['VolumeUp', 'VolumeDown', 'Mute', 'Unmute', 'ToggleMute', 'SetVolume', 'SetAudioStreamIndex', 'SetSubtitleStreamIndex', 'DisplayContent', 'SetRepeatMode'] };
        }
        getPlayerStateInternal(data) {
            const triggerStateChange = !!data && !this.lastPlayerData;
            data = data || this.lastPlayerData;
            this.lastPlayerData = data;
            if (triggerStateChange) { events.trigger(this, 'statechange', [data]); }
            return data;
        }
        seek(position) { this._castPlayer.sendMessage({ options: { position: parseInt(position, 10) / 10000000 }, command: 'Seek' }); }
        currentTime() { return ((this.lastPlayerData || {}).PlayState || {}).PositionTicks / 10000; }
    }
    const player = new ChromecastPlayer();
    const s = await jellyfinPlayback(fixes, {
        app, unseen: app, players: p => [p.audio, p.video, player],
        before: w => {
            win = w;
            Object.defineProperty(w.navigator, 'userAgent', { get: () => (app ? UA.webview : UA.chrome), configurable: true });
            w.chrome = { cast: chromeCast };
            if (opts.before) { opts.before(w); }
        },
        made: made => {
            pm = made;
            const setActivePlayer = pm.setActivePlayer;
            pm.setActivePlayer = function (p) { if (p !== 'localplayer') { c.activations++; } return setActivePlayer.apply(this, arguments); };
        }
    });
    if (app) { s.hand(); } // the app's NavigationPlugin, once its plugins have loaded
    events.on(pm, 'pairerror', () => { c.pairErrors++; });
    events.on(pm, 'playerchange', (e, p) => { if (!p) { c.bar = null; } });
    ['statechange', 'playbackstart'].forEach(type => events.on(player, type, (e, state) => {
        if (pm.getCurrentPlayer() === player && state && state.NowPlayingItem) { c.bar = state.NowPlayingItem.Name; }
    }));
    events.on(player, 'playbackstop', () => { if (pm.getCurrentPlayer() === player) { c.bar = null; c.closed++; } });
    events.on(player, 'timeupdate', () => { c.timeupdates++; });
    // initializeChromecast, once the cast library has loaded and a user is signed in
    player._castPlayer = new CastPlayer();
    s.doc.dispatchEvent(new s.w.CustomEvent('chromecastloaded', { detail: { player } }));
    events.on(player._castPlayer, 'connect', () => {
        if (currentResolve) { sendConnectionResult(true); } else { pm.setActivePlayer('Google Cast', player.getCurrentTargetInfo()); }
        player.lastPlayerData = null; // so that statechange fires
    });
    events.on(player._castPlayer, 'playbackstart', (e, data) => {
        if (!jf.noReinit) { player._castPlayer.initializeCastPlayer(); }
        events.trigger(player, 'playbackstart', [player.getPlayerStateInternal(data)]);
    });
    events.on(player._castPlayer, 'playbackstop', (e, data) => {
        events.trigger(player, 'playbackstop', [player.getPlayerStateInternal(data)]);
        const state = player.lastPlayerData.PlayState || {};
        player.lastPlayerData = { PlayState: { VolumeLevel: state.VolumeLevel || 0.5, IsMuted: state.IsMuted || false } };
    });
    events.on(player._castPlayer, 'playbackprogress', (e, data) => { events.trigger(player, 'timeupdate', [player.getPlayerStateInternal(data)]); });
    await wait(5);
    return Object.assign(s, {
        world: c, receiver, player, cast: player._castPlayer,
        pick: async () => { pm.trySetActivePlayer(player, player.getCurrentTargetInfo()); await wait(10); },
        // picked, then the episode plays on the Chromecast (its PLAYING sets the cast player up again)
        playing: async () => { await s.pick(); receiver.play(EPISODE); await wait(10); await settle(); },
        disconnect: () => pm.setDefaultPlayerActive(), // disconnectFromPlayer, for a player without EndSession
        // the cast stopped on the Chromecast: the session's update listeners hear it (the bridge's newest Session's)
        endOnTv: () => { c.newest.status = 'stopped'; c.newest.updates.forEach(fn => fn(false)); },
        identifies: () => c.sent.filter(m => m.command === 'Identify').length,
        seeks: () => c.sent.filter(m => m.command === 'Seek').map(m => m.options.position),
        count: fix => appliedCount(s.w, fix),
        details: fix => appliedDetails(s.w, fix)
    });
};

module.exports = { EPISODE, castWorld };
