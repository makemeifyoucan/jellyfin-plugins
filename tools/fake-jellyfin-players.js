'use strict';
/*
 * Jellyfin's own players for the fake jellyfin-web (tools/fake-jellyfin.js), written from jellyfin-web 12.4, function by
 * function, for tests that need Jellyfin's players under the fake playbackManager (options.players):
 *
 *   makeHtmlAudioPlayer(window, deps, options): src/plugins/htmlAudioPlayer/plugin.js
 *
 * on the media helper's functions (src/components/htmlMediaHelper.js), on their element paths. Comments cite those files
 * at v12.4: A for the audio player, H for the helper. Each player runs on the page's media elements (the fake media of
 * installFakeMedia), takes the saved volume and the device profile from deps (makeDeps: appSettings, appHost), and sets
 * every timer through window.setTimeout, so the virtual clock drives a fade. 12.4 keeps the fade's timer and the list
 * of features in module variables, one of each for a page (A 16, A 603); a fake player keeps them itself, so that two
 * windows in one test share nothing. deps.appHost.supports is asked with 12.4's feature names (physicalvolumecontrol).
 * Of 12.4's browser object a player knows only tv (options.tv: no fade, A 47-51); every other test of it answers no.
 *
 * What a player is: a browser without hls.js (no window.MediaSource, iOS, Tizen or webOS: H 42-54), so a stream always
 * takes the element's own path, without the HEAD request 12.4 sends first where hls.js may play (A 63-88).
 * Absent, so that a test that goes on to use one fails at once: hls.js and its choice (A 53-88, A 177-198), audio
 * normalization (A 117-155, A 302-318), AirPlay (A 422-424, A 567-592), the audio session type (A 173-175), the CORS
 * credentials setting (A 201) and the default profile (A 12-14: deps.appHost always has getDeviceProfile). The helper's
 * three destroy functions (H 221-260), which find nothing to destroy without hls.js, flv.js or a cast player, are left
 * out, and so is every branch only those reach. supports() answers from 12.4's list: PlaybackRate when an audio
 * element's playbackRate is a number, and AirPlay only in Safari (A 605-618).
 */
const { eventsOf } = require('./fake-jellyfin');

// ---- the media helper (H), on its element paths

// The functions a player calls, bound to its page's deps and Events.
function mediaHelper(deps, Events) {
    const h = {};
    h.getSavedVolume = () => deps.appSettings.get('volume') || 1; // H 6-8
    h.saveVolume = value => { // H 10-14
        if (value) {
            deps.appSettings.set('volume', value);
        }
    };
    h.getCrossOriginValue = mediaSource => (mediaSource.IsRemote ? null : 'anonymous'); // H 16-22
    // H 112-119 (a video's custom track is C6's)
    h.onErrorInternal = (instance, type) => {
        if (instance.destroyCustomTrack) {
            instance.destroyCustomTrack(instance._mediaElement);
        }
        Events.trigger(instance, 'error', [{ type }]);
    };
    h.isValidDuration = duration => duration && !isNaN(duration) && duration !== Number.POSITIVE_INFINITY // H 121-126
        && duration !== Number.NEGATIVE_INFINITY;
    const setCurrentTimeIfNeeded = (element, seconds) => { // H 128-133
        if (Math.abs((element.currentTime || 0) - seconds) >= 1) {
            element.currentTime = seconds;
        }
    };
    h.seekOnPlaybackStart = (instance, element, ticks, onMediaReady) => { // H 135-168
        const seconds = (ticks || 0) / 10000000;
        if (!seconds) {
            return;
        }
        if (element.duration >= seconds) {
            setCurrentTimeIfNeeded(element, seconds);
            if (onMediaReady) onMediaReady();
            return;
        }
        const events = ['durationchange', 'loadeddata', 'play', 'loadedmetadata'];
        const onMediaChange = function () {
            if (element.currentTime === 0 && element.duration >= seconds) {
                setCurrentTimeIfNeeded(element, seconds);
                events.forEach(name => element.removeEventListener(name, onMediaChange));
                if (onMediaReady) onMediaReady();
            }
        };
        events.forEach(name => element.addEventListener(name, onMediaChange));
    };
    // H 170-186, without Windows' local files
    h.applySrc = (window, elem, src) => {
        elem.src = src;
        return window.Promise.resolve();
    };
    h.resetSrc = elem => { // H 188-192
        elem.src = '';
        elem.innerHTML = '';
        elem.removeAttribute('src');
    };
    // H 194-219: a refusal named NotAllowedError or AbortError is swallowed; the error handler is bound once play()
    // has settled either way
    h.playWithPromise = (window, elem, onErrorFn) => {
        try {
            return elem.play()
                .catch(e => {
                    const errorName = (e.name || '').toLowerCase();
                    if (errorName === 'notallowederror' || errorName === 'aborterror') {
                        return window.Promise.resolve();
                    }
                    return window.Promise.reject(e);
                })
                .then(() => {
                    elem.addEventListener('error', onErrorFn);
                    return window.Promise.resolve();
                });
        } catch (err) {
            return window.Promise.reject();
        }
    };
    // H 342-360, without the three destroy functions (H 347-349)
    h.onEndedInternal = (instance, elem, onErrorFn) => {
        elem.removeEventListener('error', onErrorFn);
        h.resetSrc(elem);
        Events.trigger(instance, 'stopped', [{ src: instance._currentSrc }]);
        instance._currentTime = null;
        instance._currentSrc = null;
        instance._currentPlayOptions = null;
    };
    h.getBufferedRanges = (instance, elem) => { // H 362-394
        const ranges = [];
        const seekable = elem.buffered || [];
        const offset = (instance._currentPlayOptions && instance._currentPlayOptions.transcodingOffsetTicks) || 0;
        for (let i = 0, length = seekable.length; i < length; i++) {
            let start = seekable.start(i);
            const end = seekable.end(i);
            if (!h.isValidDuration(start)) {
                start = 0;
            }
            if (!h.isValidDuration(end)) {
                continue;
            }
            ranges.push({ start: (start * 10000000) + offset, end: (end * 10000000) + offset });
        }
        return ranges;
    };
    return h;
}

// The element error codes a player handles (A 367-403, V 1193-1233): MEDIA_ERR_ABORTED and an unknown code are
// dropped; HLS decoding errors are hls.js's, absent here.
const ERROR_TYPES = { 2: 'NETWORK_ERROR', 3: 'MEDIA_DECODE_ERROR', 4: 'MEDIA_NOT_SUPPORTED' };

// ---- the audio player (A)

function makeHtmlAudioPlayer(window, deps, options) {
    const document = window.document;
    const Events = eventsOf(window);
    const h = mediaHelper(deps, Events);
    const tv = !!(options && options.tv);
    let fadeTimeout = null, supportedFeatures = null;

    // A 17-37: the volume down by 0.15 at once, and again every 100 ms until it is 0
    function fade(instance, elem, startingVolume) {
        instance._isFadingOut = true;
        const newVolume = Math.max(0, startingVolume - 0.15);
        elem.volume = newVolume;
        if (newVolume <= 0) {
            instance._isFadingOut = false;
            return window.Promise.resolve();
        }
        return new window.Promise((resolve, reject) => {
            cancelFadeTimeout();
            fadeTimeout = window.setTimeout(() => {
                fade(instance, elem, newVolume).then(resolve, reject);
            }, 100);
        });
    }
    function cancelFadeTimeout() { // A 39-45
        const timeout = fadeTimeout;
        if (timeout) {
            window.clearTimeout(timeout);
            fadeTimeout = null;
        }
    }
    const supportsFade = () => !tv; // A 47-51

    const self = {
        name: 'Html Audio Player', type: 'mediaplayer', id: 'htmlaudioplayer', // A 94-96
        priority: 1 // A 99
    };

    self.play = function (playOptions) { // A 101-109
        self._started = false;
        self._timeUpdated = false;
        self._currentTime = null;
        const elem = createMediaElement();
        return setCurrentSrc(elem, playOptions);
    };

    // A 111-213, the plain element path (A 198-212): no hls.js, no normalization, no audio session; the start
    // position as a #t= fragment (A 156-160)
    function setCurrentSrc(elem, playOptions) {
        unBindEvents(elem);
        bindEvents(elem);
        let val = playOptions.url;
        const seconds = (playOptions.playerStartPositionTicks || 0) / 10000000;
        if (seconds) {
            val += '#t=' + seconds;
        }
        self._currentPlayOptions = playOptions;
        const crossOrigin = h.getCrossOriginValue(playOptions.mediaSource);
        if (crossOrigin) {
            elem.crossOrigin = crossOrigin;
        }
        // enableHlsPlayer rejects where hls.js isn't used (A 63-66), so the plain path runs a turn later (A 176, A 198)
        return window.Promise.reject().then(null, () => {
            elem.autoplay = true;
            return h.applySrc(window, elem, val).then(() => {
                self._currentSrc = val;
                return h.playWithPromise(window, elem, onError);
            });
        });
    }

    function bindEvents(elem) { // A 215-223
        elem.addEventListener('timeupdate', onTimeUpdate);
        elem.addEventListener('ended', onEnded);
        elem.addEventListener('volumechange', onVolumeChange);
        elem.addEventListener('pause', onPause);
        elem.addEventListener('playing', onPlaying);
        elem.addEventListener('play', onPlay);
        elem.addEventListener('waiting', onWaiting);
    }
    function unBindEvents(elem) { // A 225-234
        elem.removeEventListener('timeupdate', onTimeUpdate);
        elem.removeEventListener('ended', onEnded);
        elem.removeEventListener('volumechange', onVolumeChange);
        elem.removeEventListener('pause', onPause);
        elem.removeEventListener('playing', onPlaying);
        elem.removeEventListener('play', onPlay);
        elem.removeEventListener('waiting', onWaiting);
        elem.removeEventListener('error', onError);
    }

    // A 236-268: stop(true) fades first, where fading is supported; a stop cancels a fade under way, which then never ends
    self.stop = function (destroyPlayer) {
        cancelFadeTimeout();
        const elem = self._mediaElement;
        const src = self._currentSrc;
        if (elem && src) {
            if (!destroyPlayer || !supportsFade()) {
                elem.pause();
                h.onEndedInternal(self, elem, onError);
                if (destroyPlayer) {
                    self.destroy();
                }
                return window.Promise.resolve();
            }
            const originalVolume = elem.volume;
            return fade(self, elem, elem.volume).then(() => {
                elem.pause();
                elem.volume = originalVolume;
                h.onEndedInternal(self, elem, onError);
                if (destroyPlayer) {
                    self.destroy();
                }
            });
        }
        return window.Promise.resolve();
    };

    // A 270-273: on a player that never played there is no element, and unBindEvents throws a TypeError
    self.destroy = function () {
        unBindEvents(self._mediaElement);
        h.resetSrc(self._mediaElement);
    };

    // A 275-300: the page's .mediaPlayerAudio, or a new hidden one; the saved volume set once, as the element is
    // taken, unless the device has physical volume control
    function createMediaElement() {
        let elem = self._mediaElement;
        if (elem) {
            return elem;
        }
        elem = document.querySelector('.mediaPlayerAudio');
        if (!elem) {
            elem = document.createElement('audio');
            elem.classList.add('mediaPlayerAudio');
            elem.classList.add('hide');
            document.body.appendChild(elem);
        }
        if (!deps.appHost.supports('physicalvolumecontrol')) {
            elem.volume = h.getSavedVolume();
        }
        self._mediaElement = elem;
        return elem;
    }

    // The handlers, A 320-403: while a fade runs, no timeupdate and no volumechange are passed on
    function onEnded() {
        h.onEndedInternal(self, this, onError);
    }
    function onTimeUpdate() {
        const time = this.currentTime;
        if (!self._isFadingOut) {
            self._currentTime = time;
            Events.trigger(self, 'timeupdate');
        }
    }
    function onVolumeChange() {
        if (!self._isFadingOut) {
            h.saveVolume(this.volume);
            Events.trigger(self, 'volumechange');
        }
    }
    function onPlaying(e) {
        if (!self._started) {
            self._started = true;
            this.removeAttribute('controls');
            h.seekOnPlaybackStart(self, e.target, self._currentPlayOptions.playerStartPositionTicks);
        }
        Events.trigger(self, 'playing');
    }
    function onPlay() {
        Events.trigger(self, 'unpause');
    }
    function onPause() {
        Events.trigger(self, 'pause');
    }
    function onWaiting() {
        Events.trigger(self, 'waiting');
    }
    function onError() {
        const type = ERROR_TYPES[this.error ? (this.error.code || 0) : 0];
        if (type) {
            h.onErrorInternal(self, type);
        }
    }

    // The small methods, A 406-420 and A 426-565
    self.currentSrc = () => self._currentSrc;
    self.canPlayMediaType = mediaType => (mediaType || '').toLowerCase() === 'audio';
    self.getDeviceProfile = item => deps.appHost.getDeviceProfile(item);
    self.currentTime = function (val) {
        const mediaElement = self._mediaElement;
        if (mediaElement) {
            if (val != null) {
                mediaElement.currentTime = val / 1000;
                return undefined;
            }
            const currentTime = self._currentTime;
            if (currentTime) {
                return currentTime * 1000;
            }
            return (mediaElement.currentTime || 0) * 1000;
        }
        return undefined;
    };
    self.duration = function () {
        const mediaElement = self._mediaElement;
        if (mediaElement && h.isValidDuration(mediaElement.duration)) {
            return mediaElement.duration * 1000;
        }
        return null;
    };
    self.seekable = function () {
        const mediaElement = self._mediaElement;
        if (!mediaElement) {
            return undefined;
        }
        const seekable = mediaElement.seekable;
        if (seekable && seekable.length) {
            let start = seekable.start(0), end = seekable.end(0);
            if (!h.isValidDuration(start)) {
                start = 0;
            }
            if (!h.isValidDuration(end)) {
                end = 0;
            }
            return (end - start) > 0;
        }
        return false;
    };
    self.getBufferedRanges = () => (self._mediaElement ? h.getBufferedRanges(self, self._mediaElement) : []);
    self.pause = () => {
        if (self._mediaElement) {
            self._mediaElement.pause();
        }
    };
    self.resume = () => self.unpause();
    self.unpause = () => {
        if (self._mediaElement) {
            self._mediaElement.play();
        }
    };
    self.paused = () => (self._mediaElement ? self._mediaElement.paused : false);
    self.setPlaybackRate = value => {
        if (self._mediaElement) {
            self._mediaElement.playbackRate = value;
        }
    };
    self.getPlaybackRate = () => (self._mediaElement ? self._mediaElement.playbackRate : null);
    self.setVolume = val => {
        if (self._mediaElement) {
            self._mediaElement.volume = Math.pow(val / 100, 3);
        }
    };
    self.getVolume = () => (self._mediaElement
        ? Math.min(Math.round(Math.pow(self._mediaElement.volume, 1 / 3) * 100), 100) : undefined);
    self.volumeUp = () => self.setVolume(Math.min(self.getVolume() + 2, 100));
    self.volumeDown = () => self.setVolume(Math.max(self.getVolume() - 2, 0));
    self.setMute = mute => {
        if (self._mediaElement) {
            self._mediaElement.muted = mute;
        }
    };
    self.isMuted = () => (self._mediaElement ? self._mediaElement.muted : false);
    // A 594-600, A 603, A 605-618: PlaybackRate when an audio element's playbackRate is a number; AirPlay is Safari's
    self.supports = feature => {
        if (!supportedFeatures) {
            supportedFeatures = typeof document.createElement('audio').playbackRate === 'number' ? ['PlaybackRate'] : [];
        }
        return supportedFeatures.indexOf(feature) !== -1;
    };
    return self;
}

module.exports = { makeHtmlAudioPlayer, mediaHelper };
