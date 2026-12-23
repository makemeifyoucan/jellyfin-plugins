'use strict';
/*
 * fake-jellyfin.js: what DogEar's player (Web/player.js) sees of a browser and of jellyfin-web, for jsdom suites.
 * Not a suite itself (the build runs *.test.js only).
 *
 *   const media = installFakeMedia(window);             // every <audio> behaves like a browser's (and window.AudioContext)
 *   window.eval(playerSource);                          // player.js
 *   const deps = makeDeps(window, null, { profile, settings, features });   // what pluginManager passes a plugin
 *   const player = new (await window.DogEarPlayer())(deps);
 *   const pm = makePlaybackManager(window, player, { errorDelay: 0 });     // jellyfin-web's playbackManager, one player
 *   deps.playbackManager = pm;
 *
 * installFakeMedia(window) patches window.HTMLMediaElement.prototype (state per element in a WeakMap), following the
 * HTML spec's media element where a player can tell the difference:
 * - Setting src (the property or setAttribute) runs the load algorithm, as load() does: the element's queued events are
 *   dropped (a queued 'pause' never fires), 'abort' if it was loading or loaded, 'emptied' if it had a source, position
 *   0, playbackRate back to defaultPlaybackRate, then 'loadstart' and, once the duration is known, 'durationchange',
 *   'loadedmetadata', 'loadeddata', 'canplay' ('playing' too if play() was called), 'canplaythrough'.
 *   removeAttribute('src') alone loads nothing, as in browsers: load() after it does. An empty src fetches nothing:
 *   networkState NETWORK_NO_SOURCE, then, a task later, 'loadstart' and an 'error' (code 4, MEDIA_ERR_SRC_NOT_SUPPORTED)
 *   if the attribute is still there, else networkState NETWORK_EMPTY and nothing more (jellyfin-web's resetSrc: src = ''
 *   then removeAttribute('src') gives 'abort', 'emptied', 'timeupdate', as in Chromium). For a non-empty src the
 *   resource selection reads the attribute at once, not a task later as browsers do (a removeAttribute('src') right after
 *   such a src still loads it here).
 * - The duration comes from media.durations (an object or a function, by URL without its #fragment; NaN and Infinity
 *   allowed), else media.defaultDuration; when neither knows, the load waits for media.metadata(el, seconds[, hold]);
 *   with hold it stops there (HAVE_METADATA, no data, so play() stays pending) until media.data(el).
 *   media.starts gives a stream's first timestamp (an "absolute clock": the element's time starts there).
 * - currentTime: set before the metadata, it is where the element goes once it has it; set after, it seeks ('seeking',
 *   then 'timeupdate' and 'seeked'), clamped to seekable; a seek where nothing is seekable is dropped. seekable is
 *   [0, duration] for a finite duration, else empty, unless media.seekables or setSeekable says otherwise.
 * - play() returns a promise: it resolves at 'playing' (after 'play'); 'waiting' while there is no data yet.
 *   media.playRejects (a name, or a function of the URL) makes it reject: 'NotAllowedError' at once with nothing else
 *   happening; 'NotSupportedError' as an unplayable source does, with 'play', then the element's 'error' (code 4), then
 *   the rejection. media.fails (by URL) makes a load fail with that error code.
 * - pause() fires 'timeupdate' and 'pause' (queued); volume/muted fire 'volumechange', the rates 'ratechange' (queued).
 * - Events are queued as tasks (setTimeout 0, in order); a test lets them run with a few setTimeout(0) turns.
 * Helpers to make time pass (they fire their events at once): advance(el, s) plays s seconds on; finish(el[, at]) plays
 * to the end (to `at`, or for a stream of unknown length where it is, which becomes its duration): 'timeupdate',
 * 'pause' (paused set, ended already true), 'ended'; fail(el, code) sets error and fires 'error'.
 * media.log lists every event fired ({el, type}); media.onevent(el, type), if set, runs after each.
 * installFakeAudioContext(window) (installFakeMedia does it, as media.audio): nodes record their connections (out),
 * createMediaElementSource counts its calls and refuses an element twice, contexts start in audio.initialState.
 * A context tells its 'statechange' listeners (addEventListener) of every change of state; resume() runs it (counted in
 * audio.resumes) unless audio.resumeRefused (Android's answer while the system holds the audio: it resolves and the
 * context stays as it was); suspend(), close() (counted in audio.closes); audio.sleep(ctx) is the system taking the
 * audio: the context suspended, and saying so.
 *
 * makePlaybackManager(window, player, options) follows jellyfin-web's playbackmanager.js for one local player: Events
 * wiring as initMediaPlayer, player data kept on the player (getPlayerData returns the player: streamInfo,
 * isChangingStream), _currentPlayer (made when a player first becomes current, as jellyfin-web makes it: a fresh page
 * has none; then null or the player), play/playInternal/playAfterBitrateDetect/createStreamInfo,
 * onPlaybackChanging (getPlayerState, then currentItem(activePlayer).ServerId, before anything stops, whichever local
 * player is current, Jellyfin's own too, which throws for a player left current with nothing loaded; playInternal's
 * last catch swallows it, as jellyfin-web's does: nothing plays), onPlaybackStopped
 * (state.NextMediaType and NextItem set before its 'playbackstop' events; with nothing next, the player that stopped
 * is no longer current only if it was, or none was: removeCurrentPlayer; it asks only whether there is a next item,
 * where 12.4 asks whether a player takes it (3583-3590): a next item no player here takes goes on to nextTrack, as if
 * Jellyfin's own player in a browser took it, which DogEar's suites rely on), onPlaybackError with
 * enablePlaybackRetryWithTranscoding, changeStream/changeStreamToUrl/setSrcIntoPlayer (the new stream's
 * resetSubtitleOffset false), getCurrentTicks, currentItem, currentMediaSource and playMethod (the player given's,
 * Jellyfin's own included; with none given they throw). options.videoPlayer stands for the Android app's own video player: it
 * takes Video items (after onPlaybackChanging has stopped this one, its 'stopped' unbound) and, managing its own
 * playlist, never becomes current (records: videoPlays). options.jellyfinPlayer stands for Jellyfin's own player in a
 * browser (pm.jellyfinPlayer): it takes the items this one doesn't (a song, a video), becomes current as one plays
 * (a turn after its play's call, as its play resolves), holds it until it ends (pm.jellyfinEnded()) or stops, and then
 * names the next item as onPlaybackStopped does (with nothing next, destroying it; records: jellyfinPlays); its stop
 * is over at once, finds nothing to stop once its source is gone (a stop, an end), and with destroyPlayer destroys it
 * (playbackManager's stop, and onPlaybackChanging when the new item goes to another player). Before its first play it
 * has no media element: pause and unpause do nothing, paused() is false. Then it pauses and unpauses as its media
 * element (pause, unpause, paused; its 'pause' and 'unpause' a turn later); a play gives 'unpause' a turn later too,
 * before 'playbackstart' (a stop before then drops it); a stop, an end and destroy leave it paused, an end's 'pause' at
 * once, a stop's and destroy's none (its src reset drops it); after destroy (its element's events unbound) no 'pause',
 * no 'unpause' and no end reach anyone until its next play, but a stop is still reported (its source kept; 'stopped'
 * is triggered on the player, not its element). Its currentSrc() is an address for the item while it plays (the fake
 * asks no PlaybackInfo for it), null once it stops or ends, kept by destroy, as 12.4's. An item marked
 * refused, for it, is refused by the server: playbackManager gives up on it (onPlaybackRejection, cancelPlayback: the
 * current player, whichever it is, destroyed and no longer current, as for an item no player takes; records:
 * pm.jellyfinPlayer.destroys). A
 * change of current player is announced (playerchange: [new player, target, previous player]) as
 * setCurrentPlayerInternal announces it: never for DogEar's own setting of _currentPlayer, which leaves the target
 * held, nor to a player whose target is the one held; setActivePlayer('localplayer') with none current, or another
 * device's, clears it. Another device (jellyfin-web's cast menu, autocast.js) is made current with setActivePlayer or
 * trySetActivePlayer (a turn later), given its player (an object with isLocalPlayer false, or the name of one in
 * options.remotePlayers, as autocast.js and the cast menu give it) and its target ({id, deviceName, supportedCommands});
 * getPlayerInfo gives them back as
 * jellyfin-web does; play with one current is its own play() (a rejection without one, or with enableRemotePlayers
 * false). A change to one from a local player with something loaded moves the playback there (remotecontrolautoplay.js):
 * the local player stopped, the queue played on the other device from the same item and place. Only those, getCurrentPlayer, currentItem (the player given: with none it throws),
 * isPlaying (the player given, or else the current one, for a null given too), paused, pause, unpause and playPause
 * (the player given, or the current one when the argument is left out: a null given reaches none; playPause asks the
 * player's own playPause first), setPlaybackRate and getPlaybackRate (the same), seekRelative (the player given, or else the current one: one
 * other than this local player is refused, "not modelled", as its position isn't) and the events: the rest of this
 * fake works on its one local player. options.skips adds 12.4's fastForward and rewind (3974-3995), with and without
 * a list: the player's own when it has one (given 30 s and 10 s, userSettings' defaults), else seekRelative.
 * options.nextEpisodeAutoPlay false: the user's EnableNextEpisodeAutoPlay off (onPlaybackStopped goes on to a Video
 * only with it on). Like jellyfin-web's, nextTrack, previousTrack and setCurrentPlaylistItem (by the entry's
 * PlaylistItemId, given as the queue is set) return nothing. The queue (records: playlist, index) is
 * playqueuemanager.js's: getPlaylist (a promise of a copy), getCurrentPlaylistIndex, setRepeatMode and getRepeatMode
 * (RepeatOne plays the entry again, RepeatAll goes round; a new queue or its reset sets RepeatNone), queue and queueNext
 * (Add to queue, Play next: with the items given, at the end or after the entry playing; an entry keeps its
 * PlaylistItemId; as jellyfin-web translates them, a lone Episode is queued as the series' episodes from it on and a
 * Photo as its folder's, new items from the library: options.episodes, SeriesId → ids, and options.folders, ParentId →
 * ids), removeFromPlaylist and movePlaylistItem (an entry to an index; the entry playing stays current), each
 * change told to the current player as jellyfin-web tells it (playlistitemadd, playlistitemremove, playlistitemmove,
 * repeatmodechange).
 * makePlaybackManager(window, null, { players: [a, b] }) is a jellyfin-web with a list of players, each of its
 * paths from its 12.4 body. options.players may be empty. What changes with it, row by row (without a list, then
 * with one):
 * - The players. Without: one, the second argument, or pm.attach(p), which replaces it, for work under way too: what
 *   follows a wait (a device profile, a stop, a player's play()) or an event of the manager is done to the player
 *   attached by then. With: a list by priority,
 *   lowest first, equal ones in the order given (initMediaPlayer, 3717-3721): sorted as the manager is made, and as
 *   pm.attach(p) adds one. The second argument must be null. A player is in the list once: a second time is refused
 *   ("not modelled: a player listed twice"), as the manager is made and by pm.attach.
 * - The player for an item. Without: the one player if it takes it, else a stand-in that is set and takes it. With:
 *   the first in the list that takes it (getPlayer, 3054-3070: canPlayMediaType, then canPlayItem if the player has
 *   one; every player is asked). With no player for it, the play is cancelled in both: the current player destroyed
 *   and no longer current, 'playbackcancelled', the message ErrorPlayerNotFound (2651-2658, 2419-2428).
 * - options.jellyfinPlayer, videoPlayer and remotePlayers. Without: as above. With: refused, an error as the manager
 *   is made.
 * - A play while a player is current. Without: the one player (or Jellyfin's stand-in) is stopped. With: the current
 *   player is stopped (2643-2646), with stop(false) when the new item is its own too, else stop(true) (3625-3631).
 * - A playing item that ends with a next item in the queue. Without: it goes on to nextTrack, whoever takes it; when
 *   the one player does not, a second 'playbackstop' names the queue's entry. With: its player is looked up
 *   (3583-3584). None: the stopped player is destroyed and no longer current, nothing plays and the queue is kept
 *   (3586-3590). One: nextTrack (a Video only with nextEpisodeAutoPlay), and when it is another player the second
 *   'playbackstop' (3594-3611).
 * - A player's timeupdate, pause, unpause, volumechange, 'stopped' and 'error'. Without: handled for the one player
 *   attached, those on a player that pm.attach replaced too. With: for the player they are on (3659-3677, 3535,
 *   3497).
 * - A change to the queue or its modes (a player's repeatmodechange, shufflequeuemodechange, playlistitemmove,
 *   playlistitemremove, playlistitemadd). Without: no progress report. With: one for each, named by the event
 *   (3679-3702, bound at 3739-3743). A start's report, a stop's and those of the three playlist events carry the
 *   queue, NowPlayingQueue (106-129; 3691, 3696, 3701).
 * - A Book. Without: as any item. With: a play() that starts with one is its player's own (playOther, 2289-2297: that
 *   player's play() given the play's options, with the items; nothing else); one reached through the queue plays by its
 *   address (2660-2675: createStreamInfoFromUrlItem's stream, no device profile, no PlaybackInfo; a rejected play() is
 *   answered by stop(player) and the message it gave, or ErrorDefault, with no start).
 * - A version picked (play's mediaSourceId other than the item's Id), both: the server's media source is the version,
 *   with hasAlternateVersions (3019-3021), kept by a change of stream, and the player's item is a copy with the version
 *   item's Chapters and Trickplay (getItemOfMediaSource, 2988-3008; the version item options.library's, or one with that
 *   Id alone).
 * - The queue. Without: the fake's own, in the records playlist and index. With: 12.4's queue manager,
 *   pm._playQueueManager (tools/fake-jellyfin-queue.js: every method but the shuffling ones), which the manager asks
 *   each time as 12.4 does, so a suite may replace one of its methods, or all of it as SyncPlay does; pm.playlist and
 *   pm.index read and set the one the manager was made with. removeFromPlaylist and movePlaylistItem are 12.4's
 *   (3108-3157): the entry playing removed, the first one plays; as many ids as there are entries, the player is
 *   stopped; an unknown id moves the first entry.
 * - options.intros(item): the intros of a film, an array of items (getIntros, 265-270: asked for a Video that starts
 *   a fullscreen play from its beginning). Without: never asked. With: they go first in the
 *   queue, and the first of them plays (2347-2375).
 * - options.pluginManager (makePluginManager(window): pluginsList, ofType, and register(plugin), which triggers its
 *   'registered'). Without: refused. With: its 'preplayintercept' plugins are asked before each play, by priority; one
 *   that refuses cancels what plays (2385-2434, 2458-2492; in failedPlays as "refused by an interceptor"), and each
 *   'mediaplayer' plugin, there or registered later, joins the list (3764-3770).
 * - The tracks and the quality. Without: none. With: tools/fake-jellyfin-streams.js's methods (audio tracks, subtitles,
 *   the maximum bitrate, and what a state says of them), the tracks and the bitrate a play or a change of stream asks
 *   the server for, and options.appSettings, inNetwork and bandwidth (its header). A change of stream takes what it
 *   isn't given from the player, as the device profile comes (1731-1756); one the server gives no address for cancels
 *   the playback (1765-1770).
 * - An Audio item, for a player that doesn't say useServerPlaybackInfoForAudio (DogEar's does; Jellyfin's own don't).
 *   Without: as any item. With: it plays from its /Audio/<id>/universal address, the method 'Transcode', no tracks, and
 *   the server isn't asked, nor options.answer (419-431).
 * - A next item's tracks, both: its own. 12.4 gives it those closest to the item before (autoSetNextTracks, 2508-2604).
 * - options.loading ({ show, hide }, makeDeps' loading): the spinner. Without: never shown. With:
 *   as 12.4 shows and hides it around a play.
 * - A player the manager keeps no queue of (enableLocalPlaylistManagement, 42-48): a local one with a queue of its own
 *   (getPlaylist: the Android app's ExoPlayer) or another device's (isLocalPlayer false: a Chromecast, another
 *   session). Without: options.videoPlayer; another device's as above. With: in the list like any other, and:
 *   - It is asked for its state (when it has getPlayerState), its queue and its modes, and told of next, previous, a
 *     pick, a move, a removal, the tracks, a seek, Add to queue and Play next (the methods' own lines below).
 *   - One with a queue of its own is given a play's items, songs with the address each plays from (2493-2506,
 *     401-417). The manager sets no queue, makes nobody current and reports nothing, unless the player triggers
 *     'itemstarted' and 'itemstopped' (3403-3475; ExoPlayer doesn't). An item that the queue goes on to brings none,
 *     so the play fails and is cancelled, as in 12.4.
 *   - Another device's is made current as above, but with 12.4's pairing (827-866: tryPair, 'pairing', 'paired',
 *     'pairerror'), and plays what is asked while it is current. Its events are the page's to hear.
 *   - A seekRelative of a player's own is refused ("not modelled": 12.4 gives it a constant before it is set, 1678).
 *     getTargets is left out.
 * - An item without an Id, a Photo. Without: as above. With: refused with an Error "not modelled: ...",
 *   pm.play's rejection (one that reaches a play through the queue is in
 *   failedPlays, and nothing plays; one that comes up as an item ends is in failedPlays before any player is asked
 *   for it, and the ended player is destroyed and no longer current, as when nobody takes the next item).
 * - A player that is not in the list. Without: taken as above. With: setActivePlayer and trySetActivePlayer take a
 *   listed player, or its name (814-818, 835-839), and refuse any other the same way ("a player that is not in the
 *   list"). So does every public method that takes a player, given
 *   one that is not in the list, before it does anything (one left out, or a null, is as the list below says), and so
 *   does a page's own setting of pm._currentPlayer. A setting made before any player has been current (when 12.4 has no
 *   such field yet, and the page's assignment makes it) is read wherever the manager reads its current player, as 12.4
 *   reads its field (playAfterBitrateDetect, cancelPlayback, removeCurrentPlayer, setCurrentPlayerInternal's previous
 *   player): it becomes the current player then, or is refused there. The list's players are those the manager was
 *   given, as it is made and by pm.attach: one a suite takes out of pm.getPlayers() (12.4's own array, 1030-1032) stays
 *   one, and only gets no more items; one a suite's own pm.getPlayers() adds is refused when it is the player for an
 *   item, before anything plays (in failedPlays; at an item's end the ended player is destroyed and no longer current,
 *   as above).
 * - The manager's own reads of a player's state (for a start, progress, a play over it, a stop). Without: read
 *   directly. With: through pm.getPlayerState, as 12.4's (3388, 3777, 3615, 3544): a wrapper on it sees each read,
 *   and what it returns is what is reported. getPlayerState itself takes an item and a media source, and else asks
 *   the manager's currentItem and currentMediaSource; the rate, the buffered ranges and the play method come through
 *   the manager's methods too (2192-2193, 2211, 2216, 2218). The queue's next entry is asked of
 *   pm._playQueueManager.getNextItemInfo (3550, 3216), so a suite that replaces it decides what is next. So are the
 *   players for an item, of pm.getPlayers() (243); the play method as the manager asks whether a player can seek, of
 *   pm.playMethod (1703); the item whose stream changes, of pm.currentItem (1725); and the queue's index in
 *   previousTrack, of pm.getCurrentPlaylistIndex (3241). seekRelative reads the position itself, not through
 *   pm.getCurrentTicks (1681). These are the calls of its own methods the fake makes as 12.4 does: a wrapper on
 *   another of pm's methods may not see a call 12.4 would make.
 * - nextTrack(p) and previousTrack(p), with an item to go to. Without: it plays. With: the media source of the player
 *   given, or the current one, is read first (getPreviousSource, 3187-3188), which throws "player cannot be null"
 *   with none.
 * - Public methods. Without: as described above. With: the list that follows.
 * With a list, from their 12.4 bodies: getPlayerState(p), duration(p), seek(ticks, p), seekRelative(offset, p),
 * stop(p), isPlaying(p), setVolume(v, p), getVolume(p), increasePlaybackRate(p), decreasePlaybackRate(p) and
 * getSupportedPlaybackRates(p) work on the player given or else the current one (a null given falls back too), and so
 * do seekPercent(percent, p) and seekMs(ms, p), which go on to duration and seek (4011-4022); currentTime(p),
 * setPlaybackRate(rate, p), getPlaybackRate(p), setMute(m, p), isMuted(p), getBufferedRanges(p), paused, pause,
 * unpause and playPause take the current one only for an argument left out (a null given reaches none);
 * currentItem, currentMediaSource, playMethod and getCurrentTicks(p) work on the player given alone. With no
 * player, those that read a position or a state throw "player cannot be null" (getPlayerState, getCurrentTicks,
 * currentTime, duration, seek, seekRelative, seekPercent, seekMs, currentItem, currentMediaSource, playMethod); the
 * rest do nothing, and answer false (isPlaying, isMuted), null (getPlaybackRate), 1 (getVolume), [] (getBufferedRanges,
 * getSupportedPlaybackRates) or a resolved promise (stop). New with a list: isPlayingMediaType(type, p),
 * isPlayingVideo(p), isPlayingAudio(p), getSupportedPlaybackRates(p), getQueueShuffleMode(p), beginPlayerUpdates(p)
 * and endPlayerUpdates(p) (4336-4346: a player is told as it becomes current and as it is left),
 * setDefaultPlayerActive(), removeActivePlayer(name) and removeActiveTarget(id), getPlayers() (the list itself) and
 * _playQueueManager.getNextItemInfo() (the queue's next entry, {item, index} or null). options.appHost (makeDeps' appHost): setVolume and getVolume leave a device with physical volume control
 * alone (appHost.supports('physicalvolumecontrol'): getVolume answers 1); without the option there is none. pm.player
 * is null; pm.progress() is the tick of each player's own progress timer, which runs from its play's start to its stop
 * or a play over it (3400, 3541, 3622): it reports for a player that plays, the current one or not. queue and
 * queueNext, the other records and the fake server are the same in both.
 * SyncPlay needs nothing here: 12.4's manager neither has nor reads pm.syncPlayEnabled, which SyncPlay sets on it as a
 * group's playback starts (NoActivePlayer.js 79), so a test sets it itself.
 * Without a list, these stay other than 12.4's, as DogEar's suites use them: a next item the one player does not take
 * goes on to nextTrack (above); and with no current player getPlayerState, duration, getCurrentTicks and currentTime
 * answer for the attached player, seekPercent and seekMs go no further, increasePlaybackRate and decreasePlaybackRate
 * throw a TypeError and getVolume returns nothing; seekPercent multiplies before it divides by 100, a tick below
 * 12.4's for some percents (4014-4015).
 * The "server" answers PlaybackInfo: direct play when the profile's DirectPlayProfiles of the item's type take its
 * Container and AudioCodec (and a Video's VideoCodec), else a transcode with the profile's first Streaming
 * TranscodingProfile of its type (HLS included, as the server would; with none, mp3 over http for audio, ts with h264
 * and aac over HLS for a video). A Video (MediaType) has a video stream and an audio one, Videos/ and /videos/ URLs and
 * getMimeType's video type (183-216); any other item is answered as an audio one; options.answer(item, {profile, startTicks, enableDirectPlay, method}) may decide instead ('DirectPlay',
 * 'Transcode', or {method, copyTimestamps}), and play({method}) decides for one call. A retry (EnableDirectPlay false)
 * always transcodes, unless the item says SupportsTranscoding: false; AllowVideoStreamCopy and AllowAudioStreamCopy
 * false (a change of stream's params) end its URL with allowVideoStreamCopy=false and allowAudioStreamCopy=false, as
 * 12.4's server does, so a play that always fails is retried twice, then ends in 'playbackerror'. A transcode's URL is
 * the server's: /audio/<id>/master.m3u8 for HLS, /Audio/<id>/stream.<container> otherwise, where 12.4's server writes
 * /audio/ (lowercase) too: DogEar's player.test.js ('boost (a remote source the server transcodes): CORS kept') looks
 * for http://srv/Audio/t1/, so the fake keeps the old case there until that check changes (an audio item's
 * only). Items: {Id, Name, Type, MediaType, ServerId, RunTimeTicks, Container (m4b; mp4 for a Video), AudioCodec (aac),
 * VideoCodec (h264), IsRemote, Path, SupportsTranscoding, and with a list MediaStreams,
 * DefaultAudioStreamIndex, DefaultSubtitleStreamIndex and Bitrate (pickTracks, which says what of the server's choice is left out)}: a remote source (IsRemote) with an http
 * Path that direct-plays starts from that address, another origin (createStreamInfo's enableDirectPlay); without one,
 * or in a change of stream, from the server's.
 * Options: delay (ms of each server round trip, default 0), hold (the gates held from the start), errorDelay (the real one waits 100 ms before handling a
 * rejected play(); default 100), library (id → item, for play({ids}) and what queue translates), episodes and folders
 * (above), remotePlayers (other devices' players, by name, for trySetActivePlayer and setActivePlayer).
 * Records: reports ({kind: start|progress|stopped, event, via, ItemId, PositionTicks, IsPaused, PlayMethod, ...}),
 * stops (playbackstop infos), stopCalls (calls to its stop: Jellyfin's Stop), failedPlays (plays whose promise chain
 * failed inside playInternal, swallowed: {itemId, error}), failedChanges (with a list, changes of stream whose promise
 * chain failed, as when a stop overtakes one: {error}), streamInfos (every one given to
 * player.play), changes (changeStream with params or a new stream: {ticks, params, streamInfo}), nativeSeeks, errors
 * ({type, retried, ticks}), messages (error messages shown), playbackInfos (server answers), profiles, percentSeeks and
 * msSeeks (calls to seekPercent and seekMs: the now-playing bar's slider, the media session's seekto, the Android app's
 * notification; each goes on to seek, unless it names another player or nothing plays).
 *
 * Gates: seven of the server round trips have a name, so that a test can hold one and let it go in its own order:
 * items (pm.play, where 12.4 asks the server before the start: a play by ids, and some of the items given, which
 * asksServer() lists with their lines; a play of any other items given has no such wait), precheck (playInternal:
 * runInterceptors and detectBitrate, 2400 and 2407), playbackInfo (the user, the source item and the PlaybackInfo before player.play, 2683
 * and 2738), user (getCurrentUser before nextTrack at an end, 3597, in both players' paths), changeInfo (a change of
 * stream's PlaybackInfo, 1757), stopEncoding (stopActiveEncodings before its new source, 1791; the call after it,
 * 1794, which 12.4 doesn't wait for, has no name) and bitrate (setMaxStreamingBitrate's test of the connection for Auto). pm.hold, pm.unhold, pm.release and pm.held: section "gates". A
 * round trip whose gate isn't held runs as before, on a timer of options.delay.
 *
 * makeDeps(window, pm, extra): events, loading, appSettings (get/set over a Map of strings; extra.settings),
 * playbackManager, globalize, appHost (supports(f) from extra.features, getDeviceProfile() resolving extra.profile, the
 * same object each time, or extra.profile(item, options)), and stubs for the rest.
 */

const { makePlayQueueManager, markEntries, entryMarker } = require('./fake-jellyfin-queue');
const { addStreamMethods, names, takesAny } = require('./fake-jellyfin-streams');

const EMPTY = 0, IDLE = 1, LOADING = 2, NO_SOURCE = 3;

function lookup(table, key) {
    if (typeof table === 'function') {
        return table(key);
    }
    return table && Object.prototype.hasOwnProperty.call(table, key) ? table[key] : undefined;
}

function timeRanges(window, list) {
    list = list || [];
    const at = (i, k) => {
        if (!(i >= 0 && i < list.length)) {
            throw new window.DOMException('Index ' + i + ' out of range', 'IndexSizeError');
        }
        return list[i][k];
    };
    return { length: list.length, start: i => at(i, 0), end: i => at(i, 1) };
}

function installFakeAudioContext(window) {
    const routed = new WeakSet();
    const audio = { contexts: [], sources: 0, sourceNodes: [], resumes: 0, closes: 0, initialState: 'running', resumeRefused: false };
    class Param {
        constructor(value) { this.value = value; }
    }
    class Node {
        constructor(context, kind) { this.context = context; this.kind = kind; this.out = []; }
        connect(node) { this.out.push(node); return node; }
        disconnect() { this.out = []; }
    }
    class AudioContext {
        constructor() {
            this.state = audio.initialState;
            this.destination = new Node(this, 'destination');
            this.listeners = [];
            audio.contexts.push(this);
        }
        addEventListener(type, fn) {
            if (type === 'statechange') {
                this.listeners.push(fn);
            }
        }
        removeEventListener(type, fn) {
            this.listeners = this.listeners.filter(f => f !== fn);
        }
        setState(state) {
            if (this.state !== state) {
                this.state = state;
                this.listeners.slice(0).forEach(fn => fn.call(this, { type: 'statechange', target: this }));
            }
        }
        createMediaElementSource(el) {
            if (routed.has(el)) {
                throw new window.DOMException('HTMLMediaElement already connected previously to a different MediaElementSourceNode.', 'InvalidStateError');
            }
            routed.add(el);
            audio.sources++;
            const node = new Node(this, 'source');
            node.mediaElement = el;
            audio.sourceNodes.push(node);
            return node;
        }
        createGain() {
            const node = new Node(this, 'gain');
            node.gain = new Param(1);
            return node;
        }
        createDynamicsCompressor() {
            const node = new Node(this, 'compressor');
            ['threshold', 'knee', 'ratio', 'attack', 'release'].forEach(k => { node[k] = new Param(0); });
            return node;
        }
        resume() {
            audio.resumes++;
            if (this.state !== 'closed' && !audio.resumeRefused) {
                this.setState('running');
            }
            return window.Promise.resolve();
        }
        suspend() {
            if (this.state !== 'closed') {
                this.setState('suspended');
            }
            return window.Promise.resolve();
        }
        close() {
            audio.closes++;
            this.setState('closed');
            return window.Promise.resolve();
        }
    }
    window.AudioContext = AudioContext;
    // The system taking the audio (Android: a call, another app): the context is suspended, and says so.
    audio.sleep = function (ctx) {
        ctx.setState('suspended');
    };
    // The kinds of node the sound goes through from `node`, following each one's first connection.
    audio.route = function (node) {
        const kinds = [];
        for (let n = node; n && kinds.length < 20; n = n.out[0]) {
            kinds.push(n.kind);
        }
        return kinds;
    };
    return audio;
}

function installFakeMedia(window) {
    const proto = window.HTMLMediaElement.prototype;
    // jsdom's stub; Chromium and Firefox have none by default, and a test may give an element its own
    delete proto.audioTracks;
    const states = new WeakMap();
    const media = {
        durations: {}, defaultDuration: undefined, starts: {}, seekables: {}, fails: {}, playRejects: null,
        honorFragment: false, log: [], loads: [], onevent: null
    };

    function st(el) {
        let s = states.get(el);
        if (!s) {
            s = { gen: 0, networkState: EMPTY, readyState: 0, paused: true, seeking: false, time: 0, defaultStart: 0,
                duration: NaN, error: null, url: '', playbackRate: 1, defaultPlaybackRate: 1, volume: 1, muted: false,
                preservesPitch: true, pending: [], buffered: null, seekable: null };
            states.set(el, s);
        }
        return s;
    }
    const key = s => s.url.replace(/#.*$/, '');
    const domError = (name, message) => new window.DOMException(message || name, name);

    function fire(el, type) {
        media.log.push({ el, type });
        el.dispatchEvent(new window.Event(type));
        if (media.onevent) {
            media.onevent(el, type);
        }
    }
    // A task on the media element's task source: dropped if the element loads again before it runs.
    function queue(el, fn) {
        const gen = st(el).gen;
        window.setTimeout(() => {
            if (st(el).gen === gen) {
                fn();
            }
        }, 0);
    }
    const queueFire = (el, type) => queue(el, () => fire(el, type));
    function settle(s, error) {
        const pending = s.pending;
        s.pending = [];
        pending.forEach(p => (error ? p.reject(error) : p.resolve()));
    }

    function load(el) {
        const s = st(el);
        s.gen++;
        if (s.networkState === LOADING || s.networkState === IDLE) {
            queueFire(el, 'abort');
        }
        if (s.networkState !== EMPTY) {
            queueFire(el, 'emptied');
            s.readyState = 0;
            s.paused = true;
            settle(s, domError('AbortError', 'The play() request was interrupted by a new load request.'));
            s.seeking = false;
            if (s.time !== 0) {
                s.time = 0;
                queueFire(el, 'timeupdate');
            }
            s.duration = NaN;
        }
        s.defaultStart = 0;
        if (s.playbackRate !== s.defaultPlaybackRate) {
            s.playbackRate = s.defaultPlaybackRate;
            queueFire(el, 'ratechange');
        }
        s.error = null;
        s.buffered = s.seekable = null;
        s.url = '';
        const attr = el.getAttribute('src');
        if (attr === null) {
            s.networkState = EMPTY;
            return;
        }
        if (attr === '') {
            s.networkState = NO_SOURCE;
            queue(el, () => selectEmpty(el));
            return;
        }
        s.url = new window.URL(attr, el.ownerDocument.baseURI).href;
        s.networkState = LOADING;
        media.loads.push({ el, url: s.url });
        queueFire(el, 'loadstart');
        const failCode = lookup(media.fails, key(s));
        if (failCode) {
            queue(el, () => failSource(el, failCode));
            return;
        }
        const d = lookup(media.durations, key(s));
        const duration = d !== undefined ? d : media.defaultDuration;
        if (duration !== undefined) {
            queue(el, () => gotMetadata(el, duration));
        }
    }

    // The resource selection for an empty src, after its "await a stable state" (Chromium: a task later, its load
    // timer). The attribute gone by then (jellyfin-web's resetSrc, htmlMediaHelper.js 188-192: src = '' then
    // removeAttribute('src')): nothing to select, nothing fires. Still there: 'loadstart', then the failure with the
    // attribute (MEDIA_ERR_SRC_NOT_SUPPORTED, 'error'), nothing fetched.
    function selectEmpty(el) {
        const s = st(el);
        if (el.getAttribute('src') === null) {
            s.networkState = EMPTY;
            return;
        }
        s.networkState = LOADING;
        queueFire(el, 'loadstart');
        queue(el, () => failSource(el, 4));
    }

    function gotMetadata(el, duration, hold) {
        const s = st(el);
        s.time = lookup(media.starts, key(s)) || 0;
        s.duration = duration;
        s.readyState = 1;
        queueFire(el, 'durationchange');
        queueFire(el, 'loadedmetadata');
        let jumped = false;
        if (s.defaultStart > 0) {
            seek(el, s.defaultStart);
            jumped = true;
        }
        s.defaultStart = 0;
        const fragment = media.honorFragment && /#t=([\d.]+)/.exec(s.url);
        if (fragment && !jumped) {
            seek(el, parseFloat(fragment[1]));
        }
        if (!hold) {
            queue(el, () => gotData(el));
        }
    }

    function gotData(el) {
        const s = st(el);
        s.readyState = 4;
        s.networkState = IDLE;
        queueFire(el, 'loadeddata');
        queueFire(el, 'canplay');
        if (!s.paused) {
            queue(el, () => { fire(el, 'playing'); settle(s); });
        }
        queueFire(el, 'canplaythrough');
    }

    function failSource(el, code) {
        const s = st(el);
        s.error = { code, message: 'fake media error ' + code, MEDIA_ERR_ABORTED: 1, MEDIA_ERR_NETWORK: 2, MEDIA_ERR_DECODE: 3, MEDIA_ERR_SRC_NOT_SUPPORTED: 4 };
        if (code === 4) {
            s.networkState = NO_SOURCE;
        }
        fire(el, 'error');
        if (code === 4) {
            settle(s, domError('NotSupportedError', 'Failed to load because no supported source was found.'));
        }
    }

    function seekableList(el) {
        const s = st(el);
        if (s.seekable) {
            return s.seekable;
        }
        const fromTable = s.url ? lookup(media.seekables, key(s)) : undefined;
        if (fromTable) {
            return fromTable;
        }
        return s.readyState > 0 && isFinite(s.duration) && s.duration > 0 ? [[0, s.duration]] : [];
    }

    function seek(el, t) {
        const s = st(el);
        const ranges = seekableList(el);
        if (s.readyState === 0 || !ranges.length) {
            return;
        }
        t = Math.max(0, Number(t) || 0);
        if (!ranges.some(r => t >= r[0] && t <= r[1])) {
            let best = ranges[0][0];
            ranges.forEach(r => [r[0], r[1]].forEach(edge => { if (Math.abs(edge - t) < Math.abs(best - t)) { best = edge; } }));
            t = best;
        }
        s.seeking = true;
        s.time = t;
        queueFire(el, 'seeking');
        queue(el, () => { s.seeking = false; fire(el, 'timeupdate'); fire(el, 'seeked'); });
    }

    const ended = s => s.readyState > 0 && isFinite(s.duration) && s.time >= s.duration;

    function def(name, get, set) {
        Object.defineProperty(proto, name, { configurable: true, enumerable: true, get, set });
    }
    const srcGetter = Object.getOwnPropertyDescriptor(proto, 'src').get;
    def('src', srcGetter, function (v) { this.setAttribute('src', v); });
    const setAttribute = window.Element.prototype.setAttribute;
    proto.setAttribute = function (name, value) {
        setAttribute.call(this, name, value);
        if (String(name).toLowerCase() === 'src') {
            load(this);
        }
    };
    proto.load = function () { load(this); };
    def('currentSrc', function () { return st(this).url; });
    def('networkState', function () { return st(this).networkState; });
    def('readyState', function () { return st(this).readyState; });
    def('duration', function () { return st(this).duration; });
    def('paused', function () { return st(this).paused; });
    def('seeking', function () { return st(this).seeking; });
    def('ended', function () { return ended(st(this)); });
    def('error', function () { return st(this).error; });
    def('seekable', function () { return timeRanges(window, seekableList(this)); });
    def('buffered', function () { return timeRanges(window, st(this).buffered); });
    def('currentTime', function () {
        const s = st(this);
        return s.readyState === 0 && s.defaultStart ? s.defaultStart : s.time;
    }, function (v) {
        const s = st(this);
        if (s.readyState === 0) {
            s.defaultStart = Number(v) || 0;
        } else {
            seek(this, v);
        }
    });
    function rateProp(name) {
        def(name, function () { return st(this)[name]; }, function (v) {
            const s = st(this);
            v = Number(v);
            if (s[name] !== v) {
                s[name] = v;
                queueFire(this, 'ratechange');
            }
        });
    }
    rateProp('playbackRate');
    rateProp('defaultPlaybackRate');
    def('volume', function () { return st(this).volume; }, function (v) {
        const s = st(this);
        v = Number(v);
        if (!(v >= 0 && v <= 1)) {
            throw new window.DOMException('The volume provided (' + v + ') is outside the range [0, 1].', 'IndexSizeError');
        }
        if (s.volume !== v) {
            s.volume = v;
            queueFire(this, 'volumechange');
        }
    });
    def('muted', function () { return st(this).muted; }, function (v) {
        const s = st(this);
        if (s.muted !== !!v) {
            s.muted = !!v;
            queueFire(this, 'volumechange');
        }
    });
    def('preservesPitch', function () { return st(this).preservesPitch; }, function (v) { st(this).preservesPitch = !!v; });

    proto.play = function () {
        const el = this, s = st(el);
        if (s.error && s.error.code === 4) {
            return window.Promise.reject(domError('NotSupportedError', 'The element has no supported sources.'));
        }
        const name = typeof media.playRejects === 'function' ? media.playRejects(key(s)) : media.playRejects;
        if (name && name !== 'NotSupportedError') {
            return window.Promise.reject(domError(name, 'play() refused: ' + name));
        }
        const promise = new window.Promise((resolve, reject) => s.pending.push({ resolve, reject }));
        if (name === 'NotSupportedError') {
            s.gen++; // the source never loads
            s.readyState = 0;
        }
        if (ended(s)) {
            seek(el, 0);
        }
        if (s.paused) {
            s.paused = false;
            queueFire(el, 'play');
            if (s.readyState <= 2) {
                queueFire(el, 'waiting');
            } else {
                queue(el, () => { fire(el, 'playing'); settle(s); });
            }
        } else if (s.readyState >= 3) {
            queue(el, () => settle(s));
        }
        if (name === 'NotSupportedError') {
            queue(el, () => failSource(el, 4));
        }
        return promise;
    };

    proto.pause = function () {
        const s = st(this);
        if (!s.paused) {
            s.paused = true;
            settle(s, domError('AbortError', 'The play() request was interrupted by a call to pause().'));
            queueFire(this, 'timeupdate');
            queueFire(this, 'pause');
        }
    };

    media.state = st;
    media.metadata = (el, seconds, hold) => queue(el, () => gotMetadata(el, seconds, hold));
    media.data = el => queue(el, () => gotData(el));
    media.setBuffered = (el, list) => { st(el).buffered = list; };
    media.setSeekable = (el, list) => { st(el).seekable = list; };
    media.advance = function (el, seconds) {
        const s = st(el);
        s.time += seconds;
        if (isFinite(s.duration)) {
            s.time = Math.min(s.time, s.duration);
        }
        fire(el, 'timeupdate');
    };
    media.finish = function (el, at) {
        const s = st(el);
        if (at != null) {
            s.time = at;
        }
        if (at != null || !isFinite(s.duration)) {
            if (s.duration !== s.time) {
                s.duration = s.time;
                fire(el, 'durationchange');
            }
        } else {
            s.time = s.duration;
        }
        fire(el, 'timeupdate');
        if (!s.paused) {
            s.paused = true;
            fire(el, 'pause');
        }
        fire(el, 'ended');
    };
    media.fail = (el, code) => failSource(el, code);
    media.audio = installFakeAudioContext(window);
    return media;
}

// jellyfin-web's utils/events.ts: listeners live on the object (_callbacks) and get ({type}, ...args), `this` the object.
function makeEvents() {
    function callbacks(obj, type) {
        if (!obj) {
            throw new Error('obj cannot be null!');
        }
        obj._callbacks = obj._callbacks || {};
        obj._callbacks[type] = obj._callbacks[type] || [];
        return obj._callbacks[type];
    }
    return {
        on(obj, type, fn) { callbacks(obj, type).push(fn); },
        off(obj, type, fn) {
            const list = callbacks(obj, type);
            const i = list.indexOf(fn);
            if (i !== -1) {
                list.splice(i, 1);
            }
        },
        trigger(obj, type, args) {
            const eventArgs = [{ type }].concat(args || []);
            callbacks(obj, type).slice(0).forEach(fn => fn.apply(obj, eventArgs));
        }
    };
}

function eventsOf(window) {
    if (!window.Events) {
        window.Events = makeEvents();
    }
    return window.Events;
}

// jellyfin-web's appSettings: the device's settings, strings (map).
function makeAppSettings(settings) {
    const map = new Map(Object.entries(settings || {}).map(([k, v]) => [k, String(v)]));
    return {
        map,
        get: k => (map.has(k) ? map.get(k) : null),
        set: (k, v) => { map.set(k, v == null ? v : String(v)); }
    };
}

function makeDeps(window, pm, extra) {
    extra = extra || {};
    const features = new Set(extra.features || []);
    const noop = () => {};
    const deps = {
        events: eventsOf(window),
        loading: { show: noop, hide: noop },
        appSettings: makeAppSettings(extra.settings),
        playbackManager: pm,
        globalize: { translate: k => k, loadStrings: () => Promise.resolve() },
        appHost: {
            profileCalls: [],
            supports: f => features.has(f),
            getDeviceProfile(item, options) {
                deps.appHost.profileCalls.push({ item, options });
                return window.Promise.resolve(typeof extra.profile === 'function' ? extra.profile(item, options) : extra.profile);
            }
        },
        appRouter: { show: noop, back: noop },
        inputManager: { on: noop, off: noop },
        toast: noop,
        confirm: () => Promise.resolve(),
        dashboard: {},
        ServerConnections: { getApiClient: () => null, currentApiClient: () => null }
    };
    return deps;
}

// jellyfin-web 12.4's pluginManager (components/pluginManager.js), as far as its list goes: register(plugin) is the end of
// its loadPlugin (#register, 116-119), the plugin in the list and 'registered' triggered.
function makePluginManager(window) {
    const Events = eventsOf(window);
    const pluginManager = {
        pluginsList: [],
        register(plugin) {
            pluginManager.pluginsList.push(plugin);
            Events.trigger(pluginManager, 'registered', [plugin]);
        },
        ofType: type => pluginManager.pluginsList.filter(plugin => plugin.type === type)
    };
    return pluginManager;
}

function getMediaError(e) {
    return e && e.name === 'NotSupportedError' ? 'MEDIA_NOT_SUPPORTED' : 'PLAYER_ERROR';
}

function makePlaybackManager(window, player, options) {
    options = options || {};
    const Events = eventsOf(window);
    const base = 'http://srv/', serverUrl = path => base + path.replace(/^\//, '');
    // A server round trip, on a timer of options.delay; a named one waits instead while its gate is held (Gates, below).
    // fails: a failed step is modelled (pm.release(name, error)), where 12.4 handles the failure
    const gates = {};
    ['items', 'precheck', 'playbackInfo', 'user', 'changeInfo', 'stopEncoding', 'bitrate'].forEach(name => {
        gates[name] = { held: false, waiting: [], fails: name === 'items' || name === 'playbackInfo' };
    });
    const gateOf = name => {
        if (!Object.prototype.hasOwnProperty.call(gates, name)) {
            throw new Error('no gate named ' + name);
        }
        return gates[name];
    };
    (options.hold || []).forEach(name => { gateOf(name).held = true; });
    const later = (v, gate) => new window.Promise((resolve, reject) => {
        if (gate && gates[gate].held) {
            gates[gate].waiting.push({ resolve: () => resolve(v), reject });
        } else {
            window.setTimeout(() => resolve(v), options.delay || 0);
        }
    });
    const errorDelay = options.errorDelay != null ? options.errorDelay : 100;
    let current = null;          // _currentPlayer
    let target = null;           // currentTargetInfo's id, kept apart from _currentPlayer
    let targetInfo = null;       // currentTargetInfo of another device's player (a local player's isn't kept)
    let pairingId = null;        // currentPairingId, with a list: the target trySetActivePlayer pairs with
    let playNextAfterEnded = true;
    let sessions = 0;
    const pm = {
        player: null, reports: [], stops: [], stopCalls: 0, streamInfos: [], changes: [], nativeSeeks: [], errors: [], messages: [],
        playbackInfos: [], profiles: [], percentSeeks: [], msSeeks: [], playlist: [], index: -1, videoPlays: [], jellyfinPlays: [], failedPlays: [], failedChanges: []
    };
    // The players whose progress timer runs (the header's pm.progress()); not read without a list.
    const ticking = new Set();
    // options.players: a list of local players in place of the one player (the header's table).
    const listed = options.players != null;
    let detectBitrate = () => undefined; // with a list: the quality of a play (tools/fake-jellyfin-streams.js), set at the end
    const loading = (listed && options.loading) || { show() {}, hide() {} };
    // The list: `players` is the array pm.getPlayers() gives out (12.4's own, 1030-1032), which a suite may change;
    // `known` is every player the manager was given, whatever became of that array.
    const players = [], known = new Set();
    const notModelled = what => new Error('not modelled: ' + what);
    // enableLocalPlaylistManagement (42-48): whether the manager keeps this player's queue. Not one with a queue of its
    // own (getPlaylist: the Android app's ExoPlayer), nor another device's: those are asked, or told, instead.
    const manages = p => !listed || (!p.getPlaylist && p.isLocalPlayer);
    if (listed) {
        if (!Array.isArray(options.players)) {
            throw new TypeError('options.players must be an array');
        }
        if (player !== null) {
            throw new Error('with options.players the second argument must be null');
        }
        ['jellyfinPlayer', 'videoPlayer', 'remotePlayers'].forEach(name => {
            if (options[name]) {
                throw new Error('options.' + name + ' cannot be used with options.players');
            }
        });
        // The queue is 12.4's queue manager (732); pm.playlist and pm.index read it, and set it as a test does.
        const queue = pm._playQueueManager = makePlayQueueManager();
        Object.defineProperties(pm, {
            playlist: { enumerable: true, get: () => queue._playlist, set: items => { markEntries(items); queue._playlist = items; } },
            index: { enumerable: true, get: () => queue.getCurrentPlaylistIndex(), set: i => queue.setPlaylistIndex(i) }
        });
        // each player, before any is set up (at the end, below): a list that is refused leaves its players as they were
        options.players.forEach(p => {
            refusePlayer(p);
            players.push(p);
            known.add(p);
        });
    }
    // jellyfin-web makes _currentPlayer in setCurrentPlayerInternal, when a player first becomes current (or none does):
    // a fresh page has no such property until then.
    // A page's own setting of _currentPlayer: with a list, a player that is not in it is refused.
    const set = v => { current = listed && v ? inList(v) : v; };
    // With a list, a page's setting made before the property exists is a plain property: plain() gives its descriptor,
    // and adopt() reads it as 12.4 reads its field (the header's refusal row), through cur(), below.
    const plain = () => {
        const d = listed && Object.getOwnPropertyDescriptor(pm, '_currentPlayer');
        return d && 'value' in d ? d : null;
    };
    const hold = () => Object.defineProperty(pm, '_currentPlayer', { enumerable: true, get: () => current, set });
    function adopt() {
        const d = plain();
        if (d) {
            hold();
            set(d.value);
        }
    }
    // The current player, wherever the manager reads it (12.4 reads its field there).
    const cur = () => {
        adopt();
        return current;
    };
    function setCurrent(p, info) {
        const previous = cur(), previousTarget = target;
        if (p && !info && !p.isLocalPlayer) {
            throw new Error('targetInfo cannot be null');
        }
        pairingId = null;
        if (!('_currentPlayer' in pm)) {
            hold();
        }
        current = p;
        targetInfo = p && info ? info : null;
        target = targetInfo ? targetInfo.id : (p ? p.id : null);
        if (listed) { // 973-979
            if (previous) {
                pm.endPlayerUpdates(previous);
            }
            if (p) {
                pm.beginPlayerUpdates(p);
            }
        }
        // setCurrentPlayerInternal's triggerPlayerChange: [new player, target, previous player], none when neither is one,
        // nor to the target it held already (a local player's target is given as null here)
        if ((p || previous) && !(target && target === previousTarget)) {
            Events.trigger(pm, 'playerchange', [p, targetInfo, previous]);
            if (!listed) {
                movePlayback(p, previous);
            }
        }
    }
    const movePlayback = (to, from) => {
        if (from && from.isLocalPlayer && to && !to.isLocalPlayer) {
            transferPlayback(from, to);
        }
    };
    if (listed) { // its listener (31-46), before any other
        Events.on(pm, 'playerchange', (e, to, info, from) => movePlayback(to, from));
    }
    // remotecontrolautoplay.js, which 12.4 loads wherever another device can be controlled (index.jsx 185-188): on a
    // 'playerchange' from a local player to another device's, what the local one plays goes on there: its queue read,
    // it stopped, then a play of the queue's ids from its item and place (5-29), which is the new player's play().
    // Nothing loaded: nothing. Without a list, only for the player attached and Jellyfin's own, whose place isn't
    // modelled: 0. A remote stand-in without play() is asked nothing (12.4's all have one, and the play would reject with
    // nobody to hear it).
    function whatPlays(p) {
        if (listed) {
            const state = pm.getPlayerState(p);
            return { item: state.NowPlayingItem, startPositionTicks: (state.PlayState || {}).PositionTicks || 0 };
        }
        const item = (p === player || p === own) && held(p, 'item');
        return { item, startPositionTicks: item && p === player ? pm.getPlayerState(p).PlayState.PositionTicks : 0 };
    }
    function transferPlayback(from, to) {
        const { item, startPositionTicks } = whatPlays(from);
        if (!item) {
            return;
        }
        pm.getPlaylist(from).then(playlist => {
            const ids = playlist.map(i => i.Id);
            pm.stop(from).then(() => {
                if (to.play) {
                    pm.play({ ids, serverId: item.ServerId, startPositionTicks, startIndex: ids.indexOf(item.Id) }, to);
                }
            });
        });
    }
    // removeCurrentPlayer (playbackmanager.js 945-951): a player that stops with nothing next is no longer current only
    // if it is the current one (by id), or none is: another player's stop leaves the current one in place.
    function removeCurrentPlayer(p) {
        if (!cur() || p.id === cur().id) {
            setCurrent(null);
        }
    }
    // jellyfin-web's (playbackmanager.js setActivePlayer 805-825, trySetActivePlayer 827-866): 'localplayer' with a local
    // player current does nothing; with none, or another device's, no player is current (and no target is held);
    // trySetActivePlayer('localplayer') does nothing.
    // A player, or its name among options.remotePlayers (none by that name: 'null player'), becomes current with its
    // target: at once with setActivePlayer, a turn later with trySetActivePlayer (its pairing: a session's resolves at
    // once; autocast.js and the cast menu use it, with the player's name). A local player needs no target given.
    const isLocalName = p => p === 'localplayer' || p.name === 'localplayer';
    const named = p => {
        const found = typeof p === 'string' ? (listed ? players : options.remotePlayers || []).find(r => r.name === p) : p;
        if (!found) {
            throw new Error('null player');
        }
        return listed ? inList(found) : found;
    };
    pm.setActivePlayer = function (p, info) {
        if (isLocalName(p)) {
            if (!(cur() && cur().isLocalPlayer)) {
                setCurrent(null);
            }
            return;
        }
        setCurrent(named(p), info);
    };
    pm.trySetActivePlayer = function (p, info) {
        if (isLocalName(p)) {
            return;
        }
        p = named(p);
        const id = info.id; // jellyfin-web reads the target's id at once (a missing target throws)
        if (!listed) {
            window.Promise.resolve().then(() => setCurrent(p, info));
            return;
        }
        if (pairingId === id) { // 845-847: the target is being paired with already
            return;
        }
        pairingId = id;
        const paired = p.tryPair ? p.tryPair(info) : window.Promise.resolve();
        Events.trigger(pm, 'pairing');
        paired.then(() => {
            Events.trigger(pm, 'paired');
            setCurrent(p, info);
        }, () => {
            Events.trigger(pm, 'pairerror');
            if (pairingId === id) {
                pairingId = null;
            }
        });
    };
    // The current player's name with its target's id, device and commands (a local player's target is itself).
    pm.getPlayerInfo = function () {
        if (!cur()) {
            return null;
        }
        const t = targetInfo || { id: cur().id, supportedCommands: [] };
        return { name: cur().name, isLocalPlayer: cur().isLocalPlayer, id: t.id, deviceName: t.deviceName, playableMediaTypes: t.playableMediaTypes, supportedCommands: t.supportedCommands };
    };

    // ---- the server's PlaybackInfo, and createStreamInfo
    // A Video (MediaType) is answered as a video: its container, video and audio codecs, its own profiles and URLs. Any
    // other item as an audio one.
    // Without a list of players a value is one name (a container of several is none the profile takes).
    const profileTakes = listed ? takesAny : (wanted, value) => !wanted || names(wanted).includes(value);
    const directPlays = (profile, type) => ((profile && profile.DirectPlayProfiles) || []).filter(d => d.Type === type);
    // By its container and its streams' codecs. As the server's, a file without an audio stream has no audio codec to
    // check, and one without a video stream is none that a list of video codecs takes (SB 1356-1375).
    function directPlayable(profile, type, container, { audio, video }) {
        return directPlays(profile, type).find(d => profileTakes(d.Container, container)
            && (!audio || profileTakes(d.AudioCodec, audio.Codec)) && (type !== 'Video' || profileTakes(d.VideoCodec, video && video.Codec)));
    }
    function transcodingProfile(profile, type) {
        const mine = ((profile && profile.TranscodingProfiles) || []).filter(t => t.Type === type);
        return mine.find(t => t.Context === 'Streaming') || mine[0] || (type === 'Video'
            ? { Container: 'ts', VideoCodec: 'h264', AudioCodec: 'aac', Protocol: 'hls' }
            : { Container: 'mp3', AudioCodec: 'mp3', Protocol: 'http' });
    }
    function playbackInfo(item, profile, q) {
        const video = item.MediaType === 'Video', type = video ? 'Video' : 'Audio';
        const id = item.Id;
        let container = (item.Container || (video ? 'mp4' : 'm4b')).toLowerCase();
        const codec = (item.AudioCodec || 'aac').toLowerCase(), videoCodec = video ? (item.VideoCodec || 'h264').toLowerCase() : null;
        const made = video ? [{ Type: 'Video', Codec: videoCodec, Index: 0 }, { Type: 'Audio', Codec: codec, Index: 1 }]
            : [{ Type: 'Audio', Codec: codec, Index: 0 }];
        const picked = listed ? pickTracks(item, profile, q, made) : { streams: made, audio: made[made.length - 1], video: made[0] };
        const asked = { audioStreamIndex: q.audioStreamIndex, subtitleStreamIndex: q.subtitleStreamIndex, maxBitrate: q.maxBitrate }; // with a list
        let answer = options.answer ? options.answer(item, Object.assign({ profile, startTicks: q.startTicks, enableDirectPlay: q.enableDirectPlay, method: q.method }, asked)) : null;
        answer = typeof answer === 'string' ? { method: answer } : (answer || {});
        const canTranscode = item.SupportsTranscoding !== false;
        // the profile that direct-plays it, unless something bars every direct play
        const plays = picked.barred ? null : directPlayable(profile, type, container, picked);
        let method = answer.method || q.method || (plays ? 'DirectPlay' : 'Transcode');
        if (q.enableDirectPlay === false && canTranscode) {
            method = 'Transcode';
        }
        // A video's source names one of its containers: the first that the profile direct-playing it takes, or for a
        // transcode that any profile takes (SB 408-435, 743-748, 843).
        if (listed && video) {
            const by = plays && method === 'DirectPlay' ? [plays] : directPlays(profile, type);
            container = names(container).find(c => by.some(d => takesAny(d.Container, c))) || container;
        }
        const source = {
            Id: q.mediaSourceId || id, Path: item.Path || (video ? '/movies/' : '/books/') + id + '.' + container, Container: container,
            RunTimeTicks: item.RunTimeTicks, IsRemote: !!item.IsRemote, Protocol: item.IsRemote ? 'Http' : 'File', ETag: 'etag' + id,
            MediaStreams: picked.streams,
            DefaultAudioStreamIndex: picked.audio && !picked.unnamed ? picked.audio.Index : undefined,
            SupportsDirectPlay: method === 'DirectPlay', SupportsDirectStream: false, SupportsTranscoding: canTranscode
        };
        if (picked.subtitleIndex != null) {
            source.DefaultSubtitleStreamIndex = picked.subtitleIndex;
        }
        if (q.mediaSourceId && q.mediaSourceId !== id) {
            source.hasAlternateVersions = true; // 3019-3021
        }
        if (method === 'Transcode' && canTranscode) {
            const tp = transcodingProfile(profile, type), tc = tp.Container, protocol = tp.Protocol || 'http';
            const query = 'DeviceId=dev1&MediaSourceId=' + source.Id + '&PlaySessionId=ps' + (++sessions) + '&api_key=token&AudioCodec='
                + (tp.AudioCodec || tc) + (video ? '&VideoCodec=' + (tp.VideoCodec || 'h264') : '')
                + '&TranscodingContainer=' + tc + '&TranscodingProtocol=' + protocol
                + '&StartTimeTicks=' + (q.startTicks || 0) + (answer.copyTimestamps ? '&CopyTimestamps=true' : '')
                + (listed && video ? trackQuery(picked) : '') + '&TranscodeReasons=ContainerNotSupported'
                // MediaInfoHelper.cs (12.4) 327-335: added after the URL when the request says so (null is true)
                + (q.allowVideoStreamCopy === false ? '&allowVideoStreamCopy=false' : '')
                + (q.allowAudioStreamCopy === false ? '&allowAudioStreamCopy=false' : '');
            // StreamInfo.ToUrl (12.4, MediaBrowser.Model/Dlna/StreamInfo.cs 885-908): /audio/ or /videos/, then <id>/master.m3u8
            // for HLS, else <id>/stream.<container>; an audio item's progressive one keeps /Audio/ here (the header says why)
            const folder = video ? '/videos/' : '/audio/';
            source.TranscodingUrl = (protocol === 'hls' ? folder + id + '/master.m3u8?'
                : (video ? folder : '/Audio/') + id + '/stream.' + tc + '?') + query;
            source.TranscodingSubProtocol = protocol;
            source.TranscodingContainer = tc;
        }
        pm.playbackInfos.push(Object.assign({ itemId: id, startTicks: q.startTicks, enableDirectPlay: q.enableDirectPlay, method, source }, asked));
        return source;
    }
    // With a list, the tracks the server picks (12.4's server; SB: MediaBrowser.Model/Dlna/StreamBuilder.cs, MS:
    // MediaBrowser.Model/Dto/MediaSourceInfo.cs), from the item's own streams (MediaStreams; made when it has none) and
    // defaults:
    // - streams;
    // - video, the first video stream (MS 132-144);
    // - audio, the stream of the index asked for, else the default one, else the first (MS 175-207);
    // - subtitleIndex, and subtitle, its stream if there is one. A track asked for counts only when the media source is
    //   named too (MediaInfoHelper.cs 215-220);
    // - barred: no direct play, whatever the profile's containers and codecs. For a bitrate over the quality asked for (an
    //   item without a Bitrate counts as 40 Mbps, a remote one is never over); for subtitles to burn in (DeliveryMethod
    //   'Encode', which the item's stream says itself here: SB 1321-1332); for a second audio track (MS 244-261) where the
    //   profile refuses one, as that of a browser that can't switch the element's tracks does (IsSecondaryAudio:
    //   browserDeviceProfile.js 990-1047).
    // For an audio item it reads no track asked for, and its answer names none (unnamed; SB 78-225).
    // Left out: with no audio track asked for, 12.4 may direct-play a film on another of its audio tracks, one whose codec
    // the profile takes, by the user's language settings (SB 672-708, 1364-1376). Here only the one track counts, so an
    // item whose default track the profile does not take is transcoded; a test gives the item the DefaultAudioStreamIndex
    // the server would choose.
    function pickTracks(item, profile, q, made) {
        const streams = item.MediaStreams ? item.MediaStreams.map(s => Object.assign({}, s)) : made;
        const audios = streams.filter(s => s.Type === 'Audio');
        const audioOf = index => audios.find(s => index != null && s.Index === index) || audios.find(s => s.IsDefault) || audios[0];
        const over = !item.IsRemote && q.maxBitrate > 0 && (item.Bitrate || 40000000) > q.maxBitrate;
        if (item.MediaType !== 'Video') {
            return { streams, audio: audioOf(null), unnamed: true, barred: over };
        }
        const pick = (asked, own) => (q.mediaSourceId && asked != null ? asked : own);
        const audio = audioOf(pick(q.audioStreamIndex, item.DefaultAudioStreamIndex));
        const subtitleIndex = pick(q.subtitleStreamIndex, item.DefaultSubtitleStreamIndex);
        const subtitle = streams.find(s => s.Type === 'Subtitle' && s.Index === subtitleIndex);
        const second = !!audio && !audio.IsExternal && audio !== audios.find(s => !s.IsExternal) && refusesSecond(profile, audio);
        return { streams, audio, video: streams.find(s => s.Type === 'Video'), subtitleIndex, subtitle, barred: over || second || (!!subtitle && subtitle.DeliveryMethod === 'Encode') };
    }
    // The tracks in a transcode's address (StreamInfo.ToUrl, MediaBrowser.Model/Dlna/StreamInfo.cs 949-959): the subtitles
    // unless they come beside the stream.
    const trackQuery = ({ audio, subtitle }) => (audio ? '&AudioStreamIndex=' + audio.Index : '')
        + (subtitle && subtitle.DeliveryMethod !== 'External' ? '&SubtitleStreamIndex=' + subtitle.Index : '');
    const refusesSecond = (profile, audio) => ((profile && profile.CodecProfiles) || []).some(c => c.Type === 'VideoAudio'
        && takesAny(c.Codec, audio.Codec)
        && (c.Conditions || []).some(on => on.Property === 'IsSecondaryAudio' && on.Value === 'false'));
    // What 12.4 plays an Audio item from without asking the server (getPlaybackInfo 419-431, 309-356): its universal
    // address, no tracks, unless the player says useServerPlaybackInfoForAudio, as DogEar's does. Limits of a profile's
    // CodecProfiles (276-303) are left out, and a profile without an audio transcoding profile, on which 12.4 throws, gets
    // transcodingProfile's.
    function universalSource(item, profile, q) {
        const tp = transcodingProfile(profile, 'Audio');
        const containers = directPlays(profile, 'Audio').map(d => d.Container + (d.AudioCodec ? '|' + d.AudioCodec : '')).join();
        const query = { UserId: 'user1', DeviceId: 'dev1', MaxStreamingBitrate: q.maxBitrate, Container: containers, TranscodingContainer: tp.Container,
            TranscodingProtocol: tp.Protocol, AudioCodec: tp.AudioCodec, ApiKey: 'token', PlaySessionId: ++sessions, StartTimeTicks: q.startTicks || 0,
            EnableRedirection: true, EnableRemoteMedia: false };
        return {
            StreamUrl: base + 'Audio/' + item.Id + '/universal?' + Object.keys(query).filter(k => query[k] != null && query[k] !== '')
                .map(k => k + '=' + encodeURIComponent(query[k])).join('&'),
            Id: item.Id, MediaStreams: [], RunTimeTicks: item.RunTimeTicks
        };
    }
    // The media source for a play or a change of stream on p. An Audio item once given to a player with its own queue
    // keeps the source it was given with (PresetMediaSource, 432-436; setStreamUrls), for a player that asks the server.
    const sourceFor = (p, item, profile, q) => (listed && item.MediaType === 'Audio' && !p.useServerPlaybackInfoForAudio
        ? universalSource(item, profile, q) : (listed && item.PresetMediaSource) || playbackInfo(item, profile, q));
    // setStreamUrls (401-417, 358-399): each Audio item given to a player with its own queue, with its universal address,
    // from the start position for the first item.
    const setStreamUrls = (items, profile, maxBitrate, startTicks) => window.Promise.resolve().then(() => {
        for (let i = 0; i < items.length; i++) {
            if (items[i].MediaType === 'Audio') {
                items[i].PresetMediaSource = universalSource(items[i], profile, { maxBitrate, startTicks: i ? 0 : startTicks });
            }
        }
    });
    // getMimeType (12.4's playbackmanager.js 183-216) for a video; an audio item's stays audio/<container> here.
    const VIDEO_MIME = { mkv: 'video/x-matroska', m4v: 'video/mp4', mov: 'video/quicktime', mpg: 'video/mpeg', flv: 'video/x-flv' };
    const mimeOf = (item, container) => (item.MediaType === 'Video'
        ? VIDEO_MIME[(container || '').toLowerCase()] || 'video/' + (container || '').toLowerCase() : 'audio/' + (container || ''));
    // getTextTracks (2954-2985): the subtitles beside the stream, at the address the item's stream gives
    // (DeliveryUrl; without one, no address).
    const textTracks = source => source.MediaStreams.filter(s => s.Type === 'Subtitle' && s.DeliveryMethod === 'External').map(s => ({
        url: s.IsExternalUrl || !s.DeliveryUrl ? s.DeliveryUrl : serverUrl(s.DeliveryUrl),
        language: s.Language || 'und', isDefault: s.Index === source.DefaultSubtitleStreamIndex, index: s.Index, format: s.Codec
    }));
    function createStreamInfo(item, source, startPosition) {
        let url, playMethod = 'Transcode', offset = 0, mimeType = mimeOf(item, source.Container);
        if (source.enableDirectPlay) {
            url = source.Path;
            playMethod = 'DirectPlay';
        } else if (source.StreamUrl) {
            url = source.StreamUrl; // 2868-2871: still 'Transcode'
        } else if (source.SupportsDirectPlay || source.SupportsDirectStream) {
            // 2884-2901: Videos/ for a video
            url = base + (item.MediaType === 'Video' ? 'Videos/' : 'Audio/') + item.Id + '/stream.' + source.Container
                + '?Static=true&mediaSourceId=' + source.Id
                + '&deviceId=dev1&ApiKey=token' + (source.ETag ? '&Tag=' + source.ETag : '');
            playMethod = source.SupportsDirectPlay ? 'DirectPlay' : 'DirectStream';
        } else if (source.SupportsTranscoding) {
            url = serverUrl(source.TranscodingUrl);
            if (source.TranscodingSubProtocol === 'hls') {
                mimeType = 'application/x-mpegURL';
            } else {
                mimeType = mimeOf(item, source.TranscodingContainer);
                if (url.toLowerCase().indexOf('copytimestamps=true') === -1) {
                    offset = startPosition || 0;
                }
            }
        }
        const session = /[?&]playSessionId=([^&#]*)/i.exec(url || '');
        return {
            url, mimeType, transcodingOffsetTicks: offset, playMethod, playerStartPositionTicks: startPosition, item,
            mediaSource: source, textTracks: textTracks(source), tracks: textTracks(source), mediaType: item.MediaType, liveStreamId: source.LiveStreamId,
            playSessionId: session ? session[1] : '', title: item.Name
        };
    }

    // ---- state and reports
    // Each works on the player it is given, as jellyfin-web's (getCurrentTicks 2272, canPlayerSeek 1686, getPlayerState
    // 2181, sendProgressUpdate 3772, onPlaybackStarted 3361, changeStream 1712, setSrcIntoPlayer 1803).
    function getCurrentTicks(p) {
        let t = Math.floor(10000 * p.currentTime());
        if (p.streamInfo) {
            t += p.streamInfo.transcodingOffsetTicks || 0;
        }
        return t;
    }
    function canPlayerSeek(p) {
        if ((p.streamInfo.url || '').toLowerCase().indexOf('.m3u8') !== -1) {
            return true;
        }
        if (p.seekable) {
            return p.seekable();
        }
        return dataOf.method(p) === 'Transcode' ? false : p.duration(); // self.playMethod, 1703
    }
    const need = p => {
        if (!p) {
            throw new Error('player cannot be null');
        }
        return p;
    };
    // getPlayerData (2163-2179), which keeps a player's data by its name: here the player itself.
    function playerData(p) {
        if (!need(p).name) {
            throw new Error('player name cannot be null');
        }
        return p;
    }
    // A player's streamInfo, by key.
    const held = (p, key) => (p.streamInfo ? p.streamInfo[key] : null);
    // What the manager reads of a player besides the player's own answers: from its player data without a list; with
    // one, through the manager's methods (the header's table).
    const dataOf = listed ? {
        item: p => pm.currentItem(p), source: p => pm.currentMediaSource(p), rate: p => pm.getPlaybackRate(p),
        ranges: p => pm.getBufferedRanges(p), method: p => pm.playMethod(p), session: p => pm.playSessionId(p)
    } : {
        item: p => held(p, 'item'), source: p => held(p, 'mediaSource'), method: p => held(p, 'playMethod'),
        session: p => held(p, 'playSessionId'),
        rate: p => (p.getPlaybackRate ? p.getPlaybackRate() : null), ranges: p => (p.getBufferedRanges ? p.getBufferedRanges() : [])
    };
    // getPlayerState (2181-2244): for the item and the media source given, else the player's. One the manager keeps no
    // queue of gives its own, if it can (2188-2190); what is asked of it otherwise, it may not have (the Android app's
    // ExoPlayer has no getRepeatMode: a TypeError).
    function getPlayerState(p, item, source) {
        if (!manages(p) && p.getPlayerState) {
            return p.getPlayerState();
        }
        item = item || dataOf.item(p);
        source = source || dataOf.source(p);
        const ps = {
            VolumeLevel: p.getVolume(), IsMuted: p.isMuted(), IsPaused: p.paused(), PositionTicks: getCurrentTicks(p),
            PlaybackRate: dataOf.rate(p), BufferedRanges: dataOf.ranges(p),
            PlayMethod: dataOf.method(p), PlaySessionId: dataOf.session(p)
        };
        const state = { PlayState: ps };
        if (source) {
            ps.MediaSourceId = source.Id;
            state.NowPlayingItem = { RunTimeTicks: source.RunTimeTicks };
            ps.CanSeek = (source.RunTimeTicks || 0) > 0 || canPlayerSeek(p);
        }
        if (item) {
            const now = Object.assign({}, item, source ? { RunTimeTicks: source.RunTimeTicks } : {});
            now.RunTimeTicks = now.RunTimeTicks || p.duration() * 10000;
            state.NowPlayingItem = now;
        }
        if (listed) { // 2203-2224, through the manager's methods
            Object.assign(ps, {
                RepeatMode: pm.getRepeatMode(p), ShuffleMode: pm.getQueueShuffleMode(p), MaxStreamingBitrate: pm.getMaxStreamingBitrate(p),
                PlaybackStartTimeTicks: pm.playbackStartTime(p), SubtitleStreamIndex: pm.getSubtitleStreamIndex(p),
                SecondarySubtitleStreamIndex: pm.getSecondarySubtitleStreamIndex(p), AudioStreamIndex: pm.getAudioStreamIndex(p),
                PlaylistItemId: pm.getCurrentPlaylistItemId(p)
            });
        }
        state.MediaSource = source;
        return state;
    }
    // jellyfin-web's onPlaybackStopped (3534-3612) and onPlaybackError (3496-3532) are a player's event handlers,
    // applied to the player the event is on (Events.trigger does that; a direct call names it with call()). With a
    // list they work for that player, as 12.4's; without one for the player attached, whichever the event came on (a
    // player pm.attach replaced still has its handlers). The same holds where work goes on after a wait (a device
    // profile, a stop, a player's play()) or after an event the manager triggers: without a list it goes on for the
    // player attached by then.
    const attachedOr = p => (listed ? p : player);
    // The manager's own read of a player's state. With a list it goes through the manager, as 12.4's does
    // (self.getPlayerState: 3388, 3544, 3615, 3777), so a wrapper on pm.getPlayerState sees it.
    const stateOf = (p, item, source) => (listed ? pm.getPlayerState(p, item, source) : getPlayerState(p));
    // reportPlayback (79-104). queueOf: the player whose queue the report carries too (addPlaylistToPlaybackReport,
    // 106-129), with a list; one with its own queue is asked for it at once (getPlaylistSync: without one, a TypeError).
    function report(kind, state, { event = null, via = null, queueOf } = {}) {
        const item = state.NowPlayingItem;
        if (item && item.ServerId) {
            const info = Object.assign({ kind, event, via, ItemId: item.Id }, state.PlayState);
            if (listed && queueOf) {
                info.NowPlayingQueue = (manages(queueOf) ? queue().getPlaylist() : queueOf.getPlaylistSync())
                    .map(i => Object.assign({ Id: i.Id, PlaylistItemId: i.PlaylistItemId }, i.ServerId !== item.ServerId && { ServerId: i.ServerId }));
            }
            pm.reports.push(info);
        }
    }
    function sendProgressUpdate(p, event, queueOf) {
        const state = stateOf(p);
        const si = p.streamInfo;
        if (state.NowPlayingItem && si && si.started && !si.ended) {
            report('progress', state, { event, queueOf });
        }
    }

    // ---- starting, stopping, errors
    function onPlaybackStarted(p, streamInfo, source, playOptions) {
        setCurrent(p);
        p = attachedOr(p); // 'playerchange' has been heard
        p.streamInfo = streamInfo;
        streamInfo.playbackStartTimeTicks = Date.now() * 10000;
        p.audioStreamIndex = source ? source.DefaultAudioStreamIndex : null;
        if (listed) { // 3374-3382
            p.subtitleStreamIndex = source ? source.DefaultSubtitleStreamIndex : null;
            p.secondarySubtitleStreamIndex = source ? source.DefaultSecondarySubtitleStreamIndex : null;
        }
        playNextAfterEnded = true;
        announceStart(p, streamInfo, stateOf(p, streamInfo.item, streamInfo.mediaSource), playOptions);
    }
    function announceStart(p, streamInfo, state, { isFirstItem, fullscreen }) { // 3388-3400, 3419-3431
        report('start', state, { queueOf: p });
        if (listed) {
            state.IsFirstItem = isFirstItem;
            state.IsFullscreen = fullscreen;
        }
        Events.trigger(p, 'playbackstart', [state]);
        p = attachedOr(p);
        Events.trigger(pm, 'playbackstart', [p, state]);
        streamInfo.started = true;
        ticking.add(p); // 3400
    }
    // A local player with its own queue tells the manager itself what it plays, with a list: 'itemstarted' (the item, its
    // media source) and 'itemstopped' ({ item, mediaSource, nextItem, nextMediaType, positionMs }, nextItem as the queue
    // gives it, { item }). None of 12.4's players does, nor the Android app's, so there such a player never becomes
    // current and its plays are not reported.
    function onItemStarted(e, item, source) { // onPlaybackStartedFromSelfManagingPlayer (3403-3432)
        setCurrent(this);
        const playOptions = item.playOptions || { fullscreen: true };
        const { isFirstItem, fullscreen } = playOptions;
        playOptions.isFirstItem = false;
        const streamInfo = this.streamInfo = { playbackStartTimeTicks: Date.now() * 10000 };
        announceStart(this, streamInfo, stateOf(this, item, source), { isFirstItem, fullscreen });
    }
    function onItemStopped(e, { item, mediaSource, nextItem, nextMediaType, positionMs }) { // onPlaybackStoppedFromSelfManagingPlayer (3434-3475)
        ticking.delete(this);
        const state = stateOf(this, item, mediaSource);
        const info = { player: this, state, nextItem: nextItem ? nextItem.item : null, nextMediaType };
        state.NextMediaType = nextMediaType;
        this.streamInfo.ended = true;
        if (item.Id) {
            state.PlayState.PositionTicks = (positionMs || 0) * 10000;
            report('stopped', state, { via: 'stopped', queueOf: this });
        }
        state.NextItem = info.nextItem;
        Events.trigger(this, 'playbackstop', [state]);
        pm.stops.push(info);
        Events.trigger(pm, 'playbackstop', [info]);
        if (!nextItem || getPlayer(nextItem.item, nextItem.item.playOptions || { fullscreen: true }) !== this) {
            this.destroy();
            removeCurrentPlayer(this);
        }
    }
    // cancelPlayback (playbackmanager.js 2419-2428): the current player, whichever it is, destroyed and removed. For a
    // refused play (onPlaybackRejection) and for an item no player takes (playAfterBitrateDetect, 2650-2657).
    function cancelPlayback() {
        const p = cur();
        if (p) {
            p.destroy();
            removeCurrentPlayer(p);
        }
        Events.trigger(pm, 'playbackcancelled');
    }
    // onPlaybackRejection (2436-2452): cancelPlayback, then the message.
    function onPlaybackRejection(e) {
        cancelPlayback();
        pm.messages.push('ErrorDefault');
        return window.Promise.reject(e);
    }
    // getPlayer's test of one player (3057-3062, for an item of the server's)
    const canPlay = (p, item, playOptions) => p.canPlayMediaType(item.MediaType) && (!p.canPlayItem || p.canPlayItem(item, playOptions));
    // getPlayer: this player, if it takes the item (else, in jellyfin-web, another player would)
    function takes(item, playOptions) {
        return canPlay(player, item, playOptions || {});
    }
    // No player for the item (2651-2658): once the current one has stopped, the play cancelled and the message.
    const noPlayerFor = promise => promise.then(() => {
        cancelPlayback();
        loading.hide();
        pm.messages.push('ErrorPlayerNotFound');
    });
    // getPlayer (3054-3070), with a list: the first player, by priority, that takes the item. Every one is asked, as
    // 12.4's filter asks them: the local players of the manager's own getPlayers(), or only the current one when that is
    // another device's (getAutomaticPlayers, 235-246).
    function getPlayer(item, playOptions) {
        const automatic = cur() && !cur().isLocalPlayer ? [cur()] : pm.getPlayers().filter(p => p.isLocalPlayer);
        return automatic.filter(p => canPlay(p, item, playOptions))[0];
    }
    // The player for an item is one of the list's. Another, which only a suite's own pm.getPlayers() can give, was
    // never set up (its events are not heard): what refuses it, before anything plays, or null.
    const notListed = p => (p && !known.has(p) ? unlisted(p) : null);
    // What a list does not model of an item: one without an Id (12.4 plays it by its Url, 3063) and a Photo. A Book is
    // modelled: a play() that starts with one is its player's own (playOther), and one reached through the queue plays
    // by its address (playByAddress).
    function unmodelled(item) {
        if (!item.Id) {
            return notModelled('an item without an Id');
        }
        return item.MediaType === 'Photo' ? notModelled('a Photo (' + item.Id + ')') : null;
    }
    const failedPlay = (item, e) => pm.failedPlays.push({ itemId: item.Id, error: String(e && (e.message || e)) });
    // playAfterBitrateDetect with a list (2635-2658): the item's player, the current one stopped first, and with no
    // player for the item the play cancelled.
    function playWithList(item, playOptions, onStarted, maxBitrate) {
        const p = getPlayer(item, playOptions);
        const refused = notListed(p);
        if (refused) {
            throw refused; // as for an item a list does not model (playInternal): a failed play, nothing cancelled
        }
        let promise = window.Promise.resolve();
        if (cur()) {
            playNextAfterEnded = false;
            promise = onPlaybackChanging(cur(), p, item);
        }
        if (!p) {
            return noPlayerFor(promise);
        }
        return item.MediaType === 'Book' ? playByAddress(p, promise, item, playOptions, onStarted)
            : playOn(p, promise, item, playOptions, onStarted, maxBitrate);
    }
    // A Book (2660-2675, with a list; 12.4 takes an item that isn't the server's this way too, which a list refuses):
    // once the active player has stopped, its player's play() with createStreamInfoFromUrlItem's stream (161-170), no
    // device profile and no PlaybackInfo. Started once its play() resolves; a rejection (or a throw in the start) is
    // answered by stop(player), through the manager, and the error's message: no start, nothing cancelled.
    function playByAddress(p, promise, item, playOptions, onStarted) {
        return promise.then(() => {
            const streamInfo = { url: item.Url || item.Path, playMethod: 'DirectPlay', item, textTracks: [], mediaType: item.MediaType };
            streamInfo.fullscreen = playOptions.fullscreen;
            p.isChangingStream = false;
            pm.streamInfos.push(streamInfo);
            return p.play(streamInfo).then(() => {
                loading.hide();
                onStarted();
                onPlaybackStarted(attachedOr(p), streamInfo, null, playOptions);
            }).catch(errorCode => {
                pm.stop(p);
                loading.hide();
                pm.messages.push(errorCode || 'ErrorDefault');
            });
        });
    }
    // playOther (2289-2297), with a list: the player's own play(), given the options with the items; the manager does
    // nothing else (no player for it: a TypeError, the play's rejection).
    function playOther(items, o) {
        const p = getPlayer(items[o.startIndex || 0], o); // the adjusted index, as play() left it
        const refused = notListed(p);
        if (refused) {
            throw refused;
        }
        loading.hide();
        o.items = items;
        return p.play(o);
    }
    function playAfterBitrateDetect(item, playOptions, onStarted, maxBitrate) {
        if (listed) {
            return playWithList(item, playOptions, onStarted, maxBitrate);
        }
        const mine = takes(item, playOptions);
        const video = !mine && options.videoPlayer && item.MediaType === 'Video';
        let promise = window.Promise.resolve();
        if (cur()) {
            playNextAfterEnded = false;
            // the active player: Jellyfin's stand-in when it is current, else the one player, whichever is current
            promise = onPlaybackChanging(cur() === own ? own : player, mine ? player : (video ? options.videoPlayer : own), item);
        }
        if (video) {
            // the Android app's own video player: it manages its own playlist, so it never becomes current
            return promise.then(() => {
                onStarted();
                pm.videoPlays.push(item.Id);
            });
        }
        if (!mine && own) {
            // the device profile asked for its play too (a test can hold it, as for this player's); an item the server
            // refuses (refused) goes to onPlaybackRejection. Once its play resolves (12.4 lines 2770-2773): the queue set,
            // it current, 'playbackstart'.
            return window.Promise.all([promise, player.getDeviceProfile(item)]).then(() => {
                if (item.refused) {
                    throw new Error('refused by the server');
                }
                return own.play(item);
            }).then(() => {
                onStarted();
                setCurrent(own);
                playNextAfterEnded = true;
                Events.trigger(pm, 'playbackstart', [own, {}]);
            });
        }
        return mine ? playOn(player, promise, item, playOptions, onStarted) : noPlayerFor(promise);
    }
    // getItemOfMediaSource (2988-3008, at 2758): for a version other than the item (a mediaSourceId other than its Id
    // given: hasAlternateVersions, 3019-3021), a copy with the version item's Chapters and Trickplay; the version item is
    // the one fetched for playback (2680), options.library's or else one with that Id alone. Otherwise the item.
    function itemOfMediaSource(item, source) {
        if (!source.hasAlternateVersions || source.Id === item.Id) {
            return item;
        }
        const version = (options.library || {})[source.Id] || { Id: source.Id };
        return Object.assign({}, item, { Chapters: version.Chapters, Trickplay: Object.assign({}, item.Trickplay, version.Trickplay) });
    }
    // The rest of playAfterBitrateDetect (2683-2786), on the player the item goes to: once the player before it has
    // stopped (promise), its device profile, the server's PlaybackInfo, then its play().
    function playOn(p, promise, item, playOptions, onStarted, maxBitrate) {
        const startPosition = playOptions.startPositionTicks;
        return window.Promise.all([promise, p.getDeviceProfile(item), later(undefined, 'playbackInfo')]).then(r => {
            p = attachedOr(p);
            const profile = r[1];
            pm.profiles.push(profile);
            if (!manages(p)) {
                return sendList(p, profile, playOptions, maxBitrate);
            }
            if (listed) {
                playOptions.items = null; // 2719
            }
            const source = sourceFor(p, item, profile, { startTicks: startPosition, method: playOptions.method, mediaSourceId: playOptions.mediaSourceId,
                audioStreamIndex: playOptions.audioStreamIndex, subtitleStreamIndex: playOptions.subtitleStreamIndex, maxBitrate });
            // getOptimalMediaSource's supportsDirectPlay (12.4 lines 508-545 and 610-630; only for a start, not a change
            // of stream): a remote source at an http address, direct-playable, plays from that address (a browser's
            // appHost has RemoteVideo, and its host answers here).
            source.enableDirectPlay = source.SupportsDirectPlay && source.Protocol === 'Http' && /^https?:/.test(source.Path);
            if (listed) {
                // 2742-2756: no second subtitles, as only autoSetNextTracks (left out) names some
                source.DefaultSecondarySubtitleStreamIndex = -1;
            }
            const streamInfo = createStreamInfo(itemOfMediaSource(item, source), source, startPosition);
            streamInfo.fullscreen = playOptions.fullscreen;
            p.isChangingStream = false;
            if (listed) {
                p.maxStreamingBitrate = maxBitrate; // 2767
            }
            p.streamInfo = streamInfo;
            pm.streamInfos.push(streamInfo);
            const started = () => {
                onStarted();
                onPlaybackStarted(attachedOr(p), streamInfo, source, playOptions);
            };
            return p.play(streamInfo).then(() => { loading.hide(); started(); }, err => {
                started();
                window.setTimeout(() => onPlaybackError.call(p, err, { type: getMediaError(err), streamInfo }), errorDelay); // 2779
            });
        });
    }
    // sendPlaybackListToPlayer (2493-2506): a player with its own queue is given the play's items and plays them itself. The
    // manager's queue isn't set and the player isn't made current. The items are those of the play() that set the queue
    // (playWithIntros, 2365-2367): an item reached through the queue brings none, a TypeError, and the play is cancelled.
    function sendList(p, profile, { items, startPositionTicks, mediaSourceId, audioStreamIndex, subtitleStreamIndex, startIndex }, maxBitrate) {
        return setStreamUrls(items, profile, maxBitrate, startPositionTicks).then(() => {
            loading.hide();
            return p.play({ items, startPositionTicks: startPositionTicks || 0, mediaSourceId, audioStreamIndex, subtitleStreamIndex, startIndex });
        });
    }
    // runInterceptors (2458-2496), with a list and options.pluginManager: the plugins of type 'preplayintercept', lowest
    // priority first, each once the one before has let the play through, all given one copy of the play's options with
    // the item. One that refuses cancels what plays (onInterceptorRejection, 2430-2434).
    function runInterceptors(item, playOptions) {
        const o = Object.assign({}, playOptions, { mediaType: item.MediaType, item });
        const plugins = interceptors();
        return new window.Promise((resolve, reject) => {
            // As 12.4: one that returns no promise throws here. The first one's throw is a refusal; a later one's is a
            // stray rejection, and the play never settles.
            const next = i => {
                if (i >= plugins.length) {
                    resolve();
                    return;
                }
                plugins[i].intercept(o).then(() => next(i + 1), reject);
            };
            next(0);
        }).catch(() => {
            cancelPlayback();
            throw new Error('refused by an interceptor');
        });
    }
    const interceptors = () => (options.pluginManager ? options.pluginManager.ofType('preplayintercept') : [])
        .sort((a, b) => (a.priority || 0) - (b.priority || 0));
    // With a list (2385-2417): the interceptors, the spinner, then the bitrate. follows: an item was playing, as nextTrack
    // and previousTrack say (12.4's prevSource); a play without one is a first item.
    function beforePlay(item, playOptions, follows) {
        if (!listed) {
            return later(undefined, 'precheck');
        }
        playOptions.isFirstItem = playOptions.isFirstItem || !follows;
        return runInterceptors(item, playOptions).then(() => {
            if (playOptions.fullscreen) {
                loading.show();
            }
            return later(undefined, 'precheck');
        });
    }
    function playInternal(item, playOptions, onStarted, follows) {
        playOptions.fullscreen = playOptions.fullscreen !== false;
        return beforePlay(item, playOptions, follows).then(() => {
            // an item a list does not model: thrown before the play begins, so it is no rejected play (nothing is
            // cancelled), only a failed one
            const refused = listed && unmodelled(item);
            if (refused) {
                throw refused;
            }
            return playAfterBitrateDetect(item, playOptions, onStarted, detectBitrate(item.MediaType)).catch(onPlaybackRejection);
        }).catch(e => {
            failedPlay(item, e);
            if (playOptions.fullscreen) {
                loading.hide(); // 2412-2416
            }
        });
    }
    // jellyfin-web's (playbackmanager.js 3614-3650), with its arguments: the active player, the new item's player and
    // the new item. It reads currentItem(activePlayer).ServerId first (3617): with a list, of the active player, as
    // 12.4 does (a wrapper on getPlayerState, just before, may change the current player); without one, of whichever
    // player is current. One left current with nothing loaded throws there, before anything stops.
    // getPlayerState(activePlayer) comes first (3615), here only for this player (the fake's Jellyfin player gives {}).
    // The active player is stopped with false when the new item goes to it again, else with true (3626-3631).
    function onPlaybackChanging(activePlayer, newPlayer, newItem) {
        const state = activePlayer === own ? {} : stateOf(activePlayer);
        void pm.currentItem(listed ? activePlayer : cur()).ServerId;
        ticking.delete(activePlayer); // 3622
        if (activePlayer === own) {
            return own.changing(newItem, newPlayer === own);
        }
        Events.off(activePlayer, 'stopped', onPlaybackStopped);
        return activePlayer.stop(newPlayer !== activePlayer).then(() => {
            activePlayer = attachedOr(activePlayer);
            activePlayer.streamInfo = null;
            bindStopped(activePlayer);
            if (manages(activePlayer)) { // 3639
                report('stopped', state, { via: 'changing', queueOf: activePlayer });
            }
            const info = { player: activePlayer, state, nextItem: newItem, nextMediaType: newItem.MediaType };
            pm.stops.push(info);
            Events.trigger(pm, 'playbackstop', [info]);
        });
    }
    // The player for an ended item's next one (3583-3584), and whether it is another than the one that stopped (asked
    // once nextTrack has run, 3601). With a list it is looked up, and none means nothing plays; an item the list does
    // not model is a failed play and has none, before any player is asked. Without a list a next item always goes on
    // (the header says why), to another player when the one player does not take it.
    function nextPlayer(nextItem, stopped) {
        if (!nextItem) {
            return null;
        }
        if (!listed) {
            return { isAnother: () => !takes(nextItem.item, nextItem.item.playOptions) };
        }
        const item = nextItem.item;
        let refused = unmodelled(item), p = null;
        if (!refused) {
            p = getPlayer(item, item.playOptions || { fullscreen: true });
            refused = notListed(p);
        }
        if (refused) {
            failedPlay(item, refused);
            return null;
        }
        return p ? { isAnother: () => p !== stopped } : null;
    }
    function onPlaybackStopped(e, displayErrorCode) {
        let player = attachedOr(this);
        if (player.isChangingStream) {
            return;
        }
        ticking.delete(player); // 3541
        const state = stateOf(player);
        const streamInfo = player.streamInfo;
        const errorOccurred = displayErrorCode && typeof displayErrorCode === 'string';
        const nextItem = playNextAfterEnded && !errorOccurred ? queue().getNextItemInfo() : null;
        const info = { player, state, nextItem: nextItem ? nextItem.item : null, nextMediaType: nextItem ? nextItem.item.MediaType : null };
        state.NextMediaType = info.nextMediaType;
        state.NextItem = info.nextItem;
        if (streamInfo && streamInfo.item.ServerId) {
            streamInfo.ended = true;
            report('stopped', state, { via: 'stopped', queueOf: player });
        }
        if (!nextItem) {
            queue().reset();
        }
        Events.trigger(player, 'playbackstop', [state]);
        pm.stops.push(info);
        Events.trigger(pm, 'playbackstop', [info]);
        player = attachedOr(player);
        const newPlayer = nextPlayer(nextItem, player);
        if (!newPlayer) {
            player.streamInfo = null;
            player.destroy();
            removeCurrentPlayer(player);
        }
        if (errorOccurred) {
            pm.messages.push('PlaybackError' + displayErrorCode);
        } else if (newPlayer) {
            // apiClient.getCurrentUser() first: a video only with the user's EnableNextEpisodeAutoPlay. When another player
            // takes the next item, a second 'playbackstop' follows, naming the queue's entry ({item, index}), not the item.
            later(undefined, 'user').then(() => {
                if (options.nextEpisodeAutoPlay !== false || info.nextMediaType !== 'Video') {
                    pm.nextTrack();
                    if (newPlayer.isAnother()) {
                        const again = { player: attachedOr(player), state, nextItem, nextMediaType: info.nextMediaType };
                        pm.stops.push(again);
                        Events.trigger(pm, 'playbackstop', [again]);
                    }
                }
            });
        }
    }
    function onPlaybackError(e, error) {
        const player = attachedOr(this);
        error = error || {};
        const errorType = error.type;
        const streamInfo = error.streamInfo || player.streamInfo;
        const entry = { type: errorType, retried: false, ticks: null };
        pm.errors.push(entry);
        if (streamInfo && streamInfo.url) {
            const url = streamInfo.url.toLowerCase();
            const fallbacking = url.includes('transcodereasons');
            const noVideoCopy = url.includes('allowvideostreamcopy=false'), noAudioCopy = url.includes('allowaudiostreamcopy=false');
            if (streamInfo.mediaSource.SupportsTranscoding && (!noVideoCopy || !noAudioCopy)) {
                const startTime = getCurrentTicks(player) || streamInfo.playerStartPositionTicks;
                const copy = streamInfo.item.LocationType === 'Remote' && !fallbacking;
                entry.retried = true;
                entry.ticks = startTime;
                changeStream(player, startTime, { EnableDirectPlay: false, EnableDirectStream: copy, AllowVideoStreamCopy: copy, AllowAudioStreamCopy: noAudioCopy || noVideoCopy ? false : null });
                return;
            }
        }
        Events.trigger(pm, 'playbackerror', [errorType]);
        onPlaybackStopped.call(player, e, '.' + errorType); // 3531
    }

    // ---- changing streams (a seek where the player can't, a retry)
    function changeStream(p, ticks, params) {
        if (canPlayerSeek(p) && params == null) {
            pm.nativeSeeks.push(ticks);
            p.currentTime(parseInt(ticks / 10000, 10));
            return;
        }
        params = params || {};
        const record = { ticks, params, streamInfo: null };
        pm.changes.push(record);
        const item = dataOf.item(p); // self.currentItem, 1725
        const playSessionId = dataOf.session(p); // 1722
        let mediaSourceId = p.streamInfo.mediaSource ? p.streamInfo.mediaSource.Id : null; // currentMediaSource.Id (1756)
        let asked = {};
        const changed = p.getDeviceProfile(item, { isRetry: params.EnableDirectPlay === false }).then(profile => {
            if (listed) { // read as the profile comes, not at the call (1731-1756)
                asked = tracksAsked(p, params);
                mediaSourceId = pm.currentMediaSource(p).Id;
            }
            return later(profile, 'changeInfo');
        }).then(profile => {
            p = attachedOr(p);
            if (ticks) {
                ticks = parseInt(ticks, 10);
            }
            const source = sourceFor(p, item, profile, { startTicks: ticks, mediaSourceId, enableDirectPlay: params.EnableDirectPlay,
                allowVideoStreamCopy: params.AllowVideoStreamCopy, allowAudioStreamCopy: params.AllowAudioStreamCopy,
                audioStreamIndex: asked.audioStreamIndex, subtitleStreamIndex: asked.subtitleStreamIndex, maxBitrate: asked.maxStreamingBitrate });
            const streamInfo = createStreamInfo(item, source, ticks);
            streamInfo.resetSubtitleOffset = false;
            record.streamInfo = streamInfo;
            if (listed) { // 1764-1778
                streamInfo.fullscreen = (item.playOptions || { fullscreen: true }).fullscreen;
                if (!streamInfo.url) {
                    cancelPlayback();
                    pm.messages.push('PlaybackError.NO_MEDIA_ERROR');
                    return;
                }
                Object.assign(p, asked);
            }
            p.isChangingStream = true;
            const set = () => setSrcIntoPlayer(attachedOr(p), streamInfo);
            if (p.streamInfo && playSessionId) {
                // stopActiveEncodings before (12.4 waits for it) and after (12.4 doesn't: no gate)
                later(undefined, 'stopEncoding').then(() => set().then(later, later));
            } else {
                set();
            }
        });
        if (listed) { // a stop on the way leaves no media source to read: a rejection nobody hears in 12.4
            changed.catch(failedChange);
        }
    }
    const failedChange = e => { pm.failedChanges.push({ error: String((e && e.message) || e) }); };
    // What a change of stream asks for (1731-1743): the tracks and the bitrate it is given, else the player's.
    function tracksAsked(p, params) {
        return {
            audioStreamIndex: params.AudioStreamIndex ?? p.audioStreamIndex,
            subtitleStreamIndex: params.SubtitleStreamIndex ?? p.subtitleStreamIndex,
            secondarySubtitleStreamIndex: params.SecondarySubtitleStreamIndex ?? p.secondarySubtitleStreamIndex,
            maxStreamingBitrate: params.MaxStreamingBitrate || pm.getMaxStreamingBitrate(p)
        };
    }
    function setSrcIntoPlayer(p, streamInfo) {
        p.streamInfo = streamInfo;
        pm.streamInfos.push(streamInfo);
        return p.play(streamInfo).then(() => {
            p = attachedOr(p);
            p.isChangingStream = false;
            streamInfo.started = true;
            streamInfo.ended = false;
            sendProgressUpdate(p, 'timeupdate');
        }, e => {
            p = attachedOr(p);
            p.isChangingStream = false;
            onPlaybackError.call(p, e, { type: getMediaError(e), streamInfo }); // 1817
        });
    }

    // ---- the queue (playqueuemanager.js)
    // With a list the queue is pm._playQueueManager's (tools/fake-jellyfin-queue.js), asked through the manager each time,
    // as 12.4 asks it: a suite may replace one of its methods, or all of it, as SyncPlay does (NoActivePlayer.js 44-45).
    // Without a list it is the fake's own below, under the same names: the records playlist and index, which a suite sets
    // as it likes, so its entry is known by its index.
    let repeatMode = 'RepeatNone';
    const markOwn = entryMarker();
    const insert = (items, at) => {
        markOwn(items);
        pm.playlist.splice(at, 0, ...items);
    };
    const ownQueue = {
        getPlaylist: () => pm.playlist.slice(),
        getCurrentPlaylistIndex: () => pm.index,
        getRepeatMode: () => repeatMode,
        setPlaylist(items) {
            markOwn(items);
            pm.playlist = items;
            repeatMode = 'RepeatNone';
        },
        setPlaylistState(playlistItemId, index) { pm.index = index; },
        queue: items => insert(items, pm.playlist.length),
        queueNext: items => insert(items, pm.index >= 0 ? pm.index + 1 : pm.playlist.length),
        getNextItemInfo() {
            let i = repeatMode === 'RepeatOne' ? pm.index : pm.index + 1;
            if (repeatMode === 'RepeatAll' && i >= pm.playlist.length) {
                i = 0;
            }
            return i >= 0 && pm.playlist[i] ? { item: pm.playlist[i], index: i } : null;
        },
        reset() {
            pm.playlist = [];
            pm.index = -1;
            repeatMode = 'RepeatNone';
        }
    };
    const queue = () => (listed ? pm._playQueueManager : ownQueue);

    // ---- gates: a test holds a server round trip and lets it go
    // pm.hold(name) holds the gate's round trips from now on (options.hold: from the start), pm.unhold(name) stops
    // holding it; a step already waiting stays until it is released. pm.release(name) lets the oldest waiting step go on
    // at once; pm.release(name, error) fails it, only where 12.4 handles the failure: items (pm.play's promise rejects)
    // and playbackInfo (on to onPlaybackRejection, 2409-2410). precheck stands for two calls 12.4 fails differently
    // (runInterceptors, detectBitrate: 2400-2412), and 12.4 puts no handler on the promises behind user, changeInfo and
    // stopEncoding (3597, 1757, 1791). pm.held(name) counts the waiting steps. An unknown name throws.
    pm.hold = name => { gateOf(name).held = true; };
    pm.unhold = name => { gateOf(name).held = false; };
    pm.held = name => gateOf(name).waiting.length;
    pm.release = function (name, error) {
        const gate = gateOf(name);
        if (arguments.length > 1 && !gate.fails) {
            throw new Error('a failed ' + name + ' is not modelled');
        }
        const step = gate.waiting.shift();
        if (!step) {
            throw new Error('nothing waits at ' + name);
        }
        if (arguments.length > 1) {
            step.reject(error);
        } else {
            step.resolve();
        }
    };

    // ---- what the rest of jellyfin-web calls
    // initMediaPlayer (3717-3762): the player marked local, its currentState, its events heard. With a list each
    // player's events report for it (3659-3677); the one player's, for whichever is attached now.
    function initMediaPlayer(p) {
        if (p.isLocalPlayer !== false) {
            p.isLocalPlayer = true;
        }
        p.currentState = {};
        if (listed && !(p.getVolume && p.setVolume)) { // initLegacyVolumeMethods, 3708-3715
            p.getVolume = () => p.volume();
            p.setVolume = v => p.volume(v);
        }
        if (!p.isLocalPlayer) { // another device's: its events are the page's own to hear
            return;
        }
        if (manages(p)) {
            Events.on(p, 'error', onPlaybackError);
        } else {
            Events.on(p, 'itemstarted', onItemStarted);
            Events.on(p, 'itemstopped', onItemStopped);
        }
        // The events that report progress (3733-3743, 3747-3755): with a list a change to the queue or its modes too;
        // without one those are left out, as they were.
        const progress = ['timeupdate', 'pause', 'unpause', 'volumechange'], modes = ['repeatmodechange', 'shufflequeuemodechange'];
        const queue = ['playlistitemmove', 'playlistitemremove', 'playlistitemadd'];
        (listed ? progress.concat(modes, queue) : progress).forEach(name => {
            Events.on(p, name, function () { sendProgressUpdate(attachedOr(this), name, queue.includes(name) ? this : undefined); });
        });
        bindStopped(p);
    }
    // bindStopped (3652-3657): a player with its own queue isn't listened to.
    function bindStopped(p) {
        if (manages(p)) {
            Events.off(p, 'stopped', onPlaybackStopped);
            Events.on(p, 'stopped', onPlaybackStopped);
        }
    }
    // A list takes a player once: one in it twice would hear its events twice.
    function refusePlayer(p) {
        if (known.has(p)) {
            throw notModelled('a player listed twice (' + p.name + ')');
        }
    }
    // A player given to the manager is one of the list's: any other is refused.
    const unlisted = p => notModelled('a player that is not in the list (' + p.name + ')');
    function inList(p) {
        if (!known.has(p)) {
            throw unlisted(p);
        }
        return p;
    }
    // The list is kept by priority, lowest first (3718-3721); equal ones stay in the order they came.
    const sortPlayers = () => players.sort((a, b) => (a.priority || 0) - (b.priority || 0));
    pm.attach = function (p) {
        if (listed) {
            refusePlayer(p);
            players.push(p);
            known.add(p);
            sortPlayers();
            initMediaPlayer(p);
        } else {
            player = p;
            pm.player = p;
            initMediaPlayer(p);
        }
        return pm;
    };
    // ---- Jellyfin's own player (options.jellyfinPlayer)
    const own = options.jellyfinPlayer ? {
        // streamInfo: its player data's (getPlayerData returns the player), the item only
        name: 'Html Audio Player', id: 'htmlaudioplayer', isLocalPlayer: true, streamInfo: null, holds: false, listening: true,
        element: false, // its media element: made by its first play (createMediaElement, plugin.js 106, 275-300), then kept
        isPaused: true, // its media element's paused (a new element's is true)
        bound: false, // its element's events bound: play binds them (111-114), destroy unbinds them (270-273)
        loads: 0, // its element's loads: one drops the element's events still queued, as a media element's load does
        src: undefined, // its _currentSrc (currentSrc(), 406-408): set as it plays, null once stopped or ended
        destroys: 0,
        // htmlAudioPlayer/plugin.js (12.4) 101-213: the src set (a load, which leaves the element paused), then its
        // element's play(): its 'play', a turn later, passed on as 'unpause' (355-357), dropped by a load before it; the
        // play resolves after it (here a turn later still), so before playbackManager's 'playbackstart'.
        play(item) {
            own.streamInfo = { item };
            own.src = base + 'Audio/' + item.Id + '/stream.' + (item.Container || 'mp3') + '?Static=true';
            own.holds = true;
            own.element = true;
            own.bound = true;
            own.loads++;
            own.isPaused = true;
            own.setPaused(false);
            pm.jellyfinPlays.push(item.Id);
            return new window.Promise(resolve => window.setTimeout(resolve, 0));
        },
        // htmlAudioPlayer/plugin.js (12.4) 236-268: only with its element and its _currentSrc (destroy keeps it): the
        // element paused, onEndedInternal ('stopped', heard by playbackManager unless onPlaybackChanging unbound it),
        // then, with destroyPlayer, destroy. playbackManager's stop calls stop(true, true) (4066-4077). Over at once (no
        // fade: a TV's, supportsFade 47-51).
        stop(destroyPlayer) {
            if (own.element && own.src) {
                own.unload();
                if (own.listening) {
                    own.stopped();
                }
                if (destroyPlayer) {
                    own.destroy();
                }
            }
            return window.Promise.resolve();
        },
        // htmlAudioPlayer/plugin.js (12.4) 487-513: with its element (none before its first play: they do nothing and
        // paused() is false), pause() and unpause() are its element's pause() and play(), whose 'pause' and 'play'
        // events it passes on as 'pause' and 'unpause' (355-361), a turn later; paused() is the element's.
        currentSrc: () => own.src,
        pause() { own.setPaused(true); },
        unpause() { own.setPaused(false); },
        paused: () => own.element && own.isPaused,
        setPaused(paused) {
            if (own.element && own.isPaused !== paused) {
                own.isPaused = paused;
                const load = own.loads;
                window.setTimeout(() => {
                    if (own.bound && own.loads === load) {
                        Events.trigger(own, paused ? 'pause' : 'unpause');
                    }
                }, 0);
            }
        },
        // Its stop (236-268) and its end (onEnded, 320-322) end in onEndedInternal (htmlMediaHelper.js 342-361): the
        // element paused, then its src reset (resetSrc, 188-192), whose load drops the 'pause' still queued: no 'pause'.
        unload() {
            own.src = null;
            own.holds = false;
            own.isPaused = true;
            own.loads++;
        },
        // htmlAudioPlayer/plugin.js (12.4) 270-273: its element's events unbound and its src reset (paused, nothing
        // queued fires), its _currentSrc kept: no end reaches it until its next play, but a stop is still reported (its
        // 'stopped' is triggered on the player, not the element). Records: destroys.
        destroy() {
            own.destroys++;
            own.bound = false;
            own.holds = false;
            own.isPaused = true;
            own.loads++;
        },
        // onPlaybackStopped, for this player: with nothing next, it is destroyed (destroyPlayer, playbackmanager.js
        // 3583-3590) and no longer current
        stopped() {
            const nextItem = playNextAfterEnded ? queue().getNextItemInfo() : null;
            const info = { player: own, state: {}, nextItem: nextItem ? nextItem.item : null, nextMediaType: nextItem ? nextItem.item.MediaType : null };
            if (!nextItem) {
                queue().reset();
            }
            pm.stops.push(info);
            Events.trigger(pm, 'playbackstop', [info]);
            if (!nextItem) {
                own.streamInfo = null;
                own.destroy();
                removeCurrentPlayer(own);
                return;
            }
            later(undefined, 'user').then(() => {
                pm.nextTrack();
                if (takes(nextItem.item, nextItem.item.playOptions)) { // the next item in another player: named again, its queue entry
                    const again = { player: own, state: {}, nextItem, nextMediaType: info.nextMediaType };
                    pm.stops.push(again);
                    Events.trigger(pm, 'playbackstop', [again]);
                }
            });
        },
        // onPlaybackChanging, for this player: destroyed unless the new item is its own too
        changing(newItem, samePlayer) {
            own.listening = false;
            return own.stop(!samePlayer).then(() => {
                own.streamInfo = null;
                own.listening = true;
                const info = { player: own, state: {}, nextItem: newItem, nextMediaType: newItem.MediaType };
                pm.stops.push(info);
                Events.trigger(pm, 'playbackstop', [info]);
            });
        }
    } : null;
    pm.jellyfinPlayer = own;
    // Its item's end (onEnded, 320-322): only while it holds one (not after a stop, an end or destroy). The element's
    // 'pause' first, in the task that fires its 'ended' (the HTML spec's end of playback), passed on (359-361); then
    // onEndedInternal, the stop reported.
    pm.jellyfinEnded = function () {
        if (!own.holds) {
            return;
        }
        if (!own.isPaused) {
            own.isPaused = true;
            Events.trigger(own, 'pause');
        }
        own.unload();
        own.stopped();
    };

    // The entry that plays from now on (setPlaylistState, 2378-2383).
    const playing = (item, index) => queue().setPlaylistState(item.PlaylistItemId, index);
    // jellyfin-web's (playbackmanager.js 2115-2126, an async function): with another device's player current, the play
    // is that player's (a throw, or a player without play(), is a rejection).
    pm.play = function (o) {
        o.fullscreen = o.fullscreen !== false; // normalizePlayOptions (2116, 657-659)
        if (cur() && !cur().isLocalPlayer) {
            const remote = cur();
            return new window.Promise(resolve => {
                if (o.enableRemotePlayers === false) {
                    throw new Error('Remote players are disabled');
                }
                resolve(remote.play(o));
            });
        }
        if (o.fullscreen) {
            loading.show();
        }
        // by ids, the server's answer: the items it finds (getItemsForPlayback, 134-158), with no hole for one it doesn't
        const items = o.items ? o.items.slice() : o.ids.map(id => (options.library || {})[id]).filter(Boolean);
        const refused = listed && items.map(item => item && unmodelled(item)).find(Boolean);
        if (refused) {
            return window.Promise.reject(refused);
        }
        // Once the items are there, the start (2147-2155, then playWithIntros 2328-2345): after the items' wait when 12.4
        // asks the server for something first, else in a microtask.
        return (asksServer(items, o) ? later(undefined, 'items') : window.Promise.resolve()).then(() => {
            const index = startIndex(items, o);
            const first = items[index];
            if (!first) {
                throw new Error('nothing to play');
            }
            if (listed && first.MediaType === 'Book') {
                return playOther(items, o);
            }
            first.playOptions = { fullscreen: o.fullscreen, startPositionTicks: o.startPositionTicks, method: o.method, mediaSourceId: o.mediaSourceId };
            if (listed) { // truncatePlayOptions (661-670)
                Object.assign(first.playOptions, { audioStreamIndex: o.audioStreamIndex, subtitleStreamIndex: o.subtitleStreamIndex });
            }
            // The intros go first, and the item at the start index plays, now the first of them; they have no playOptions
            // of their own (2352-2374).
            const intros = listed && options.intros && hasIntros(first, o) ? options.intros(first) || [] : [];
            const all = intros.concat(items);
            const playOptions = intros.length ? { fullscreen: o.fullscreen } : first.playOptions;
            if (listed) { // 2365-2367, for a player with its own queue
                Object.assign(playOptions, { items: all, startIndex: index });
            }
            return playInternal(all[index], playOptions, () => {
                queue().setPlaylist(all); // 2370-2372
                playing(all[index], index);
                loading.hide();
            });
        });
    };
    // Whether 12.4's play() asks the server for anything before playInternal: the items by their ids (2134-2142); a
    // translation, which goes by the first item's Type (translateItemsForPlayback 1824-1913: a lone Episode of a series'
    // episodes, but not one of several, nor one with no SeriesId, 2056-2073), a Photo's folder and a folder's items
    // (1928-1986); the parts of an Episode or a Movie that has more than one (2301-2326); and the intros of a video
    // started from its beginning, full screen, with no start index (265-279 and 250-262, at 2349; cinema mode on, its
    // default). What comes back isn't modelled but for the ids: the items play as given.
    const TRANSLATED = ['Program', 'Playlist', 'MusicArtist', 'PhotoAlbum', 'MusicGenre', 'Genre', 'Studio', 'Person', 'Series', 'Season'];
    function asksServer(items, o) {
        if (!o.items) {
            return true;
        }
        const first = items[0] || {};
        const translates = first.Type === 'Episode' ? items.length === 1 && first.SeriesId
            : TRANSLATED.includes(first.Type) || first.MediaType === 'Photo' || first.IsFolder;
        const parts = items.some(i => i.PartCount > 1 && ['Episode', 'Movie'].includes(i.Type));
        return translates || parts || hasIntros(first, o);
    }
    // Whether 12.4 asks for the intros of a play (getIntros, 265-270).
    const hasIntros = (first, o) => first.MediaType === 'Video' && first.Type !== 'TvChannel' && first.Status !== 'InProgress'
        && !o.startPositionTicks && !o.startIndex && o.fullscreen;
    // play()'s start index, adjusted for additional parts (2147-2155; each item is one here): past the items it reads
    // none, a TypeError; a negative one becomes 0. Then playWithIntros' (2328-2335): one with no item is 0.
    function startIndex(items, o) {
        if (o.startIndex) {
            for (let i = 0; i < o.startIndex; i++) {
                if (!items[i]) {
                    throw new TypeError("Cannot read properties of undefined (reading 'length')");
                }
            }
            o.startIndex = Math.max(0, o.startIndex);
        }
        return items[o.startIndex || 0] ? o.startIndex || 0 : 0;
    }
    // What jellyfin-web queues for the items given, by the first one's type (translateItemsForPlayback,
    // `playbackmanager.js:1824`): a lone Episode, the series' episodes from it on (getEpisodePlaybackPromise, 2056); a
    // Photo, its folder's (getNonItemTypePromise, 1928); each a new item. Otherwise the items themselves.
    function translated(items) {
        const first = items[0] || {}, fresh = ids => ids.map(id => {
            const item = Object.assign({}, (options.library || {})[id]);
            delete item.PlaylistItemId;
            return item;
        });
        const series = first.Type === 'Episode' && items.length === 1 && (options.episodes || {})[first.SeriesId];
        if (series) {
            return fresh(series.slice(Math.max(0, series.indexOf(first.Id))));
        }
        const folder = first.MediaType === 'Photo' && (options.folders || {})[first.ParentId];
        return folder ? fresh(folder) : items;
    }
    // queue and queueNext (Add to queue, Play next), with the items given (jellyfin-web fetches them by id first): at the
    // queue's end, or after the entry playing; with nothing playing, a play.
    function enqueue(o, p, next) {
        if (!(p || cur())) {
            return pm.play(o);
        }
        p = p || cur();
        const items = translated(o.items.slice()), name = next ? 'queueNext' : 'queue';
        if (manages(p)) {
            if (items.length || !listed) { // 3300-3302
                queue()[name](items); // 3335-3339
                Events.trigger(p, 'playlistitemadd');
            }
        } else if (items.length) {
            queueOnPlayer(p, name, items);
        }
        return window.Promise.resolve();
    }
    // queueAll for a player the manager keeps no queue of (3304-3333): another device's is told at once; one with its own
    // queue once the items have their addresses, which nobody waits for (a failure is in failedPlays).
    function queueOnPlayer(p, name, items) {
        if (!p.isLocalPlayer) {
            p[name]({ items });
            return;
        }
        p.getDeviceProfile(items[0]).then(profile => setStreamUrls(items, profile, pm.getMaxStreamingBitrate(p), 0))
            .then(() => p[name](items)).catch(e => failedPlay(items[0], e));
    }
    pm.queue = (o, p) => enqueue(o, p, false);
    pm.queueNext = (o, p) => enqueue(o, p, true);
    pm.getPlaylist = function (p) { // 924-935
        p = p || cur();
        if (p && !manages(p)) {
            return p.getPlaylistSync ? window.Promise.resolve(p.getPlaylistSync()) : p.getPlaylist();
        }
        return window.Promise.resolve(queue().getPlaylist());
    };
    pm.getCurrentPlaylistIndex = () => queue().getCurrentPlaylistIndex(); // 3159-3166
    pm.getRepeatMode = () => queue().getRepeatMode(); // 4262-4267
    // As jellyfin-web's: each change to the queue is told to the player it is for (the current one).
    pm.setRepeatMode = function (value, p) {
        repeatMode = value;
        Events.trigger(p || cur(), 'repeatmodechange');
    };
    pm.removeFromPlaylist = function (ids, p) {
        const at = pm.playlist[pm.index];
        pm.playlist = pm.playlist.filter(item => ids.indexOf(item.PlaylistItemId) < 0);
        pm.index = pm.playlist.indexOf(at);
        Events.trigger(p || cur(), 'playlistitemremove', [{ playlistItemIds: ids }]);
        return window.Promise.resolve();
    };
    // movePlaylistItem: nothing when the entry is there already (playqueuemanager.js's 'noop'), and no promise.
    pm.movePlaylistItem = function (playlistItemId, newIndex, p) {
        const at = pm.playlist[pm.index];
        const from = pm.playlist.findIndex(item => item.PlaylistItemId === playlistItemId);
        if (from < 0 || from === newIndex) {
            return;
        }
        if (newIndex >= pm.playlist.length) {
            throw new Error('newIndex out of bounds');
        }
        const list = pm.playlist.slice();
        list.splice(newIndex, 0, list.splice(from, 1)[0]);
        pm.playlist = list;
        pm.index = list.indexOf(at);
        Events.trigger(p || cur(), 'playlistitemmove', [{ playlistItemId, newIndex }]);
    };
    // getPreviousSource (3187-3196), read before nextTrack and previousTrack play (3221, 3247): with a list it is asked
    // of the player given or the current one, and throws with none. What 12.4 makes of its tracks (autoSetNextTracks) is
    // left out, so all a play is told is that one went before it.
    const readPreviousSource = p => {
        if (listed) {
            pm.currentMediaSource(p || cur());
        }
    };
    pm.nextTrack = function (p) {
        const next = queue().getNextItemInfo();
        if (next) {
            readPreviousSource(p);
            const playOptions = next.item.playOptions || { fullscreen: true };
            playInternal(next.item, playOptions, () => playing(next.item, next.index), true);
        }
    };
    pm.previousTrack = function (p) {
        const i = pm.getCurrentPlaylistIndex(p || cur()) - 1; // 3241
        const item = queue().getPlaylist()[i]; // 3243
        if (i >= 0 && item) {
            readPreviousSource(p);
            const playOptions = item.playOptions || { fullscreen: true };
            playOptions.startPositionTicks = 0;
            playInternal(item, playOptions, () => playing(item, i), true);
        }
    };
    pm.setCurrentPlaylistItem = function (playlistItemId) {
        const list = queue().getPlaylist(); // getItemFromPlaylistItemId (3072-3091)
        const i = list.findIndex(item => item.PlaylistItemId === playlistItemId);
        if (i >= 0) {
            const item = list[i];
            playInternal(item, item.playOptions || { fullscreen: true }, () => playing(item, i));
        }
    };
    pm.stop = function (p) {
        pm.stopCalls++;
        p = p || cur();
        if (p) {
            if (manages(p)) { // 4069-4071
                playNextAfterEnded = false;
            }
            return p.stop(true, true);
        }
        return Promise.resolve();
    };
    // jellyfin-web's seek with no player named and none current throws (changeStream, canPlayerSeek: 12.4 lines
    // 1686-1710, the throw at 1687-1689).
    pm.seek = function (ticks, p) {
        need(p || cur());
        changeStream(player, Math.max(0, ticks));
    };
    // jellyfin-web's seekRelative (1675-1683): the position of the player given, or the current one, read, then seek.
    // Only this one player's position is modelled: Jellyfin's own (options.jellyfinPlayer) and another device's are
    // refused.
    pm.seekRelative = function (offsetTicks, p) {
        p = need(p || cur());
        if (p !== player) {
            throw new Error('not modelled: seekRelative of a player other than the one attached');
        }
        return pm.seek(getCurrentTicks(p) + offsetTicks, p);
    };
    // jellyfin-web's seekPercent and seekMs, on to seek. One for another player (a device this page controls, whose seek
    // isn't modelled) or with nothing playing goes no further here (jellyfin-web would throw, with no player).
    const ours = p => !!player && (!p || p === player) && !!player.streamInfo;
    pm.seekPercent = function (percent, p) {
        pm.percentSeeks.push(percent);
        if (ours(p)) {
            pm.seek(parseInt((pm.duration() || 0) * percent / 100, 10));
        }
    };
    pm.seekMs = function (ms, p) {
        pm.msSeeks.push(ms);
        if (ours(p)) {
            pm.seek(ms * 10000);
        }
    };
    pm.getCurrentTicks = () => getCurrentTicks(player);
    pm.currentTime = () => getCurrentTicks(player) / 10000;
    pm.duration = function () {
        const source = player.streamInfo && player.streamInfo.mediaSource;
        return source && source.RunTimeTicks ? source.RunTimeTicks : (player.duration() || 0) * 10000;
    };
    pm.getPlayerState = () => getPlayerState(player);
    // jellyfin-web's (playbackmanager.js 734-770): the item, media source or play method of the player given, asked of
    // the player when it can tell (player.currentItem, currentMediaSource, playMethod), else from its player data; with
    // no player given, or one with no name that can't tell, it throws.
    function ofPlayer(name, key) {
        return function (p) {
            need(p);
            if (p[name]) {
                return p[name]();
            }
            return held(playerData(p), key);
        };
    }
    pm.currentItem = ofPlayer('currentItem', 'item');
    pm.currentMediaSource = ofPlayer('currentMediaSource', 'mediaSource');
    pm.playMethod = ofPlayer('playMethod', 'playMethod');
    pm.getCurrentPlayer = () => cur();
    // jellyfin-web's (playbackmanager.js 984-992): the player given, or the current one; its own isPlaying() when it
    // has one, else whether it has a currentSrc().
    pm.isPlaying = function (p) {
        p = p || cur();
        if (p && p.isPlaying) {
            return p.isPlaying();
        }
        return p ? p.currentSrc() != null : false;
    };
    // jellyfin-web's (playbackmanager.js 4088-4118): the player given, or the current one when none is (a default
    // parameter: a null given reaches no player); playPause asks the player's own playPause when it has one, else goes
    // on to unpause or pause, through the object (a wrapper on either sees it). Own properties, as DogEar's wrap check
    // watches only those.
    pm.paused = function (p = cur()) {
        return p ? p.paused() : undefined;
    };
    pm.pause = function (p = cur()) {
        if (p) {
            p.pause();
        }
    };
    pm.unpause = function (p = cur()) {
        if (p) {
            p.unpause();
        }
    };
    pm.playPause = function (p = cur()) {
        if (!p) {
            return undefined;
        }
        if (p.playPause) {
            return p.playPause();
        }
        return p.paused() ? pm.unpause(p) : pm.pause(p);
    };
    // jellyfin-web's (4120-4135): the player given, or the current one when the argument is left out.
    pm.setPlaybackRate = function (value, p = cur()) {
        if (p && p.setPlaybackRate) {
            p.setPlaybackRate(value);
            window.sessionStorage.setItem('playbackRateSpeed', value);
        }
    };
    pm.getPlaybackRate = (p = cur()) => (p && p.getPlaybackRate ? p.getPlaybackRate() : null);
    function stepRate(step) {
        const rates = cur().getSupportedPlaybackRates();
        const i = rates.findIndex(r => r.id === cur().getPlaybackRate());
        pm.setPlaybackRate(rates[Math.min(Math.max(i + step, 0), rates.length - 1)].id);
    }
    pm.increasePlaybackRate = () => stepRate(1);
    pm.decreasePlaybackRate = () => stepRate(-1);
    pm.setVolume = v => { if (cur()) { cur().setVolume(v); } };
    pm.getVolume = () => (cur() ? cur().getVolume() : undefined);
    pm.setMute = m => { if (cur()) { cur().setMute(m); } };
    pm.isMuted = () => (cur() ? cur().isMuted() : false);
    pm.getBufferedRanges = () => (cur() && cur().getBufferedRanges ? cur().getBufferedRanges() : []);
    pm.progress = () => sendProgressUpdate(player, 'timeupdate'); // the 10 s progress timer's tick
    // jellyfin-web's fastForward and rewind (3974-3995), with and without a list, given options.skips (a plugin that
    // wraps every playbackManager method it finds would see two more: its suites opt in once they expect them): the
    // player given, or the current one when the argument is left out (none: it throws, reading player.fastForward);
    // its own fastForward or rewind with the skip's length when it has one, else seekRelative through the manager. The
    // lengths are userSettings' defaults (userSettings.js 400-419): 30 s forward, 10 s back.
    const skip = (name, ms, sign) => function (p = cur()) {
        if (p[name] != null) {
            p[name](ms);
            return;
        }
        pm.seekRelative(sign * ms * 10000, p);
    };
    if (options.skips) {
        pm.fastForward = skip('fastForward', 30000, 1);
        pm.rewind = skip('rewind', 10000, -1);
    }

    // ---- with a list of players: the public methods from their 12.4 bodies
    // Each works on the player given or the current one (the header says which take a null), and calls the others
    // through the manager, as 12.4's do (a wrapper on one sees the call).
    if (listed) {
        // supportsPhysicalVolumeControl (50-52)
        const physicalVolume = p => p.isLocalPlayer && !!options.appHost && options.appHost.supports('physicalvolumecontrol');
        pm.getPlayers = () => players; // 1030-1032
        // the queue's changes, through the queue manager: setRepeatMode (4252-4260, the current player for an argument left
        // out), removeFromPlaylist (3108-3137) and movePlaylistItem (3139-3157); and getCurrentPlaylistItemId (3168-3175)
        pm.getCurrentPlaylistItemId = () => pm._playQueueManager.getCurrentPlaylistItemId();
        pm.getQueueShuffleMode = () => pm._playQueueManager.getShuffleMode(); // 4278-4284
        pm.setRepeatMode = function (value, p = cur()) {
            pm._playQueueManager.setRepeatMode(value);
            Events.trigger(p, 'repeatmodechange');
        };
        pm.removeFromPlaylist = function (ids, p) {
            if (!ids) {
                throw new Error('Invalid playlistItemIds');
            }
            p = p || cur();
            if (p && !manages(p)) {
                return p.removeFromPlaylist(ids);
            }
            const removed = pm._playQueueManager.removeFromPlaylist(ids);
            if (removed.result === 'empty') { // the last entries: the player is stopped, and the queue left to that stop
                return pm.stop(p);
            }
            Events.trigger(p, 'playlistitemremove', [{ playlistItemIds: ids }]);
            // the entry playing removed: the queue's first plays (setCurrentPlaylistItem returns nothing)
            return removed.isCurrentIndex ? pm.setCurrentPlaylistItem(pm._playQueueManager.getPlaylist()[0].PlaylistItemId, p)
                : window.Promise.resolve();
        };
        pm.movePlaylistItem = function (playlistItemId, newIndex, p) {
            const moved = pm._playQueueManager.movePlaylistItem(playlistItemId, newIndex);
            if (moved.result !== 'noop') {
                Events.trigger(p || cur(), 'playlistitemmove', [{ playlistItemId: moved.playlistItemId, newIndex: moved.newIndex }]);
            }
        };
        pm.getPlayerState = (p, item, source) => getPlayerState(need(p || cur()), item, source); // 2181-2244
        pm.getCurrentTicks = p => getCurrentTicks(need(p)); // 2272-2275, 2288
        pm.currentTime = function (p = cur()) { // 3854-3860
            return p && !p.isLocalPlayer ? p.currentTime() : pm.getCurrentTicks(p) / 10000;
        };
        pm.duration = function (p) { // 2246-2270
            p = need(p || cur());
            if (!p.isLocalPlayer) {
                return p.duration(); // in ticks already
            }
            const source = pm.currentMediaSource(p);
            if (source && source.RunTimeTicks) {
                return source.RunTimeTicks;
            }
            const duration = p.duration();
            return duration ? duration * 10000 : duration;
        };
        pm.isPlayingMediaType = function (mediaType, p) { // 994-1008
            p = p || cur();
            if (p && p.isPlaying) {
                return p.isPlaying(mediaType);
            }
            return pm.isPlaying(p) ? p.streamInfo.mediaType === mediaType : false;
        };
        pm.isPlayingVideo = p => pm.isPlayingMediaType('Video', p); // 1022-1024
        pm.isPlayingAudio = p => pm.isPlayingMediaType('Audio', p); // 1026-1028
        // setPlaybackRate and getPlaybackRate (4120-4135): the shared ones, above
        pm.getSupportedPlaybackRates = function (p) { // 1153-1159
            p = p || cur();
            return p && p.getSupportedPlaybackRates ? p.getSupportedPlaybackRates() : [];
        };
        // increasePlaybackRate and decreasePlaybackRate (1115-1151): the supported rate after or before the player's,
        // the first for a rate that isn't one of them; a player with no rates throws (no entry to read).
        const rateStep = step => function (p) {
            p = p || cur();
            if (p) {
                const rate = pm.getPlaybackRate(p), supported = pm.getSupportedPlaybackRates(p);
                const i = supported.findIndex(r => r.id === rate);
                pm.setPlaybackRate(supported[step > 0 ? Math.min(i + 1, supported.length - 1) : Math.max(i - 1, 0)].id, p);
            }
        };
        pm.increasePlaybackRate = rateStep(1);
        pm.decreasePlaybackRate = rateStep(-1);
        pm.setVolume = function (value, p) { // 1183-1189
            p = p || cur();
            if (p && !physicalVolume(p)) {
                p.setVolume(value);
            }
        };
        pm.getVolume = function (p) { // 1191-1199
            p = p || cur();
            return p && !physicalVolume(p) ? p.getVolume() : 1;
        };
        pm.setMute = function (mute, p = cur()) { // 3904-3908
            if (p) {
                p.setMute(mute);
            }
        };
        pm.isMuted = function (p = cur()) { // 3896-3902
            return p ? p.isMuted() : false;
        };
        pm.getBufferedRanges = function (p = cur()) { // 4080-4086
            return p && p.getBufferedRanges ? p.getBufferedRanges() : [];
        };
        // the tracks and the quality, and their changes
        detectBitrate = addStreamMethods(pm, { cur, manages, getCurrentTicks: p => getCurrentTicks(need(p)), changeStream, later,
            playerData, held, ofPlayer, failedChange, settings: options.appSettings || makeAppSettings(),
            Promise: window.Promise }, options);
        // seek (1664-1673): with no player it throws in changeStream's canPlayerSeek (1687-1689)
        pm.seek = function (ticks, p) {
            ticks = Math.max(0, ticks);
            p = need(p || cur());
            return manages(p) ? changeStream(p, ticks) : p.seek(ticks);
        };
        // 1675-1683: the inner getCurrentTicks (1681), then seek. A player's own seekRelative, which no player of 12.4's
        // or of the Android app's has, would be given a constant before it is set (1678).
        pm.seekRelative = function (offsetTicks, p) {
            p = p || cur();
            if (p && !manages(p) && p.seekRelative) {
                throw notModelled('a seekRelative of a player\'s own (' + p.name + ')');
            }
            return pm.seek(getCurrentTicks(need(p)) + offsetTicks, p);
        };
        pm.seekPercent = function (percent, p = cur()) { // 4011-4017
            pm.percentSeeks.push(percent);
            pm.seek(parseInt((pm.duration(p) || 0) * (percent / 100), 10), p); // the percent divided first (4014-4015)
        };
        pm.seekMs = function (ms, p = cur()) { // 4019-4022
            pm.msSeeks.push(ms);
            pm.seek(ms * 10000, p);
        };
        // the ten-second progress timer's tick (3343-3346), for each player whose timer runs, current or not
        pm.progress = () => ticking.forEach(p => sendProgressUpdate(p, 'timeupdate'));
        // Which other device is current (4336-4364)
        pm.beginPlayerUpdates = p => { if (p.beginPlayerUpdates) { p.beginPlayerUpdates(); } };
        pm.endPlayerUpdates = p => { if (p.endPlayerUpdates) { p.endPlayerUpdates(); } };
        pm.setDefaultPlayerActive = () => pm.setActivePlayer('localplayer');
        const leave = key => value => {
            const info = pm.getPlayerInfo();
            if (info && info[key] === value) {
                pm.setDefaultPlayerActive();
            }
        };
        pm.removeActivePlayer = leave('name');
        pm.removeActiveTarget = leave('id');
        // The methods a player the manager keeps no queue of answers itself, by where they take the player: the one given
        // or else the current one (a null falls back: 3093, 3141, 3161, 3170, 3212, 3237, 1303, 1343, 1488, 1528), and the
        // three whose null reaches none (4253, 4262, 4279). It is given what comes before the player.
        const handOver = (name, at, pick) => {
            const mine = pm[name];
            pm[name] = function (...args) {
                const p = pick(args[at]);
                return p && !manages(p) ? p[name](...args.slice(0, at)) : mine.apply(this, args);
            };
        };
        [['getCurrentPlaylistIndex', 'getCurrentPlaylistItemId', 'nextTrack', 'previousTrack', 'getAudioStreamIndex', 'getSubtitleStreamIndex'],
            ['setCurrentPlaylistItem', 'setAudioStreamIndex', 'setSubtitleStreamIndex'], ['movePlaylistItem']]
            .forEach((names, at) => names.forEach(name => handOver(name, at, p => p || cur())));
        [['getRepeatMode', 'getQueueShuffleMode'], ['setRepeatMode']]
            .forEach((names, at) => names.forEach(name => handOver(name, at, (p = cur()) => p)));
        // Each method that takes a player in 12.4 (those above, and the shared ones), by where it takes it: one that
        // is not in the list is refused before the method runs, where 12.4 would work on it (pause, 4108-4112).
        [['currentItem', 'currentMediaSource', 'playMethod', 'getPlaylist', 'isPlaying', 'isPlayingVideo',
            'isPlayingAudio', 'increasePlaybackRate', 'decreasePlaybackRate', 'getSupportedPlaybackRates',
            'getPlaybackRate', 'getVolume', 'isMuted', 'getBufferedRanges', 'getPlayerState', 'getCurrentTicks',
            'currentTime', 'duration', 'getCurrentPlaylistIndex', 'getCurrentPlaylistItemId', 'getRepeatMode', 'getQueueShuffleMode',
            'beginPlayerUpdates', 'endPlayerUpdates',
            'audioTracks', 'subtitleTracks', 'getSubtitleStream', 'playerHasSecondarySubtitleSupport', 'getAudioStreamIndex',
            'getSubtitleStreamIndex', 'getSecondarySubtitleStreamIndex', 'getMaxStreamingBitrate', 'enableAutomaticBitrateDetection',
            'playSessionId', 'playbackStartTime', 'nextTrack', 'previousTrack', 'stop',
            'paused', 'pause', 'unpause', 'playPause'].concat(options.skips ? ['fastForward', 'rewind'] : []),
        ['isPlayingMediaType', 'setPlaybackRate', 'setVolume', 'setMute', 'seek', 'seekRelative', 'seekPercent',
            'seekMs', 'setCurrentPlaylistItem', 'removeFromPlaylist', 'queue', 'queueNext', 'setRepeatMode',
            'trackHasSecondarySubtitleSupport', 'setAudioStreamIndex', 'setSubtitleStreamIndex',
            'setSecondarySubtitleStreamIndex', 'setMaxStreamingBitrate'],
        ['movePlaylistItem']].forEach((names, at) => names.forEach(name => {
            const method = pm[name];
            pm[name] = function (...args) {
                if (args[at]) {
                    inList(args[at]);
                }
                return method.apply(this, args);
            };
        }));
        sortPlayers();
        players.forEach(initMediaPlayer);
        // 3764-3770: each player pluginManager registers joins the list, as those it has already do
        const plugins = options.pluginManager;
        if (plugins) {
            Events.on(plugins, 'registered', (e, plugin) => {
                if (plugin.type === 'mediaplayer') {
                    pm.attach(plugin);
                }
            });
            plugins.ofType('mediaplayer').forEach(pm.attach);
        }
    } else if (options.pluginManager) {
        throw new Error('options.pluginManager needs options.players');
    }

    if (player) {
        pm.attach(player);
    }
    return pm;
}

module.exports = { installFakeMedia, installFakeAudioContext, makePlaybackManager, makePluginManager, makeDeps, makeEvents, eventsOf, getMediaError };
