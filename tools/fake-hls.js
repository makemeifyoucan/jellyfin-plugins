'use strict';
/*
 * A stand-in for hls.js, for Jellyfin's own players in a browser with window.MediaSource (tools/fake-jellyfin-players.js,
 * options.hls): what jellyfin-web 12.4 calls of it (components/htmlMediaHelper.js 247-339 and the players' files).
 *
 *   const Hls = makeHls(window);             // a class of its own for each page: Hls.instances lists what it made
 *   Hls.hold = true;                         // from now on a playlist's answer waits for hls.manifest()
 *   Hls.instances[0].manifest();             // the playlist parsed: 'hlsManifestParsed', on which the player calls play()
 *   Hls.instances[0].fail({ type, fatal });  // 'hlsError' with its data, as hls.js reports one
 *
 * As hls.js: attachMedia gives the element a blob: address (here 'blob:' and the playlist's own, so media.durations can
 * name it), which runs its load algorithm; the playlist is asked for as loadSource is called and answers a timer later;
 * destroy() takes the address off the element if it is still there and loads it empty, and nothing is reported after it,
 * so a play that was waiting for the playlist never settles. Unlike it, the element has its length as soon as the blob:
 * address is set (from installFakeMedia), not once the first segment is in, and nothing recovers from an error:
 * startLoad, recoverMediaError and swapAudioCodec are only counted (calls).
 */
function makeHls(window) {
    class Hls {
        constructor(config) {
            Object.assign(this, { config, url: null, media: null, destroyed: false, listeners: {}, calls: [] });
            Hls.instances.push(this);
        }
        on(name, fn) {
            (this.listeners[name] = this.listeners[name] || []).push(fn);
        }
        trigger(name, data) {
            if (!this.destroyed) {
                (this.listeners[name] || []).slice(0).forEach(fn => fn(name, data));
            }
        }
        loadSource(url) {
            this.url = url;
            if (!Hls.hold) {
                window.setTimeout(() => this.manifest(), 0);
            }
        }
        attachMedia(media) {
            this.media = media;
            media.src = 'blob:' + this.url;
        }
        manifest() {
            this.trigger(Hls.Events.MANIFEST_PARSED, {});
        }
        fail(data) {
            this.trigger(Hls.Events.ERROR, data);
        }
        startLoad() { this.calls.push('startLoad'); }
        recoverMediaError() { this.calls.push('recoverMediaError'); }
        swapAudioCodec() { this.calls.push('swapAudioCodec'); }
        destroy() {
            this.destroyed = true;
            const media = this.media;
            this.media = null;
            if (media && media.getAttribute('src') === 'blob:' + this.url) {
                media.removeAttribute('src');
                media.load();
            }
        }
    }
    Hls.instances = [];
    Hls.hold = false;
    Hls.DefaultConfig = {};
    Hls.Events = { MANIFEST_PARSED: 'hlsManifestParsed', ERROR: 'hlsError' };
    Hls.ErrorTypes = { NETWORK_ERROR: 'networkError', MEDIA_ERROR: 'mediaError', OTHER_ERROR: 'otherError' };
    return Hls;
}

module.exports = { makeHls };
