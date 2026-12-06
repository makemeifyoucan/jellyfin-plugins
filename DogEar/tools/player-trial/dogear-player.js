/*
 * Trial: DogEar's own audio player inside jellyfin-web (not shipped; see live-trial.js beside it).
 *
 * jellyfin-web loads every name in config.json's plugin list from window, constructs it with its dependencies and
 * registers it (pluginManager.loadPlugin). A plugin of type 'mediaplayer' then becomes one of playbackManager's players
 * with all of its wiring (initMediaPlayer: timeupdate, pause, stopped...), the way the Android app adds ExoPlayer.
 * Players are tried by priority, lowest first: Jellyfin's own audio player is 1 ("let any players created by plugins
 * take priority"), so this one (0) plays what it says it can (canPlayItem): audiobook files.
 *
 * jellyfin-web still keeps the queue (one item per file), asks the server how to stream each file, reports progress,
 * draws the now-playing bar and handles remote control. What this player owns: the audio element, the time it reports
 * (so every report is right without guessing afterwards), and when a file ends (it can end one early, as played).
 *
 * window.__dogearTrial (set by the trial script): forceTranscode (no direct play), endAt { itemId, ticks } (end that
 * file there, as played to its end), off (play nothing: Jellyfin's own player takes over), log (what happened).
 */
(function () {
    'use strict';
    var TICKS = 10000000;

    window.DogEarPlayerTrial = function () {
        return Promise.resolve(function DogEarPlayer(deps) {
            var self = this;
            var events = deps.events;
            var appHost = deps.appHost;
            var trial = window.__dogearTrial = window.__dogearTrial || {};
            trial.log = trial.log || [];
            trial.player = self;
            trial.pm = deps.playbackManager;

            self.name = 'DogEar Player';
            self.type = 'mediaplayer';
            self.id = 'dogearplayer';
            self.priority = 0;
            self.isLocalPlayer = true;
            // Ask the server how to stream each file (PlaybackInfo) rather than use Audio/{id}/universal, which either
            // redirects to the file (from 0: needs a seek) or transcodes from the start position (needs an offset), and
            // jellyfin-web can't tell which: it labels both a transcode with no offset. With PlaybackInfo it knows.
            self.useServerPlaybackInfoForAudio = true;

            var el = null;
            var opts = null;          // the stream jellyfin-web asked for (its streamInfo)
            var offsetMs = 0;         // where jellyfin-web assumes the stream starts in the file (transcodingOffsetTicks)
            var absolute = false;     // the stream's own clock starts at the file's (some transcodes), not at 0
            var lastMs = null;        // the stream time last read: kept for the stop report (the element is emptied first)
            var finalMs = null;       // the stream time a file stopped at, until the next one plays (see stopped)
            var pendingSeek = 0;
            var ending = false;

            function log(what, extra) {
                trial.log.push({ at: Date.now(), what: what, extra: extra || null });
            }

            function fire(name, args) {
                events.trigger(self, name, args || []);
            }

            function runtimeTicks() {
                return (opts && ((opts.mediaSource && opts.mediaSource.RunTimeTicks) || (opts.item && opts.item.RunTimeTicks))) || 0;
            }

            // The position in the file, in ms.
            function filePositionMs() {
                if (!el || !opts) {
                    return 0;
                }
                var t = lastMs != null ? lastMs : el.currentTime * 1000;
                return absolute ? t : t + offsetMs;
            }

            function element() {
                if (el) {
                    return el;
                }
                el = document.createElement('audio');
                el.className = 'dogearPlayerAudio hide';
                el.preload = 'auto';
                document.body.appendChild(el);
                el.addEventListener('loadedmetadata', function () {
                    if (pendingSeek > 0) {
                        el.currentTime = pendingSeek;
                        pendingSeek = 0;
                    }
                });
                el.addEventListener('playing', function () {
                    // A transcode started at S reads from 0 (relative) or from S (absolute). Decide once, here.
                    if (offsetMs > 0 && !absolute && el.currentTime * 1000 > offsetMs - 2000) {
                        absolute = true;
                        log('absolute timestamps', { currentTime: el.currentTime, offsetMs: offsetMs });
                    }
                    fire('playing');
                });
                el.addEventListener('timeupdate', function () {
                    if (!opts || ending) {
                        return;
                    }
                    lastMs = el.currentTime * 1000;
                    var end = trial.endAt;
                    if (end && opts.item && end.itemId === opts.item.Id && filePositionMs() * 10000 >= end.ticks) {
                        finishFile('endAt');
                        return;
                    }
                    fire('timeupdate');
                });
                el.addEventListener('ended', function () {
                    if (opts && !ending) {
                        finishFile('ended');
                    }
                });
                el.addEventListener('pause', function () { fire('pause'); });
                el.addEventListener('play', function () { fire('unpause'); });
                el.addEventListener('waiting', function () { fire('waiting'); });
                el.addEventListener('volumechange', function () { fire('volumechange'); });
                el.addEventListener('error', function () {
                    var code = el.error ? el.error.code : 0;
                    if (!opts || code === 1 || !code) {
                        return; // aborted (a new source), or no source
                    }
                    log('error', { code: code });
                    fire('error', [{ type: code === 2 ? 'network' : code === 3 ? 'mediadecodeerror' : 'medianotsupported' }]);
                });
                return el;
            }

            // The file counts as played to its end: the stop report carries the file's length. Used at the element's
            // end (a VBR file can stop short of the length Jellyfin measured) and where DogEar ends a file early (skipped
            // end credits).
            function finishFile(why) {
                ending = true;
                var rt = runtimeTicks();
                if (rt > 0) {
                    lastMs = absolute ? rt / 10000 : rt / 10000 - offsetMs;
                }
                log('finish file', { why: why, item: opts && opts.item && opts.item.Id, reportedMs: filePositionMs() });
                el.pause();
                stopped();
            }

            // jellyfin-web reads currentTime() for the stop report in its 'stopped' handler, and again when it starts the
            // next file (playbackManager onPlaybackChanging reports the stop a second time): both get where it stopped.
            // Jellyfin's own player has emptied its element by then and the second report says 0.
            function stopped() {
                var src = el.src;
                finalMs = filePositionMs() - offsetMs;
                el.removeAttribute('src');
                el.load();
                fire('stopped', [{ src: src }]);
                opts = null;
                lastMs = null;
                ending = false;
            }

            self.canPlayMediaType = function (mediaType) {
                return (mediaType || '').toLowerCase() === 'audio';
            };

            self.canPlayItem = function (item) {
                return !trial.off && !!item && item.Type === 'AudioBook';
            };

            // Jellyfin's device profile, without HLS for audio: progressive streams play in a plain element (no hls.js),
            // and a seek in a transcode asks for a new stream from there (seekable() is false for them).
            self.getDeviceProfile = function (item, options) {
                return Promise.resolve(appHost.getDeviceProfile(item, options)).then(function (profile) {
                    var p = JSON.parse(JSON.stringify(profile));
                    p.TranscodingProfiles = (p.TranscodingProfiles || []).filter(function (t) {
                        return !(t.Type === 'Audio' && t.Protocol === 'hls');
                    });
                    if (trial.forceTranscode) {
                        p.DirectPlayProfiles = (p.DirectPlayProfiles || []).filter(function (d) { return d.Type !== 'Audio'; });
                    }
                    return p;
                });
            };

            self.play = function (options) {
                var a = element();
                opts = options;
                offsetMs = (options.transcodingOffsetTicks || 0) / 10000;
                absolute = false;
                lastMs = null;
                finalMs = null;
                ending = false;
                // Direct play starts the file at the position asked; a transcode already starts there.
                pendingSeek = options.playMethod === 'Transcode' ? 0 : (options.playerStartPositionTicks || 0) / TICKS;
                log('play', { item: options.item && options.item.Id, method: options.playMethod, url: options.url, offsetMs: offsetMs, start: pendingSeek });
                a.src = options.url;
                var p = a.play();
                return (p && p.then ? p : Promise.resolve()).catch(function (e) {
                    var name = ((e && e.name) || '').toLowerCase();
                    if (name === 'notallowederror' || name === 'aborterror') {
                        return undefined;
                    }
                    throw e;
                });
            };

            self.stop = function (destroyPlayer) {
                if (el && opts) {
                    el.pause();
                    stopped();
                }
                if (destroyPlayer) {
                    self.destroy();
                }
                return Promise.resolve();
            };

            self.destroy = function () {
                if (el) {
                    el.removeAttribute('src');
                    el.load();
                }
            };

            // In stream time: jellyfin-web adds transcodingOffsetTicks to it (playbackManager getCurrentTicks).
            self.currentTime = function (ms) {
                if (!el) {
                    return 0;
                }
                if (ms == null && !opts && finalMs != null) {
                    return finalMs;
                }
                if (ms != null) {
                    lastMs = null;
                    el.currentTime = (absolute ? ms + offsetMs : ms) / 1000;
                    return undefined;
                }
                return filePositionMs() - offsetMs;
            };

            self.duration = function () {
                var rt = runtimeTicks();
                if (rt > 0) {
                    return rt / 10000;
                }
                return el && isFinite(el.duration) ? el.duration * 1000 : null;
            };

            self.seekable = function () {
                return !!(el && opts && opts.playMethod !== 'Transcode' && el.seekable && el.seekable.length);
            };

            self.currentSrc = function () {
                return el ? el.src : null;
            };

            self.getBufferedRanges = function () {
                return [];
            };

            self.pause = function () {
                if (el) {
                    el.pause();
                }
            };

            self.unpause = function () {
                if (el) {
                    el.play();
                }
            };

            self.resume = self.unpause;

            self.paused = function () {
                return el ? el.paused : false;
            };

            self.setPlaybackRate = function (value) {
                if (el) {
                    el.playbackRate = value;
                }
            };

            self.getPlaybackRate = function () {
                return el ? el.playbackRate : null;
            };

            self.setVolume = function (val) {
                if (el) {
                    el.volume = Math.pow(val / 100, 3); // the curve Jellyfin's own player uses
                }
            };

            self.getVolume = function () {
                return el ? Math.min(Math.round(Math.pow(el.volume, 1 / 3) * 100), 100) : 100;
            };

            self.volumeUp = function () {
                self.setVolume(Math.min(self.getVolume() + 2, 100));
            };

            self.volumeDown = function () {
                self.setVolume(Math.max(self.getVolume() - 2, 0));
            };

            self.setMute = function (mute) {
                if (el) {
                    el.muted = mute;
                }
            };

            self.isMuted = function () {
                return el ? el.muted : false;
            };

            self.isAirPlayEnabled = function () {
                return false;
            };

            self.supports = function (feature) {
                return feature === 'PlaybackRate';
            };
        });
    };
})();
