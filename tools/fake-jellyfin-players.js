'use strict';
/*
 * Jellyfin's own players for the fake jellyfin-web (tools/fake-jellyfin.js), written from jellyfin-web 12.4, function by
 * function, for tests that need Jellyfin's players under the fake playbackManager (options.players):
 *
 *   makeHtmlAudioPlayer(window, deps, options): src/plugins/htmlAudioPlayer/plugin.js
 *   makeHtmlVideoPlayer(window, deps, options): src/plugins/htmlVideoPlayer/plugin.js
 *
 * on the media helper's functions (src/components/htmlMediaHelper.js), on their element paths. Comments cite those files
 * at v12.4: A for the audio player, V for the video player, H for the helper. Each player runs on the page's media
 * elements (the fake media of installFakeMedia), takes the saved volume and the device profile from deps (makeDeps:
 * appSettings, appHost), and sets every timer through window.setTimeout, so the virtual clock drives a fade. 12.4 keeps
 * the fade's timer and the list of features in module variables, one of each for a page (A 16, A 603); a fake player
 * keeps them itself, so that two windows in one test share nothing. deps.appHost.supports is asked with 12.4's feature
 * names (physicalvolumecontrol, htmlvideoautoplay). What 12.4's constructor or class fields set is the player's own
 * property; every other method is on the player's prototype, as on 12.4's class.
 *
 * What a player is: a desktop browser that isn't Safari, without hls.js (no window.MediaSource: H 42-54) unless a test
 * gives it one. Of 12.4's browser object a player knows only tv (options.tv: no fade, A 47-51); every other test of it
 * answers no. So a stream takes the element's own path, without the HEAD request 12.4 sends first where hls.js may play
 * (A 63-88), and the parts only other browsers reach behave as there: no audio session type (A 173-175), no Safari gain
 * (A 148-151).
 *
 * options.updateVideoUrl(streamInfo), the video player: what its play() waits on between having its element and giving it
 * a source (V 519), a promise the test settles, so that a stop or the next item's play can land inside. In 12.4 it is a
 * request on iOS and macOS for a live HLS transcode (V 475-496), which leaves streamInfo.url the playlist it fetched
 * (V 491) and lets the play go on when it fails. Without the option the wait is a turn, as everywhere else.
 *
 * options.hls (tools/fake-hls.js's makeHls(window)), both players: a browser with window.MediaSource that plays no HLS
 * itself (H 58-77: Firefox, Chrome before 141), where hls.js plays an HLS stream. The class is loaded a timer later, as
 * the page imports it (A 53-61, V 122-130). The video player gives hls.js a stream whose media source is HLS
 * (V 647-648). The audio player gives it one whose address has .m3u8 in it; for any other address it first sends a HEAD
 * request for the content type (A 63-88), and only then sets the element's source: options.head(url), a promise of the
 * type (a rejection: the request failed), by default 'audio/mpeg' a timer later. Until it answers the player has its
 * element but no source, and stop() finds nothing to stop. hls.js's errors are handled as 12.4 does (H 270-336).
 * The audio player's normalization runs as 12.4's (A 117-155, A 302-318), by
 * options.normalization ('TrackGain' by default, as userSettings; 'AlbumGain'; 'Off'). The CORS credentials setting is
 * off (A 201, V 654: config.json's includeCorsCredentials), and deps.appHost always has getDeviceProfile, so the
 * default profile (A 12-14, V 1940) is never reached. The helper's destroyFlvPlayer and destroyCastPlayer (H 221-260),
 * which find nothing to destroy without flv.js or a cast player, are left out. Methods left out are absent, so that a test
 * that calls one fails at once: AirPlay's (A 422-424, A 567-592) and those listed below. supports() answers from 12.4's
 * list: PlaybackRate when an audio element's playbackRate is a number, and AirPlay only in Safari (A 605-618).
 *
 * The video player's tracks: canSetAudioStreamIndex, setAudioStreamIndex, setSubtitleStreamIndex and
 * setSecondarySubtitleStreamIndex, by 12.4's rules but with nothing shown (V 668-674, 877-934, 2016-2023): the element
 * has audioTracks only where a test gives it some, as in browsers. The tracks a play starts with (V 1076-1096) aren't set.
 *
 * The video player leaves out subtitles' display, aspect ratio, picture in picture, brightness and AirPlay (absent
 * methods); the browser's fullscreen mode, the zoom animation, the stylesheet import, the loading indicator, the
 * backdrop transparency, the click and double-click handlers and the OSD page (calls dropped); and the check for a
 * video without a picture (ensureValidVideo, V 1148-1162), which on the fake element (no picture size) would report
 * every video whose source has a run time. A direct play of an FLV, which 12.4 gives flv.js (V 649-650), is refused:
 * the play rejects. Its supports() answers PlaybackRate, SetBrightness, SetAspectRatio and SecondarySubtitles
 * (V 1946-1976); the last three name parts that are absent.
 */
const { eventsOf } = require('./fake-jellyfin');
const { takesVideoAudio } = require('./fake-jellyfin-streams');

// ---- the media helper (H), on its element paths

// The functions a player calls, bound to its page's deps and Events.
function mediaHelper(window, deps, Events, Hls) {
    const h = {};
    h.getSavedVolume = () => deps.appSettings.get('volume') || 1; // H 6-8
    h.saveVolume = value => { // H 10-14
        if (value) {
            deps.appSettings.set('volume', value);
        }
    };
    h.getCrossOriginValue = mediaSource => (mediaSource.IsRemote ? null : 'anonymous'); // H 16-22
    // H 112-119, without its destroyCustomTrack call: neither fake player has a custom track to destroy
    h.onErrorInternal = (instance, type) => {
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
    h.applySrc = (elem, src) => {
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
    h.playWithPromise = (elem, onErrorFn) => {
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
    // H 342-360, without destroyFlvPlayer and destroyCastPlayer (H 348-349)
    h.onEndedInternal = (instance, elem, onErrorFn) => {
        elem.removeEventListener('error', onErrorFn);
        h.resetSrc(elem);
        h.destroyHls(instance);
        Events.trigger(instance, 'stopped', [{ src: instance._currentSrc }]);
        instance._currentTime = null;
        instance._currentSrc = null;
        instance._currentPlayOptions = null;
    };
    h.destroyHls = instance => { // destroyHlsPlayer, H 234-245
        const hls = instance._hlsPlayer;
        if (hls) {
            hls.destroy();
            instance._hlsPlayer = null;
        }
    };
    // requireHlsPlayer (A 53-61, V 122-130), then new Hls, loadSource and attachMedia (A 179-196, V 554-585): the player
    // has its source as soon as hls.js has it (setSrc). The promise settles as bindEventsToHlsPlayer has it (H 262-339).
    h.playWithHls = (instance, elem, url, config, onErrorFn, setSrc) => new window.Promise((resolve, reject) => {
        window.setTimeout(() => {
            window.Hls = Hls;
            // the CORS credentials setting, a turn later
            window.Promise.resolve(false).then(() => {
                const hls = new Hls(config);
                hls.loadSource(url);
                hls.attachMedia(elem);
                bindHls(instance, hls, elem, onErrorFn, resolve, reject);
                instance._hlsPlayer = hls;
                setSrc();
            });
        }, 0);
    });
    function bindHls(instance, hls, elem, onErrorFn, resolve, reject) { // H 262-339
        // The first error is the play's rejection, the next ones are the player's 'error'. As in 12.4 that holds once the
        // play has begun too, where the first is lost: a promise that has resolved is rejected.
        const failed = (type, given) => {
            if (reject) {
                reject(given);
                reject = null;
            } else {
                h.onErrorInternal(instance, type);
            }
        };
        hls.on(Hls.Events.MANIFEST_PARSED, () => {
            h.playWithPromise(elem, onErrorFn).then(resolve, () => {
                if (reject) {
                    reject();
                    reject = null;
                }
            });
        });
        hls.on(Hls.Events.ERROR, (event, data) => {
            const code = data.response && data.response.code, network = data.type === Hls.ErrorTypes.NETWORK_ERROR;
            if (network && code >= 400) {
                hls.destroy();
                failed('SERVER_ERROR', 'SERVER_ERROR');
            } else if (!data.fatal) {
                return;
            } else if (network && code === 0) {
                hls.destroy();
                failed('NETWORK_ERROR', 'NETWORK_ERROR');
            } else if (network) {
                hls.startLoad();
            } else if (data.type === Hls.ErrorTypes.MEDIA_ERROR) {
                h.recoverHls(instance, reject);
                reject = null;
            } else {
                hls.destroy();
                failed('FATAL_HLS_ERROR');
            }
        });
    }
    // handleHlsJsMediaError (H 73-110): a recovery, then one with the audio codec swapped, each at most every 3 s (the
    // times are a page's in 12.4, a player's here), then the error.
    let recovered = null, swapped = null;
    h.recoverHls = (instance, reject) => {
        const hls = instance._hlsPlayer;
        if (!hls) {
            return;
        }
        const now = window.performance.now();
        if (!recovered || now - recovered > 3000) {
            recovered = now;
            hls.recoverMediaError();
        } else if (!swapped || now - swapped > 3000) {
            swapped = now;
            hls.swapAudioCodec();
            hls.recoverMediaError();
        } else if (reject) {
            reject();
        } else {
            h.onErrorInternal(instance, 'FATAL_HLS_ERROR');
        }
    };
    // what a player does with its element's 'error'
    h.elementError = (instance, elem) => {
        const code = elem.error ? (elem.error.code || 0) : 0;
        if (code === 3 && instance._hlsPlayer) {
            h.recoverHls(instance);
        } else if (ERROR_TYPES[code]) {
            h.onErrorInternal(instance, ERROR_TYPES[code]);
        }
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
// dropped; a decoding error with hls.js is its to recover from.
const ERROR_TYPES = { 2: 'NETWORK_ERROR', 3: 'MEDIA_DECODE_ERROR', 4: 'MEDIA_NOT_SUPPORTED' };

// ---- the audio player (A)

function makeHtmlAudioPlayer(window, deps, options) {
    options = options || {};
    const document = window.document;
    const Events = eventsOf(window);
    const h = mediaHelper(window, deps, Events, options.hls);
    const tv = !!options.tv;
    // userSettings.selectAudioNormalization() (userSettings.js 218-224): 'TrackGain' by default, 'AlbumGain' or 'Off'
    const normalization = options.normalization || 'TrackGain';
    const Hls = options.hls;
    const head = options.head || (() => new window.Promise(resolve => window.setTimeout(() => resolve('audio/mpeg'), 0)));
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

    // own: the fields, play, stop, destroy (A 91-273); the class's methods (A 406-618) on proto
    const proto = {};
    const self = Object.assign(Object.create(proto), {
        name: 'Html Audio Player', type: 'mediaplayer', id: 'htmlaudioplayer', // A 94-96
        priority: 1 // A 99
    });

    self.play = function (playOptions) { // A 101-109
        self._started = false;
        self._timeUpdated = false;
        self._currentTime = null;
        const elem = createMediaElement();
        return setCurrentSrc(elem, playOptions);
    };

    // A 111-213, the plain element path (A 198-212): no hls.js, no audio session; the start position as a #t=
    // fragment (A 156-160)
    function setCurrentSrc(elem, playOptions) {
        unBindEvents(elem);
        bindEvents(elem);
        let val = playOptions.url;
        // A 117-155: a turn later (userSettings' import); the gain node once, on installFakeMedia's AudioContext
        window.Promise.resolve().then(() => {
            let normalizationGain;
            if (normalization === 'TrackGain') {
                normalizationGain = playOptions.item.NormalizationGain ?? playOptions.mediaSource.albumNormalizationGain;
            } else if (normalization === 'AlbumGain') {
                normalizationGain = playOptions.mediaSource.albumNormalizationGain ?? playOptions.item.NormalizationGain;
            } else {
                return;
            }
            if (!self.gainNode) {
                addGainElement(elem);
                if (!self.gainNode) {
                    return;
                }
            }
            self.normalizationGain = normalizationGain ? Math.pow(10, normalizationGain / 20) : 1;
            self.gainNode.gain.value = self.normalizationGain;
        }).catch(() => {});
        const seconds = (playOptions.playerStartPositionTicks || 0) / 10000000;
        if (seconds) {
            val += '#t=' + seconds;
        }
        h.destroyHls(self); // A 163
        self._currentPlayOptions = playOptions;
        const crossOrigin = h.getCrossOriginValue(playOptions.mediaSource);
        if (crossOrigin) {
            elem.crossOrigin = crossOrigin;
        }
        // where hls.js isn't used (A 63-66) the plain path runs a turn later (A 176, A 198)
        return playsHls(val).then(() => h.playWithHls(self, elem, val, {}, onError, () => { self._currentSrc = val; }), () => {
            elem.autoplay = true;
            // A 201: the CORS credentials setting is off, read a turn later (webSettings.js getIncludeCorsCredentials)
            return window.Promise.resolve(false).then(() => h.applySrc(elem, val)).then(() => {
                self._currentSrc = val;
                return h.playWithPromise(elem, onError);
            });
        });
    }

    // enableHlsPlayer (A 63-88): resolves for hls.js, rejects for the element
    function playsHls(url) {
        if (!Hls) {
            return window.Promise.reject();
        }
        if (url.indexOf('.m3u8') !== -1) {
            return window.Promise.resolve();
        }
        return window.Promise.resolve().then(() => head(url)).then(type => {
            if (!['application/vnd.apple.mpegurl', 'application/x-mpegurl'].includes((type || '').toLowerCase())) {
                throw new Error('not HLS');
            }
        });
    }

    function addGainElement(elem) { // A 302-318: a failure leaves the player without a gain node
        try {
            const audioCtx = new window.AudioContext();
            const source = audioCtx.createMediaElementSource(elem);
            const gainNode = audioCtx.createGain();
            source.connect(gainNode);
            gainNode.connect(audioCtx.destination);
            self.gainNode = gainNode;
        } catch (e) {
            // 12.4 logs it and goes on
        }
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
        h.elementError(self, this);
    }

    // The small methods, A 406-420 and A 426-565
    proto.currentSrc = () => self._currentSrc;
    proto.canPlayMediaType = mediaType => (mediaType || '').toLowerCase() === 'audio';
    proto.getDeviceProfile = item => deps.appHost.getDeviceProfile(item);
    proto.currentTime = function (val) {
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
    proto.duration = function () {
        const mediaElement = self._mediaElement;
        if (mediaElement && h.isValidDuration(mediaElement.duration)) {
            return mediaElement.duration * 1000;
        }
        return null;
    };
    proto.seekable = function () {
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
    proto.getBufferedRanges = () => (self._mediaElement ? h.getBufferedRanges(self, self._mediaElement) : []);
    proto.pause = () => {
        if (self._mediaElement) {
            self._mediaElement.pause();
        }
    };
    proto.resume = () => self.unpause();
    proto.unpause = () => {
        if (self._mediaElement) {
            self._mediaElement.play();
        }
    };
    proto.paused = () => (self._mediaElement ? self._mediaElement.paused : false);
    proto.setPlaybackRate = value => {
        if (self._mediaElement) {
            self._mediaElement.playbackRate = value;
        }
    };
    proto.getPlaybackRate = () => (self._mediaElement ? self._mediaElement.playbackRate : null);
    proto.setVolume = val => {
        if (self._mediaElement) {
            self._mediaElement.volume = Math.pow(val / 100, 3);
        }
    };
    proto.getVolume = () => (self._mediaElement
        ? Math.min(Math.round(Math.pow(self._mediaElement.volume, 1 / 3) * 100), 100) : undefined);
    proto.volumeUp = () => self.setVolume(Math.min(self.getVolume() + 2, 100));
    proto.volumeDown = () => self.setVolume(Math.max(self.getVolume() - 2, 0));
    proto.setMute = mute => {
        if (self._mediaElement) {
            self._mediaElement.muted = mute;
        }
    };
    proto.isMuted = () => (self._mediaElement ? self._mediaElement.muted : false);
    // A 594-600, A 603, A 605-618: PlaybackRate when an audio element's playbackRate is a number; AirPlay is Safari's
    proto.supports = feature => {
        if (!supportedFeatures) {
            supportedFeatures = typeof document.createElement('audio').playbackRate === 'number' ? ['PlaybackRate'] : [];
        }
        return supportedFeatures.indexOf(feature) !== -1;
    };
    return self;
}

// ---- the video player (V)

// V's browser tests answer no (no Safari, no webOS, no CSS animation, no fullscreen API): a fullscreen play adds
// videoPlayerContainer-onTop and hide-scroll and nothing else.
function makeHtmlVideoPlayer(window, deps, options) {
    options = options || {};
    const document = window.document;
    const Events = eventsOf(window);
    const h = mediaHelper(window, deps, Events, options.hls);
    // V 323, V 335 and the other private fields: variables here, never on the player
    let mediaElement = null, videoDialog = null, currentSrc = null, started = false, currentTime = null;
    let supportedFeatures = null, lastProfile = null;
    const Hls = options.hls;

    // own: the fields and the handlers (V 241-255, V 1012-1233); every method, play, stop and destroy too, on proto
    const proto = {};
    const self = Object.assign(Object.create(proto), {
        name: 'Html Video Player', type: 'mediaplayer', id: 'htmlvideoplayer', // V 379, V 241, V 245
        priority: 1, // V 251
        isFetching: false // V 255
    });

    proto.currentSrc = () => currentSrc; // V 383-385

    // V 502-521: no subtitles or aspect ratio. updateVideoUrl (V 519): options.updateVideoUrl, else a turn, as off iOS
    // and macOS (V 475, V 498).
    const updateVideoUrl = options.updateVideoUrl || (() => window.Promise.resolve());
    proto.play = function (playOptions) {
        started = false;
        currentTime = null;
        return createMediaElement(playOptions).then(elem => {
            const goOn = () => setCurrentSrc(elem, playOptions);
            return updateVideoUrl(playOptions).then(goOn, goOn); // V 492-496: a failed request is only logged
        });
    };

    // V 593-666: hls.js (V 552-588) or the plain element path (V 651-665); no tracks or CORS credentials setting; flv.js
    // refused
    function setCurrentSrc(elem, playOptions) {
        elem.removeEventListener('error', onError);
        let val = playOptions.url;
        const seconds = (playOptions.playerStartPositionTicks || 0) / 10000000; // V 600-602
        if (seconds) {
            val += '#t=' + seconds;
        }
        h.destroyHls(self); // V 605
        self._currentPlayOptions = playOptions;
        const crossOrigin = h.getCrossOriginValue(playOptions.mediaSource);
        if (crossOrigin) {
            elem.crossOrigin = crossOrigin;
        }
        // isHls (utils/mediaSource.ts)
        if (Hls && [playOptions.mediaSource.TranscodingSubProtocol, playOptions.mediaSource.Container].some(v => (v || '').toUpperCase() === 'HLS')) {
            return h.playWithHls(self, elem, val, { startPosition: seconds }, onError, () => { currentSrc = val; });
        }
        if (playOptions.playMethod !== 'Transcode' && (playOptions.mediaSource.Container || '').toUpperCase() === 'FLV') {
            return window.Promise.reject(new Error('flv.js is not modelled (V 649-650)'));
        }
        elem.autoplay = true;
        // V 654: the CORS credentials setting is off, read a turn later (webSettings.js getIncludeCorsCredentials)
        return window.Promise.resolve(false).then(() => h.applySrc(elem, val)).then(() => {
            currentSrc = val;
            return h.playWithPromise(elem, onError);
        });
    }

    // V 942-961: the helper's ended function runs whenever there is an element, with a source or not, and leaves
    // currentSrc as it was (it clears _currentSrc, which this player doesn't read)
    proto.stop = function (destroyPlayer) {
        const elem = mediaElement;
        if (elem) {
            if (currentSrc) {
                elem.pause();
            }
            h.onEndedInternal(self, elem, onError);
        }
        if (destroyPlayer) {
            self.destroy();
        }
        return window.Promise.resolve();
    };

    // V 963-1006: the element and its container leave the page
    proto.destroy = function () {
        h.destroyHls(self); // V 966
        document.body.classList.remove('hide-scroll');
        const videoElement = mediaElement;
        if (videoElement) {
            mediaElement = null;
            videoElement.removeEventListener('timeupdate', onTimeUpdate);
            videoElement.removeEventListener('ended', onEnded);
            videoElement.removeEventListener('volumechange', onVolumeChange);
            videoElement.removeEventListener('pause', onPause);
            videoElement.removeEventListener('playing', onPlaying);
            videoElement.removeEventListener('play', onPlay);
            videoElement.removeEventListener('waiting', onWaiting);
            videoElement.removeEventListener('error', onError);
            h.resetSrc(videoElement);
            videoElement.parentNode.removeChild(videoElement);
        }
        const dlg = videoDialog;
        if (dlg) {
            videoDialog = null;
            dlg.parentNode.removeChild(dlg);
        }
    };

    // V 1802-1902: the page's .videoPlayerContainer again, or a new one as the body's first child, made a turn later
    // (in the then of a resolved promise, where 12.4 imports a stylesheet first: V 1806)
    function createMediaElement(playOptions) {
        const dlg = document.querySelector('.videoPlayerContainer');
        if (!dlg) {
            return window.Promise.resolve().then(() => {
                const playerDlg = document.createElement('div');
                playerDlg.setAttribute('dir', 'ltr');
                playerDlg.classList.add('videoPlayerContainer');
                if (playOptions.fullscreen) {
                    playerDlg.classList.add('videoPlayerContainer-onTop');
                }
                // V 1819-1827: full controls until playback starts where the device can't autoplay
                playerDlg.innerHTML = deps.appHost.supports('htmlvideoautoplay')
                    ? '<video class="htmlvideoplayer" preload="metadata" autoplay="autoplay" webkit-playsinline playsinline></video>'
                    : '<video class="htmlvideoplayer" preload="metadata" autoplay="autoplay" controls="controls" webkit-playsinline playsinline></video>';
                const videoElement = playerDlg.querySelector('video');
                if (!deps.appHost.supports('physicalvolumecontrol')) {
                    videoElement.volume = h.getSavedVolume();
                }
                videoElement.addEventListener('timeupdate', onTimeUpdate);
                videoElement.addEventListener('ended', onEnded);
                videoElement.addEventListener('volumechange', onVolumeChange);
                videoElement.addEventListener('pause', onPause);
                videoElement.addEventListener('playing', onPlaying);
                videoElement.addEventListener('play', onPlay);
                videoElement.addEventListener('waiting', onWaiting);
                document.body.insertBefore(playerDlg, document.body.firstChild);
                videoDialog = playerDlg;
                mediaElement = videoElement;
                if (playOptions.fullscreen) {
                    document.body.classList.add('hide-scroll');
                }
                return videoElement;
            });
        }
        if (playOptions.fullscreen) {
            document.body.classList.add('hide-scroll');
        }
        return window.Promise.resolve(dlg.querySelector('video'));
    }

    // The handlers, V 1012-1233: no tracks, subtitles or picture check (ensureValidVideo); the OSD page isn't
    // modelled, so a fullscreen play's first playing takes videoPlayerContainer-onTop off at once (V 1126-1133)
    function onEnded(e) {
        h.onEndedInternal(self, e.target, onError);
    }
    function onTimeUpdate(e) {
        currentTime = e.target.currentTime;
        Events.trigger(self, 'timeupdate');
    }
    function onVolumeChange(e) {
        h.saveVolume(e.target.volume);
        Events.trigger(self, 'volumechange');
    }
    function onPlaying(e) {
        if (!started) {
            started = true;
            e.target.removeAttribute('controls');
            h.seekOnPlaybackStart(self, e.target, self._currentPlayOptions.playerStartPositionTicks);
            videoDialog.classList.remove('videoPlayerContainer-onTop');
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
    function onError(e) {
        h.elementError(self, e.target);
    }

    Object.assign(self, { onEnded, onTimeUpdate, onVolumeChange, onPlaying, onPlay, onPause, onWaiting, onError });

    // The tracks. The subtitles' two setters (V 668-674) read the media source of the play first (setCurrentTrackElement,
    // V 1741-1744): with nothing loaded they throw. What they show isn't modelled.
    proto.setSubtitleStreamIndex = () => { void self._currentPlayOptions.mediaSource.MediaStreams.length; };
    proto.setSecondarySubtitleStreamIndex = () => { void self._currentPlayOptions.mediaSource.MediaStreams.length; };
    proto.canSetAudioStreamIndex = () => !!(mediaElement && mediaElement.audioTracks); // V 2016-2023
    // V 896-934: with two audio streams the element may play, the one given is the only one enabled.
    proto.setAudioStreamIndex = function (index) {
        const source = self._currentPlayOptions.mediaSource;
        // getSupportedAudioStreams (V 859-894): those that the last device profile the player gave takes
        const streams = source.MediaStreams.filter(s => s.Type === 'Audio'
            && (!s.Codec || !lastProfile || takesVideoAudio(lastProfile, source.Container, s.Codec)));
        if (streams.length < 2) {
            return;
        }
        // an index that is none of them: 12.4's loop ends on the last
        const found = streams.findIndex(s => s.Index === index), at = found === -1 ? streams.length - 1 : found;
        Array.from((mediaElement && mediaElement.audioTracks) || []).forEach((track, i) => { track.enabled = i === at; });
    };

    // The small methods, V 1907-2310
    proto.canPlayMediaType = mediaType => (mediaType || '').toLowerCase() === 'video';
    proto.supportsPlayMethod = (playMethod, item) => (deps.appHost.supportsPlayMethod
        ? deps.appHost.supportsPlayMethod(playMethod, item) : true);
    proto.getDeviceProfile = (item, options) => deps.appHost.getDeviceProfile(item, options).then(profile => {
        lastProfile = profile;
        return profile;
    });
    // V 1946-1976: no picture in picture or AirPlay here (no Safari, and jsdom has none of what V 1950-1959 looks for)
    proto.supports = feature => {
        if (!supportedFeatures) {
            supportedFeatures = typeof document.createElement('video').playbackRate === 'number' ? ['PlaybackRate'] : [];
            supportedFeatures.push('SetBrightness', 'SetAspectRatio', 'SecondarySubtitles');
        }
        return supportedFeatures.indexOf(feature) !== -1;
    };
    proto.currentTime = function (val) {
        if (mediaElement) {
            if (val != null) {
                mediaElement.currentTime = val / 1000;
                return undefined;
            }
            if (currentTime) {
                return currentTime * 1000;
            }
            return (mediaElement.currentTime || 0) * 1000;
        }
        return undefined;
    };
    proto.duration = function () {
        if (mediaElement && h.isValidDuration(mediaElement.duration)) {
            return mediaElement.duration * 1000;
        }
        return null;
    };
    proto.seekable = function () {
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
    proto.pause = () => {
        if (mediaElement) {
            mediaElement.pause();
        }
    };
    proto.resume = () => self.unpause();
    proto.unpause = () => {
        if (mediaElement) {
            mediaElement.play();
        }
    };
    proto.paused = () => (mediaElement ? mediaElement.paused : false);
    proto.setPlaybackRate = value => {
        if (mediaElement) {
            mediaElement.playbackRate = value;
        }
    };
    proto.getPlaybackRate = () => (mediaElement ? mediaElement.playbackRate : null);
    proto.getSupportedPlaybackRates = () => [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2, 2.5, 3, 3.5, 4] // V 2186-2221
        .map(id => ({ name: (id === 4 ? '4.0' : String(id)) + 'x', id }));
    proto.setVolume = val => {
        if (mediaElement) {
            mediaElement.volume = Math.pow(val / 100, 3);
        }
    };
    proto.getVolume = () => (mediaElement
        ? Math.min(Math.round(Math.pow(mediaElement.volume, 1 / 3) * 100), 100) : undefined);
    proto.volumeUp = () => self.setVolume(Math.min(self.getVolume() + 2, 100));
    proto.volumeDown = () => self.setVolume(Math.max(self.getVolume() - 2, 0));
    proto.setMute = mute => {
        if (mediaElement) {
            mediaElement.muted = mute;
        }
    };
    proto.isMuted = () => (mediaElement ? mediaElement.muted : false);
    proto.getBufferedRanges = () => (mediaElement ? h.getBufferedRanges(self, mediaElement) : []); // V 2305-2310
    return self;
}

module.exports = { makeHtmlAudioPlayer, makeHtmlVideoPlayer };
