# Web Client Fixes, DogEar and the players

Both plugins work around Jellyfin's players on the same page. Read this before you touch a player, or a function named
below, in either plugin.

- Web Client Fixes acts only on Jellyfin's own players; DogEar only on its own. Acting on a player is calling it,
  changing its state or its media element, or changing how it plays.
- Getting a player out of the way, by having playbackManager drop it as its current one, isn't acting on it (the user's
  decision). A plugin may drop its own players (for Web Client Fixes, Jellyfin's). It may drop any other only while:
  - that player is still the current one;
  - and it has nothing loaded (playbackManager's `currentItem` is empty for it);
  - and no play under way that is bound for it has reached jellyfin-web's `onPlaybackChanging`: past its stop there, a
    play is loading its item into that player (playbackmanager.js v12.4 line 3635). A play that hasn't reached it is no
    reason to wait: it would throw there on the empty player (line 3617), so dropping the player first lets it play.
- Both plugins drop Jellyfin's audio player when it is left that way, and either can go first: DogEar when a book's
  start never comes, Web Client Fixes in its stale-player fix for the Android app, which leaves other plugins' players
  alone.
- While its book starts, DogEar may pass on a command meant for the book (a Pause, a seek, a Stop) naming its own player
  (which: `DogEar/CLAUDE.md` *DogEar's code*; when: the comments it names).
- Neither plugin looks for the other, and either can load first. Both keep these functions wrapped: `Events.trigger`;
  playbackManager's `play`, `pause`, `unpause`, `playPause`, `stop`, `seek`, `seekMs`, `nextTrack`, `previousTrack` and
  `setCurrentPlaylistItem`; and, in the Android app, `NativeShell`'s `updateMediaSession` and `hideMediaSession`. A
  script wraps each at most once (DogEar has two scripts), and passes on every call it doesn't answer itself. Web Client
  Fixes' wrappers keep the marks other plugins set on theirs (such as DogEar's `__dogearStop`), through `keepMarks`.
