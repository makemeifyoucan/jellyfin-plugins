'use strict';
/*
 * The play queue of jellyfin-web 12.4 for the fake playbackManager with a list of players (tools/fake-jellyfin.js,
 * options.players): makePlayQueueManager(), what 12.4 keeps as playbackManager._playQueueManager. Written from
 * src/components/playback/playqueuemanager.js at v12.4, whose lines the comments cite, with its methods on the
 * prototype and its fields under their names.
 *
 * As there: a queue holds the items given (setPlaylist and getPlaylist copy the array, not the items) and marks each
 * with a PlaylistItemId unless it has one, so an item played again keeps its entry's id; the entry playing is known by
 * that id alone, so with an item in the queue twice it is the first of the two; and setPlaylist sets RepeatNone and
 * leaves no entry playing until setPlaylistState names one.
 *
 * Left out, and absent so that a test that calls one fails at once: shuffling (shufflePlaylist, sortShuffledPlaylist,
 * setShuffleMode, toggleShuffleMode) and clearPlaylist. getShuffleMode always answers 'Sorted'. As in 12.4 one
 * counter numbers the entries of every queue (3), so an item that keeps its id from another queue meets no other
 * entry's: a suite reads an id rather than writing it down.
 */

// addUniquePlaylistItemId (4-9), for each item of a list: a function with a counter of its own.
function entryMarker() {
    let nextId = 0;
    return items => items.forEach(item => {
        item.PlaylistItemId = item.PlaylistItemId || 'playlistItem' + nextId++;
    });
}
const markEntries = entryMarker(); // 12.4's, one for every queue

class PlayQueueManager {
    constructor() { // 22-27
        this._playlist = [];
        this._repeatMode = 'RepeatNone';
        this._shuffleMode = 'Sorted';
        // 12.4 leaves it undefined until a queue is set
        this._currentPlaylistItemId = undefined;
    }
    getPlaylist() { // 29-31
        return this._playlist.slice(0);
    }
    setPlaylist(items) { // 33-43
        items = items.slice(0);
        markEntries(items);
        this._currentPlaylistItemId = null;
        this._playlist = items;
        this._repeatMode = 'RepeatNone';
    }
    queue(items) { // 45-51
        markEntries(items);
        this._playlist.push(...items);
    }
    queueNext(items) { // 87-101: at the end when no entry is playing
        markEntries(items);
        const current = this.getCurrentPlaylistIndex();
        this._playlist.splice(current === -1 ? this._playlist.length : current + 1, 0, ...items);
    }
    getCurrentPlaylistIndex() { // 103-105, 11-20
        return this._playlist.findIndex(item => item.PlaylistItemId === this._currentPlaylistItemId);
    }
    getCurrentItem() { // 107-111
        const index = this.getCurrentPlaylistIndex();
        return index === -1 ? null : this._playlist[index];
    }
    getCurrentPlaylistItemId() { // 113-115
        return this._currentPlaylistItemId;
    }
    setPlaylistState(playlistItemId) { // 117-119
        this._currentPlaylistItemId = playlistItemId;
    }
    setPlaylistIndex(playlistIndex) { // 121-127
        this.setPlaylistState(playlistIndex < 0 ? null : this._playlist[playlistIndex].PlaylistItemId);
    }
    removeFromPlaylist(playlistItemIds) { // 129-151: as many ids as entries, or more: nothing removed, 'empty'
        if (this._playlist.length <= playlistItemIds.length) {
            return { result: 'empty' };
        }
        const isCurrentIndex = playlistItemIds.indexOf(this.getCurrentPlaylistItemId()) !== -1;
        this._playlist = this._playlist.filter(item => !playlistItemIds.includes(item.PlaylistItemId));
        return { result: 'removed', isCurrentIndex };
    }
    // 153-183. An id that is not in the queue: 12.4 looks for a -1 that its search never gives (156-166), and its splice
    // then takes the first entry (moveInArray, 281-283).
    movePlaylistItem(playlistItemId, newIndex) {
        const playlist = this.getPlaylist();
        const found = playlist.findIndex(item => item.PlaylistItemId === playlistItemId);
        if (found === newIndex) {
            return { result: 'noop' };
        }
        if (newIndex >= playlist.length) {
            throw new Error('newIndex out of bounds');
        }
        playlist.splice(newIndex, 0, playlist.splice(Math.max(found, 0), 1)[0]);
        this._playlist = playlist;
        return { result: 'moved', playlistItemId, newIndex };
    }
    reset() { // 185-191
        this._playlist = [];
        this._currentPlaylistItemId = null;
        this._repeatMode = 'RepeatNone';
        this._shuffleMode = 'Sorted';
    }
    setRepeatMode(value) { // 193-200
        if (!['RepeatOne', 'RepeatAll', 'RepeatNone'].includes(value)) {
            throw new TypeError('invalid value provided for setRepeatMode');
        }
        this._repeatMode = value;
    }
    getRepeatMode() { // 202-204
        return this._repeatMode;
    }
    getShuffleMode() { // 232-234
        return this._shuffleMode;
    }
    getNextItemInfo() { // 236-270
        const playlist = this.getPlaylist(), current = this.getCurrentPlaylistIndex(), mode = this.getRepeatMode();
        let index = mode === 'RepeatOne' ? current : current + 1;
        if (mode === 'RepeatAll' && index >= playlist.length) {
            index = 0;
        }
        return playlist[index] ? { item: playlist[index], index } : null;
    }
}

const makePlayQueueManager = () => new PlayQueueManager();

module.exports = { makePlayQueueManager, markEntries, entryMarker };
