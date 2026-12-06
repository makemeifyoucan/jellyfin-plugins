# Web Client Fixes (Jellyfin 12.x plugin)

Works around bugs in Jellyfin's web client (jellyfin-web) until Jellyfin fixes them. The official Android app and the LG
webOS TV app load the same web client from the server, so the fixes apply there too. They cover all media, music, video and audiobooks, whether or not the
DogEar plugin is installed. Each fix has its own switch. After each Jellyfin upgrade the plugin checks whether
Jellyfin still needs each fix, and turns off the ones it no longer needs (see [After a Jellyfin upgrade](#after-a-jellyfin-upgrade)).

## Install

1. In Jellyfin, Dashboard › Plugins › Repositories, add the plugin repository (`https://raw.githubusercontent.com/makemeifyoucan/jellyfin-plugins/main/manifest.json`),
   then install **Web Client Fixes** from the Catalog and restart Jellyfin. By hand instead: unzip
   `webclientfixes_<version>.zip` from the Releases page into a new folder `WebClientFixes_<version>` in Jellyfin's
   `plugins` folder and restart. Coming from 1.0.x: delete the old `WebClientFixes_1.0.x` folder first (public releases
   are numbered from 0.9, so Jellyfin won't offer them as an update); the settings carry over.
2. The fixes are on by default. Reload the web client; in the Android app, close it from the recent apps screen and
   open it again.
3. Dashboard › Web Client Fixes lists the fixes in one table, each fix's switch beside its *State*, how often it
   *Stepped in* and when it was *Last* needed. The server log gets a line such as
   `Web Client Fixes cleared the audio player Jellyfin left behind after a video (jellyfin-web #8900) on Pixel 8 (Jellyfin Android)`,
   at most once every 10 minutes per device and fix.

## The fixes

| Fix | Symptom | Cause in jellyfin-web 12.4 | What the fix does |
|---|---|---|---|
| `stale-player` | Android app: after a video is started while audio plays, no audio or video plays again until the app restarts | `playbackManager` stops the audio player with its "stopped" event unbound, so it stays `_currentPlayer` with nothing loaded; the next play throws in `onPlaybackChanging` (`currentItem(activePlayer).ServerId`), and `playInternal` swallows it. Filed as [jellyfin-web #8900](https://github.com/jellyfin/jellyfin-web/issues/8900) | Clears that leftover before every `playbackManager.play`, and after 3 s idle, but not while a play is under way (from `play()` until its promise settles, or from a stop that names the next item until that one starts; 15 s at most): every change of item looks like the leftover until the server has answered |
| `wake-audio` | Audio silent and frozen after a video, a call or another app took the audio (mostly Android) | With audio normalization on (the default), audio plays through a Web Audio context that jellyfin-web creates once and never resumes | Wakes contexts that route a media element whenever media plays, while it plays, when the app comes back to the front, and on the next tap if one is required |
| `audio-route` | Android app with audio normalization off: music and audiobooks answer Jellyfin's own controls (the now-playing bar's pause, seek, stop and play) about half a second late, on the speaker and on Bluetooth; videos (the app's own player) and browsers on a computer answer at once | `htmlAudioPlayer` (`setCurrentSrc`) routes its `<audio>` element through Web Audio (`addGainElement`: a context and a gain node) only with normalization on; off, the element plays as it is, and Chromium on Android seems to play a plain media element through a power-saving output with deep buffers, Web Audio through its low-latency one. Routing the element through any context (normalization on, DogEar's voice boost) removes the delay. Not reported to Jellyfin | Once Jellyfin's audio player plays with normalization off and nothing routes its element, routes it as `addGainElement` does, with a gain of 1, and hands that gain node to the player as its own (`gainNode`), so normalization turned on later sets it instead of failing to route the element a second time. Routed once its context runs (at the next tap if the browser wants one), only for an element that asks for CORS (`crossOrigin`, which jellyfin-web sets for all but remote sources and never takes off: routed for good, the element must never play another site's media without it, silent through Web Audio), and only while `wake-audio` is on, which wakes that context when Android suspends it. The context keeps the low-latency output open until the app closes, as normalization's does. Only in the app (its `NativeInterface` bridge): Chrome on Android may have the delay too, unchecked |
| `bitrate-cap` | Android phones and tablets, in Chrome and in the Android app (its own video player too): with quality on Auto away from home, playback is capped far too low (about 9 Mbps on 5G, sometimes under 1 Mbps), so videos look poor or are transcoded down needlessly | `getMaxBandwidth` (`bitrateTest.ts`, also `ServerConnections.js`) caps the measured bitrate by `navigator.connection.downlinkMax`, which is in megabits per second, but divides it by 8 first: a byte rate used as a bit rate, so the cap is 8 times too low (`downlinkMax` 100 gives 8.75 Mbps, 2 gives 0.175). Only Android Chrome and WebView report `downlinkMax`, and on the home network Jellyfin lifts the result to at least 140 Mbps. Reported as [jellyfin-web #8554](https://github.com/jellyfin/jellyfin-web/issues/8554), confirmed by a maintainer | `downlinkMax` reads 8 times larger on the page (Jellyfin reads it nowhere else), so the cap comes out as Jellyfin means it: 70% of the link's top speed |
| `home-refresh` | Android app with its own video player (the default, ExoPlayer): after watching, Continue Watching and Next Up on the home screen don't change until you change page and come back | Those rows reload on playbackManager's `playbackstop` for a video (`emby-itemscontainer`, `data-monitor="videoplayback"`). The app's player manages its own playlist, so playbackManager would only send that on its `itemstopped`, which the app never sends: it reports to the server instead. Reported as [jellyfin-android #822](https://github.com/jellyfin/jellyfin-android/issues/822) (confirmed; a maintainer: "We probably need to explicitly refresh the screen after closing the player") | Notes the video the app's player was given (`window.ExoPlayer.play`), and once you're back on the page (the first touch or key press, or the page getting focus back; none reach it while the player covers it), sends playbackManager's `playbackstop` for it as Jellyfin would have |
| `app-fullscreen` | Android app with Jellyfin's web player: after a video ends, or after casting it to a Chromecast or another device (Play To), the app stays fullscreen and locked in landscape, sometimes on a black video screen with the controls over it | The video page calls `shell.enableFullscreen()` as it opens, and `disableFullscreen()` only in `onViewHideStopPlayback`, when you leave while a video still plays here; its stop handler removes that step before going back, and a cast keeps the page open with nothing playing here. Reported as [jellyfin-android #1133](https://github.com/jellyfin/jellyfin-android/issues/1133) and [#1850](https://github.com/jellyfin/jellyfin-android/issues/1850) | Once the video page that asked for fullscreen has been left, or playback has moved to a player that isn't local, and Jellyfin hasn't given fullscreen back within a second, calls `NativeShell.disableFullscreen()`. The page counts as left as it starts to close: the `viewbeforehide` that jellyfin-web's view manager fires on `#videoOsdPage` however it is left (a link, Back, the router's `pushState` or `replaceState`, a React page), the event `onViewHideStopPlayback` hangs on; heard on the page itself too, for a page in a layout of its own (the dashboard's), which takes the video page out of the document first. Back on that page still stops the cast, as Jellyfin does. Fullscreen asked for elsewhere (the book reader asks where the browser can't give it, and gives it back itself) is left alone |
| `app-links` | Android app: a link to another site, such as a plugin's changelog in the dashboard, opens inside the app with no way back; the app has to be closed and reopened | Markdown text (`MarkdownBox.tsx`) renders plain `<a href>` links. The app's web view hands links that open a new window to the browser (`onCreateWindow`), but its own client doesn't intercept same-window navigation. Reported as [jellyfin-web #8394](https://github.com/jellyfin/jellyfin-web/issues/8394) | Such a click goes to the phone's browser through `NativeShell.openUrl`, as jellyfin-web's own link buttons do. Only where the app's `NativeInterface` bridge exists |
| `app-autoplay` | Android app with Jellyfin's web player: a video started without a tap on the phone (from another device, with SyncPlay or "Play on", or one slow to load) stays black at 0:00 with no controls, and tapping it does nothing | The app's web view lets media start only right after a tap (`mediaPlaybackRequiresUserGesture`, Android's default). `htmlMediaHelper.js` `playWithPromise` swallows the `NotAllowedError` "because the user can still click the play button on the video element", but Jellyfin's video page has no such button and shows its controls only once playback starts. Reported as [jellyfin-android #2259](https://github.com/jellyfin/jellyfin-android/issues/2259) (closed without a fix) | A start the web view refused is made again at the next tap or key press on the page, which the web view allows; taps on buttons and links, and Back, are left alone. Only in the app (its `NativeInterface` bridge), only for Jellyfin's own video and audio elements |
| `app-bitrate` | Android app with its own video player (the default, ExoPlayer), quality on Auto: videos are held to 1.5 Mbps, so they are transcoded down and look poor, at home or away | The app's `ExoPlayerPlugin.js` hands the player both bitrates at once, `appSettings.maxStreamingBitrate(true/false, 'Video')`. Auto saves its detection only for the network Jellyfin thinks the phone is on (`maxbitrate-Video-<inNetwork>`), and `appSettings.js` answers 1,500,000 for one with nothing saved; the app's player then picks local or remote by its own, fresher, look at the network. Reported as [jellyfin-android #2227](https://github.com/jellyfin/jellyfin-android/issues/2227) | For a network on Auto with nothing saved, the player gets what it used for Auto before it read the web client's setting (jellyfin-android 2.7.2): no limit of the web client's, so the 120 Mbps of its own device profile, under the server's own limits. Not the other network's detection: that measured another link, and at home is lifted to at least 140 Mbps. A quality chosen in the settings, or a bitrate saved for that network, is left alone, and nothing is saved. Only in the app, wrapping its `ExoPlayer.play` |
| `cast-rejoin` | Android app with a Chromecast: soon after something starts playing on it (and again after a pause or buffering), the playing bar disappears and Remote Control closes, so the cast can't be controlled from the app until the Chromecast is picked again, and a skip right then can start the video over | Each time the receiver starts playing it reports `playbackstart`, and `plugins/chromecastPlayer/plugin.js` (`initializeChromecast`) answers it with `initializeCastPlayer()`, which calls `chrome.cast.initialize` again. In the app, `chrome.cast` is the app's own bridge (`chrome.cast.js`, `ChromecastConnection.initialize`), which answers by handing the session it is casting to to the session listener once more, as a new `Session` object. `onSessionConnected` takes that for a new connection: its `connect` handler clears `lastPlayerData` (the position reads `NaN` until the next progress report, and a seek meanwhile goes out as 0:00), and its `Identify` message makes the receiver, while playing, answer `playbackstop` (`IdentifyHandler`), so jellyfin-web hides the playing bar and closes Remote Control. Reported as [jellyfin-android #459](https://github.com/jellyfin/jellyfin-android/issues/459) (and [#785](https://github.com/jellyfin/jellyfin-android/issues/785), [#1744](https://github.com/jellyfin/jellyfin-android/issues/1744), [#1897](https://github.com/jellyfin/jellyfin-android/issues/1897)) | A reconnect to the session already connected (the same `sessionId`, the cast player still connected) still runs `onSessionConnected`, so Jellyfin's listeners move to the new `Session` object the bridge now talks to, but its `connect` event and its `Identify` are held back: nothing changed. A seek to an unknown position (`NaN`) is dropped instead of sent as 0:00. A new connection is left alone. Only in the app, on the cast player Jellyfin announces (`chromecastloaded`) |
| `app-script-cache` | Android app: jellyfin-web's main script (520 KB, about 180 KB compressed in 12.4) is downloaded and compiled afresh at every start of the app, a few hundred milliseconds of each start on a phone (measured in Chromium slowed to a phone's speed) | The app, not jellyfin-web: its web view client (`JellyfinWebViewClient.shouldInterceptRequest`) answers index.html's request for `main.*.bundle.js` with its own `native/injectionScript.js`, which adds the main script again as `<its src>?deferred=true&ts=<Date.now()>`: `main.jellyfin.bundle.js?<build hash>?deferred=true&ts=<time>`, a new URL at every start, so the web view never finds it in its cache, nor Chromium its compiled code. The `ts` is left over from the injection's first version (jellyfin-android `249bde9e`, 2021), where the time alone told that second request apart; the app has looked for `deferred` since, and the build hash changes the URL with every jellyfin-web. Not reported to Jellyfin | On the server alone. A GET of `/web/main.*.bundle.js` whose query is exactly that shape gets a 302 to the same URL without `&ts=…`, relative to its folder: `deferred=true` stays, so the app doesn't intercept it again, and the build hash stays, so a new jellyfin-web is a new URL. The web view keeps that URL (served as Jellyfin serves the script to browsers, with its ETag and Last-Modified) and its compiled code. A query without the build hash, and every other request, is left alone: browsers never send `deferred=true` |
| `app-notification` | Android app: the media notification's progress bar for music and books moves at 1x whatever the playback speed (at 1.5x it falls behind, and runs on past the end), and stays where it was after a seek made in the page | `mediaSessionSubscriber.ts` sends the app the position and length (`NativeShell.updateMediaSession`) without the speed, and only at its playback events (a start, pause, unpause), not after a seek; the app (`RemotePlayerService`) moves the bar on at 1x from the last position it was sent, and takes a new length only with a new item id. Not reported to Jellyfin | For jellyfin-web's own local audio at a speed other than 1x, the notification gets the position and length divided by the speed, under the item's id with the speed after it (`<id>@1.5`), so the bar keeps up and ends with the item; a seek from the bar (`playbackManager.seekMs` with the time alone, as `WebappFunctionChannel.seekTo` calls it) is multiplied back. After a seek or a change of speed in the page (the audio element's `seeked` and `ratechange`) the notification gets the position again, at any speed. What another plugin sends under an id of its own (DogEar's chapters, `<id>#<chapter>@<speed>`) is passed on as it is, and nothing is sent again while it shows. Hooked as the app sets `NativeShell`, so any other plugin's hook sits in front |
| `nowplaying-stop` | Phone layout: after stopping while Now Playing is open, the now-playing bar comes back showing the stopped item, and its play button does nothing | `remotecontrol.js` `updatePlayerState` tests `item !== null` (true for `undefined`), then reads `item.Type`. `Events.trigger` loops without a try, so the throw also aborts `playbackManager`'s own stop handling, and Now Playing's `appRouter.back()` | Runs each `playbackstop` listener on its own; when one failed and none went back, takes the back step Now Playing meant to |
| `mouse-cursor` | Phone layout with a mouse (Samsung DeX, Chromebooks, a phone or tablet with a mouse, a narrow browser window): over a video the pointer disappears once the controls fade, and moving the mouse doesn't bring it back | The video page hides the pointer with its controls (`mouseManager.js` `hideCursor`, the `mouseIdle` class on `<body>`), but `mouseManager.js` listens for pointer moves only when `!layoutManager.mobile`, so in the phone layout nothing takes `mouseIdle` off. Reported as [jellyfin-web #8716](https://github.com/jellyfin/jellyfin-web/issues/8716) and [jellyfin-android #2231](https://github.com/jellyfin/jellyfin-android/issues/2231) | A mouse moving more than 10 px (Jellyfin's own threshold) takes `mouseIdle` off, and when the controls fade again (the video page's `SHOW_VIDEO_OSD` event, `false`) it is put back. Touch and pens are left alone; the listener is there only while the page has the phone layout |
| `home-empty` | Phones (the Android app with the Web player, a phone's browser), and any window that crosses 900 px wide just then: back from a video watched in landscape, the home screen shows only its header, no rows and no libraries, until it is built again (another page and back, a restart). Only when the home screen's library list is over a minute old | The modern layout's side menu (`ResponsiveDrawer`) is a fixed `Drawer` at 900 px wide and over and a `SwipeableDrawer` under (MUI's `md`), so crossing that width remounts its contents, whose library list watches `['User', id, 'Views']` (`useUserViews`). Back on the home screen with that list stale, the menu fetches it again and `homesections.js` `loadSections` waits on the same query (`queryClient.fetchQuery`; `query` on master), joining that fetch. The phone turns upright as the video page closes (the app gives fullscreen back), the fixed menu goes with the fetch's last watcher, and TanStack Query 5 cancels the fetch (`Query.removeObserver`: `cancel({ revert: true })`, the request aborted); a call that joined it rejects with `CancelledError`, which `HomeTab` only logs. Reproduced with Chromium emulating the app, every fix off. Not reported to Jellyfin | A `fetchQuery` or `query` call waiting on a fetch that lost its last watcher meanwhile, and rejected with `CancelledError`, is made again (three times at most): it fetches the list anew, or joins the new menu's fetch. Any other failure, and a cancellation with watchers still there (a sign-out removing the query), stays Jellyfin's |
| `pause-key` | LG webOS TVs (webOS 6 and others that send the key the same way): pressing Pause on the remote does nothing since Jellyfin 12.0; Play and the on-screen pause button still work | The remote sends key code 19 with an empty `code`. `keyboardNavigation.js` `getKeyName` names a key by its key code first, then by its `code`, and 12.0 dropped `19: 'Pause'` from its table, so the key has no name. Reported as [jellyfin-web #8484](https://github.com/jellyfin/jellyfin-web/issues/8484) (and jellyfin-webos #360) | When Jellyfin leaves a key code 19 press unhandled (it marks every key it acts on), whatever `code` came with it (empty, or another name) but `"Pause"`, passes it on as the key newer firmware sends (`code: "Pause"`). Samsung's Tizen app bundles its own jellyfin-web, which no server plugin reaches |
| `tv-header` | TVs that load the server's web client (LG's webOS app, Xbox, PlayStation, TV browsers): with the display mode on Auto (the default; LG's app doesn't show the setting), pressing Save in Settings › Display makes the header (logo, Home and Favourites, search, the user button, the menu) disappear from the next page on, until the app restarts | Save calls `layoutManager.setLayout('')` every time, the field shown or not (`displaySettings.js`). For Auto, `setLayout` runs `autoLayout()`, which lays out for the TV with `setLayout('tv', false)` and announces it (`modechange`) with `modern` false, the TV being in `LegacyLayoutModes`; back in the outer call, `this.modern = !isLegacyLayout` with `''` turns it true. The legacy app hides its header while `modern` is true (`RootAppRouter.tsx`: `<AppHeader isHidden={layoutManager.modern \|\| …}>`, drawn again at each navigation). At start-up `init()` calls `autoLayout()` directly, so a restart puts it right. Reported as [jellyfin-web #8868](https://github.com/jellyfin/jellyfin-web/issues/8868) | At that second `modechange` (in `Events.trigger`, before any listener), with Auto saved: when the announcement just before it in the same step was the TV's layout with `modern` false and only `modern` turned true, `modern` goes back to false. A layout chosen in the settings is left alone, and so would be a TV layout that `autoLayout()` itself announces as modern. Installed where the page was laid out for a TV as it started, or where a layout other than Auto is saved. Samsung's Tizen app bundles its own jellyfin-web, which no server plugin reaches |
| `tv-guide-scroll` | The TV layout (LG's webOS app, Xbox, PlayStation, TV browsers, any browser set to it): in Live TV › Guide, moving down through the channels, the highlight goes off the bottom of the screen and the guide doesn't follow it, once there are more channels than about twice what fits (from the 7th row on a 720p screen); the guide moves late and too little | Since 10.9 (jellyfin-web `7607c8d`, "Fix iOS 12 crashing in scroller"), `lib/scroller/index.js` `ensureSizeInfo` measures the frame as the slider's `clientHeight` instead of the frame's own height. A horizontal slider is as wide as its frame, but the guide's vertical one is as tall as all its rows (`.programContainer` is `align-items: flex-start`), so `getPos`, where that size reaches the scroller's callers, centres a row on a frame as tall as the whole guide: the target falls short by half the difference, and `slideTo` in the TV layout only keeps it from going above the top. `guide.js` `onScrollerFocus` calls the vertical scroller's `toCenter(row, true)` at each Up or Down. Reported as [jellyfin-web #5705](https://github.com/jellyfin/jellyfin-web/issues/5705) (a confirmed regression; also jellyfin-web #8507, jellyfin-tizen #430, jellyfin-webos #364) | The guide's vertical scroller, and no other, has its `getPos` (each scroller's own property, which `to` behind `toStart`, `toCenter` and `toEnd`, and `getCenterPosition`, read at each call) wrapped: Jellyfin's answer for a row, with its `center`, `end` and `isVisible` worked out again on the frame's own height, measured at the time. Jellyfin's own `toCenter` then runs unchanged, `slideTo(itemPos.center, immediate, itemPos)`, so transform and native scrolling (as on webOS) and the guide's skip-when-visible stay Jellyfin's; where Jellyfin measured the frame right, its answer goes back untouched. The scroller is hooked as the focus enters it in the TV layout. Samsung's Tizen app bundles its own jellyfin-web, which no server plugin reaches |
| `native-subtitles` | Chrome, Edge, Brave and other Chromium browsers on a computer: in fullscreen, subtitles vanish once the controls fade out, mostly on 1440p and 4K screens, and come back while the mouse moves | Subtitle styling "Auto" (the default) uses Jellyfin's own subtitle element for Firefox, Safari and others, but leaves Chromium on the browser's text track renderer, whose subtitles vanish there. Reported as [jellyfin-web #6728](https://github.com/jellyfin/jellyfin-web/issues/6728) and [#8621](https://github.com/jellyfin/jellyfin-web/issues/8621) (also #5665, #8622) | While a video plays, "Auto" means Jellyfin's subtitle element on desktop Chromium too. "Native" or "Custom" chosen in Settings › Subtitles is left alone, and no setting is changed |
| `letter-bar` | Computers with a short window (about 610 to 775 px tall, such as 1366×768 laptops) and phones held upright with one about 575 to 715 px tall: the letter bar beside a library runs off the window; on a computer # and A sit under the top bar and can't be clicked, and on both the last letters (Y and Z) are below the window. (Below those heights Jellyfin shows no letter bar.) | `AlphabetPicker.tsx` puts the letters in a fixed box (`.alphaPicker-fixed-right`, from 96 px below the top to the bottom, its content centred) inside a MUI `Paper` with no height limit, so a column taller than the box overflows it at both ends. Reported as [jellyfin-web #8562](https://github.com/jellyfin/jellyfin-web/issues/8562) | The column is kept to the box's height and scrolls when it doesn't fit (`max-height: 100%; overflow-y: auto` on the `Paper`); where it fits, nothing changes. One style rule; the moment a letter bar appears (a 1 ms CSS animation's start event) is looked at once, to count and check it |
| `card-overlay` | Computers: after clicking a button on an item's picture (Mark played, Favourite, the ⋮ menu), the picture stays darkened with its buttons showing once the mouse leaves, until something else is clicked | `card.scss` shows the overlay on `.card-hoverable:hover` and on `:focus-within`. `:focus-within` is there for the keyboard and the remote, but a click focuses the button too, and it keeps the focus after the mouse leaves. Reported as [jellyfin-web #8542](https://github.com/jellyfin/jellyfin-web/issues/8542) | While the mouse isn't over the card and nothing in it has keyboard focus (`:focus-visible`), the overlay is hidden (`opacity: 0`), so keyboard and remote navigation keep it. Only the desktop layout has hoverable cards; browsers without `:has()` keep Jellyfin's behaviour |
| `kde-media-keys` | KDE Plasma with the Plasma Browser Integration extension (Firefox, Chrome and other Chromium browsers): once Jellyfin has changed page, Plasma's media widget and the media keys still show the track and Play/Pause works, but Next and Previous are greyed out until the page is reloaded | `viewManager.js` `dispatchViewEvent` sends `pagehide` from the old view on every change of view (React pages through `Page.tsx`'s `viewManager.hideView()`) as a `CustomEvent` with `bubbles: true`, so it reaches `window`. The extension's content script takes a `window` `pagehide` for the page going away (`sendPlayerGone()` empties its list of the page's media session actions); its page script sends that list again only when `setActionHandler` changes it, and jellyfin-web sets its handlers once, at start-up (`mediaSessionSubscriber.ts`). Reported as [jellyfin-web #5208](https://github.com/jellyfin/jellyfin-web/issues/5208) and [#5087](https://github.com/jellyfin/jellyfin-web/issues/5087) (also #6687) | That `pagehide` stops at `document`, short of `window`. Nothing in jellyfin-web listens for its page events on `window`: its listeners are on `document` (`pageClassOn`, `pageIdOn`, jQuery's delegation) and plugin pages' on their views, and those still hear it; the browser's real `pagehide`, fired on `window` alone, is untouched. Only where the extension's media session shim is on the page: its own `navigator.mediaSession.setActionHandler` and `playbackState` accessor, own properties where a browser's are the prototype's (DogEar wraps `setActionHandler` too, so that alone isn't the extension) |
| `episode-end` | Jellyfin Desktop (formerly Jellyfin Media Player) with its own player (mpv, the default), "Play next episode automatically" off: when an episode ends with the next one queued the screen goes black, and after Back the player's black container and its hidden scroll bar stay behind, until something else plays | `playbackmanager.js` `onPlaybackStopped` destroys an ended player only when nothing is to play next; with a next video queued it keeps the player for `nextTrack()`, which it calls only with autoplay on, and the video page stays open (its stop handler goes back only when the next item isn't a video). As the page closes, `onViewHideStopPlayback` stops the player (`playbackManager.stop`) only if `playbackManager.isPlayingVideo()`, which goes by the player's `currentSrc()`. jellyfin-web's html player keeps that in a private field (`#currentSrc`) that `htmlMediaHelper.js` `onEndedInternal` doesn't clear (it clears `_currentSrc`), so browsers still stop it; the desktop app's `mpvVideoPlayer.js` empties it as the video ends, so nothing stops or destroys the player. Reported as [jellyfin-desktop #634](https://github.com/jellyfin/jellyfin-desktop/issues/634) | When the video page starts closing (its `viewbeforehide`, heard on `document` ahead of the page's own handler) after such an end, and jellyfin-web has had its turn, a player still current on the ended episode gets the call the page makes for a video that plays, `playbackManager.stop(player)`: its stop event has playbackManager destroy and drop the player, as in browsers. Not when `isPlayingVideo()` sees it playing (Jellyfin stops it itself then), nor once something started playing or the next or previous item was asked for (`nextTrack`, `previousTrack`: the up-next prompt, the page's buttons, autoplay, when playbackManager has one to play: Previous on the first episode plays nothing), which may still be loading. The page staying open at the end is left as it is (its Next button plays the next episode). Only in the desktop app (`window.jmpInfo`, set by its script as each page is created) |
| `subtitle-offset` | Every web player (browsers, the Android app, TVs): a subtitle offset typed into the box beyond 30 s either way is cut back to 30 when you press Enter, and the player's G and H keys stop at 30 | `subtitlesync.js` hands the typed number, and the G and H keys (`video/index.js`, through `update()`) the slider's value a step down or up, to the slider beside the box (`subtitleSyncSlider.updateOffset`), a range input limited to `min="-30" max="30"`, which clamps it; the offset applied and the box then show 30. Reported as [jellyfin-web #3783](https://github.com/jellyfin/jellyfin-web/issues/3783) (confirmed) | The slider's own `updateOffset` is wrapped as Jellyfin gives it to the slider (a setter for it on `HTMLInputElement.prototype` takes the assignment): an offset beyond the slider's range has the range widened to hold it, then Jellyfin's `updateOffset` sets it, so the player gets that offset, once |
| `dashboard-pages` | Dashboard: "Unexpected Application Error! r.map is not a function", often behind a reverse proxy, and it stays broken until the browser's stored data is cleared | The dashboard menu lists plugin pages from `GET /web/ConfigurationPages` (`PluginDrawerSection.tsx`: `pagesInfo?.map`). An answer that isn't JSON (an empty body, or `index.html` from a proxy serving `/web/` itself) comes back from axios as text (`silentJSONParsing`), and `.map` on text throws. react-query keeps it in IndexedDB (`jellyfin-query-cache`, up to a day) and the dashboard crashes on it before fetching again. Reported as [jellyfin-web #8190](https://github.com/jellyfin/jellyfin-web/issues/8190) | Such an answer reads as an empty list (`XMLHttpRequest` `responseText` for that request only), and a saved non-list for `ConfigurationPages` is dropped from idb-keyval's store at start-up, before jellyfin-web restores it: the store is looked through once a week while the fix is on (no such answer gets saved then), and at the first page load after it was off |
| `user-policy` | Dashboard › Users › a user: after the Access tab (libraries, channels, devices) or Parental Control (maximum rating, tags, schedules) is saved, saving the Profile tab in the same visit silently puts those settings back on the server, parental limits included | The user page (`routes/users/edit.tsx`) loads the user once through the query cache (`useUser`, key `['User', id]`); its tabs are one route (`users/:userId/:tab`), so it stays mounted and doesn't fetch the user again. Profile (`Profile.tsx`) saves that cached user with its whole `Policy`. Access and Parental Control read the user afresh and save its policy (`ApiClient.updateUserPolicy`; on master the SDK's `updateUserPolicy`) without marking `['User', id]` stale, so Profile sends the old policy back. The cache keeps an answer a minute and across reloads, so coming back to the user within that does the same. Not reported to Jellyfin (no issue found) | After a policy save the server accepted (`POST /Users/<id>/Policy`, through `fetch` or `XMLHttpRequest`), if the user's cached answer is still the one from when the server answered (not marked stale, not fetched since) half a second later, it is marked stale (Jellyfin's own `invalidateQueries`, that query only), so the page fetches the user again and Profile saves what the server has. The half second lets Jellyfin's own refresh go first (Profile's own save has one) |
| `dashboard-live` | Dashboard, left open (an admin keeping it on a spare screen): since 10.11 the Activity list never changes, and under Devices someone who stopped by closing the page or the app, or who signed out, stays on as if still playing, the time frozen, until the page is reloaded or left and opened again | Devices (`DevicesWidget.tsx`, `useLiveSessions.ts`) fetches `['Sessions', { activeWithinSeconds: 960 }]` once, then merges each Sessions message (`api.subscribe`; the server sends every session it has, at each session event) into it, after jellyfin-web's own filter (`filterSessions.ts`: active within 95 s, playing or signed in), by `DeviceId`: an entry is replaced or added, never taken away, and two sessions sharing a device id become one. Activity and Alerts (`ActivityLogWidget.tsx`, `AlertsLogWidget.tsx`: `useLogEntries`, `staleTime` 0, `refetchOnMount` false) are fetched as the page mounts, and again only when the window gets the focus back: nothing asks for the server's `ActivityLogEntry` messages, which 10.10's dashboard followed (`activitylog.js`). Reported as [jellyfin-web #7561](https://github.com/jellyfin/jellyfin-web/issues/7561) | Right after jellyfin-web's own handler of each Sessions message has written the list (its handler wrapped as it subscribes, through the SDK `Api`'s `subscribe`), a Devices list on screen holding anything but the message's sessions that jellyfin-web's filter keeps is set to those: the cards it had first, in their order (by session `Id`), then new ones in the server's order; an empty list clears it. The list fetched as the page opened stays until a message comes. While the dashboard home shows its Activity lists (one answered: the server gives the activity log to admins only), the server's `ActivityLogEntry` messages are asked for (`ActivityLogEntryStart` through `apiClient.subscribe`, stopped when the lists go), and a second after one (the entries of that second together) the lists on screen are fetched again (Jellyfin's own `invalidateQueries`, those queries only) |
| `home-rows` | Every web client on 12.x: after watching something or marking it played, Continue Watching, Next Up and Recently Added keep showing what was there before for up to a minute, even after a refresh | 12.x loads those rows through its query cache (`queryClient.fetchQuery` in 12.4, `queryClient.query` on master since [jellyfin-web #8862](https://github.com/jellyfin/jellyfin-web/pull/8862), which doesn't go through `fetchQuery`; keys `['User', id, 'ResumeItems' / 'NextUp' / 'LatestMedia', ...]`), which counts an answer fresh for a minute and saves it to IndexedDB across reloads (restored as the page loads: the persister's `hydrate`). A watch-status change (`UserDataChanged`, `QueryClientEventHandler.tsx`) marks only `['User', id, 'Items']` stale, which doesn't cover those keys. Reported as [jellyfin-web #8498](https://github.com/jellyfin/jellyfin-web/issues/8498) (reproducible on the demo server) and [#8543](https://github.com/jellyfin/jellyfin-web/issues/8543) | When Jellyfin marks `['User', id, 'Items']` stale (its `invalidateQueries`, wrapped), that user's cached home rows are marked stale with it, so the home screen fetches them anew; and each row restored with an answer from before the page loaded (which may predate a change; or stamped later than now, the device's clock set back since) is marked stale as it is restored (`Query.invalidate`, heard on the query cache's own events: `added` as `hydrate` builds it, or `setState` onto a query a `useQuery` built first; and looked for once when the cache is found). Marked stale, a row is fetched anew however Jellyfin loads it: `fetchQuery`, `query`, or a `useQuery` mounting. Otherwise they keep Jellyfin's cache. The query client is the `client` prop of the provider at the top of jellyfin-web's React tree, found from `#reactRoot` as soon as React first renders |
| `shuffle-order` | Every web client: with a filter on (only unplayed movies, favourite songs), Shuffle plays the items in the order shown | The library's Shuffle button (`ShuffleButton.tsx`), with filters on, calls `playbackManager.play({ items, queryOptions: { SortBy: ['Random'] } })` without `shuffle: true`; for movies, episodes and songs `play()` takes `items` as they come, and the random sort only applies when a folder's contents are fetched. Reported as [jellyfin-web #8617](https://github.com/jellyfin/jellyfin-web/issues/8617) (confirmed) | Such a queue is shuffled before it plays. Series and albums are left as they are |
| `stream-position` | Every web player: changing the quality, the audio track or a burned-in subtitle again while the video is still loading from a change starts it from 0:00 | `playbackManager` reloads at `getCurrentTicks(player)`: `player.currentTime()` plus the stream's transcoding offset. Until the new stream starts it still holds the old stream's offset while the video element is already at 0, so a second change reads the old offset (often 0). Reported as [jellyfin-web #8725](https://github.com/jellyfin/jellyfin-web/issues/8725) | The position before the first change is kept; while the reloads run (from the video element's `loadstart` until the last change's reload is `playing`; each change expects a reload of its own), a further change finds the player's time answered from it, so the reload starts there |
| `stream-speed` | Every web player (browsers, the Android app with its Web player): with a video playing faster or slower, changing the quality, the audio track (always in Chrome and Firefox, and in any transcode) or a burned-in subtitle puts it back at 1x, and the speed menu shows 1x; the next item plays at the chosen speed again. The same after a seek in a transcode that isn't HLS, and when Jellyfin retries a video that failed to play with a transcode | `playbackManager` reloads through `changeStream` and `setSrcIntoPlayer`: `htmlVideoPlayer.play` gives the same `<video>` a new source (`setCurrentSrc`: its `src`, through `applySrc`, or hls.js `attachMedia`), and a new source sets `playbackRate` back to `defaultPlaybackRate`, 1 (the HTML spec's load algorithm; seen in Chromium). Only the video page's `updatePlaybackRate` (`video/index.js`) sets the speed again, from the `playbackRateSpeed` that `playbackManager.setPlaybackRate` keeps in `sessionStorage`, on `playbackstart` and `mediastreamschange`, and a reload fires neither. The audio track reloads where the player can't switch tracks itself (`canSetAudioStreamIndex`: `canPlaySecondaryAudio`, false in Firefox and in Chrome without its experimental features). Not reported to Jellyfin for the web player; [jellyfin-android #1023](https://github.com/jellyfin/jellyfin-android/issues/1023) reports the same in the app's own player (ExoPlayer), which no plugin reaches | Before a quality, audio or subtitle change or a seek (`playbackManager`'s, wrapped once for this fix and `stream-position`), and at the player's `error` (which `playbackManager` retries from), the video element's speed is remembered if it is the user's (`playbackRateSpeed`, other than 1: not a speed SyncPlay set to catch up); once the reload that follows (the element's `loadstart` within 15 s) plays, for the same item, a speed back at 1 is set again with `player.setPlaybackRate`, jellyfin-web's own, so the speed menu agrees. Each change while one is remembered expects a reload of its own. A speed picked while it reloads stays the user's, and audio, the app's own player and the desktop app's (no such element) are left alone. Not copying the speed into `defaultPlaybackRate`, which would keep it through any load: that would keep SyncPlay's speeds too, and hide from the check what Jellyfin does |
| `playing-favorite` | Every app (the web client, the Android and Android TV apps, Swiftfin, Kodi): marking the song or video that's playing as a favourite, or taking it off the favourites, is undone within seconds, or when it stops | The server, not jellyfin-web: `SessionManager` saves each progress report and the stop report (`PlaybackProgress`, `PlaybackFinished`) with the user data it reads off its session's own copy of the item (`FullNowPlayingItem`, loaded with its user data as playback started), and `SaveUserData` writes every field back, the favourite included. The favourite button (`MarkFavorite`) saves through another copy, which leaves the session's as it was: always for songs and audiobooks, which `LibraryManager` doesn't keep, and for a video whose kept copy was replaced since. Reported as [jellyfin #14981](https://github.com/jellyfin/jellyfin/issues/14981) and [jellyfin-web #8595](https://github.com/jellyfin/jellyfin-web/issues/8595) | On the server alone. A favourite set or taken off (or any rating or user data save) for an item that a session of the user plays is remembered; a playback report's save of that item that writes another favourite is followed at once by a save of the user's choice, through the same copy, as the favourite button saves. That refreshes the session's copy, so the later reports keep it, and Jellyfin tells every app. Remembered until the item has stopped on every device that played it then, or a day; after a restart nothing is put back |
| `server-name` | Every web client on 12.x: after signing out and back in (as the same user or another), the top bar and the menu show "Jellyfin" instead of the server's name, and the dashboard's server name and version are blank, for a minute or longer, even after a reload | Signing out (`Dashboard.logout`) revokes the token, then clears the query cache; a component rendering meanwhile fetches `['SystemInfo']` again with the revoked token, and the server answers 401. The query cache's `onError` (`queryClient.ts`) answers a 401 with `setQueryData(key, null)`, which turns the refused query (stale, as any failed one) into an answer of `null` counted fresh for a minute and saved to IndexedDB (`jellyfin-query-cache`), so the next sign-in and a reload fetch nothing, and `ServerButton.tsx` and `DrawerHeaderLink.tsx` show `systemInfo?.ServerName \|\| 'Jellyfin'`. Other queries refused while signing out (`/UserViews`, `/SyncPlay/List`, before the cache was cleared) get the same fresh `null`. Reported as [jellyfin-web #8753](https://github.com/jellyfin/jellyfin-web/issues/8753) | Once jellyfin-web's handler has run, a query refused with 401 that it left as a fresh answer, whatever its key, is marked stale (`Query.invalidate`: marked only, nothing is fetched then): the `null` stays, as Jellyfin means, but the next sign-in, page or reload fetches it again. Heard on the query cache's own events; nothing of jellyfin-web's is wrapped |
| `ui-language` | Every web client (browsers, the Android app) whose display language (Settings › Display) isn't the browser's: Dashboard › Scheduled Tasks switches to the browser's language, and re-sorts, as soon as a task's progress comes in; the dashboard's running-task text and a video's audio and subtitle names (track information) are in the browser's language too | Since 12.4 the server writes its text in the language each request asks for (ASP.NET Core request localization: a `culture` / `ui-culture` query parameter, else `Accept-Language`), and fixes a WebSocket's language as it opens (`WebSocketManager` keeps the upgrade request's culture for every message). jellyfin-web's SDK sends `Accept-Language` in the display language with its own requests (`compat.ts`, `deviceInfo.languages`), but its WebSocket (`@jellyfin/sdk` 1.0.2's `WebSocketService`, `ws(s)://<server>/socket?ApiKey=<token>`, which carries every live update in 12.x) can carry no header, and the API client's fetches (jellyfin-apiclient: `getItem` and the dashboard's older pages) send none, so the browser's `Accept-Language` decides both. Reported as [jellyfin #18516](https://github.com/jellyfin/jellyfin/issues/18516) and [jellyfin-web #8708](https://github.com/jellyfin/jellyfin-web/issues/8708) (also #7080, #8468) | While the display language (`<html lang>`, which jellyfin-web sets) isn't the browser's first language, a WebSocket opened to the server's `/socket` without a culture gets `ui-culture=<display language>`, and a `fetch` to the server's API (outside `/web/`) without an `Accept-Language` gets the one the SDK sends (`fr-ca,fr`). Decided as each is made: jellyfin-web reopens its socket itself when the display language changes (`LANGUAGE_CHANGE` updates the SDK, whose `update()` reopens it), so the new one is in the new language. Where the two languages agree, as for everyone who hasn't picked one, nothing changes |
| `movie-posters` | Computers, phones and the Android app (the modern layout, 12.x's default; not the TV layout): a movies library's Movies tab shows every movie as a square instead of a poster when half or more of the movies on the page have squarish pictures (concert films, home videos, fan art), or none has a picture of known size; ordinary 2:3 posters look fine | With the Primary image type (the default), `ItemsView.tsx` asks for `CardShape.Auto`, and `setCardData` (`cardBuilder.js`) picks one shape for the whole page from the median `PrimaryImageAspectRatio` of its items (`imageLoader.js` `getPrimaryImageAspectRatio`, which snaps it to 2:3, 16:9, 1 or 4:3 when close): over 0.8 gives squares, 1.33 and over backdrops, and no ratio at all squares too (its fallback). The legacy layout's Movies grid always used posters (`movies.js`). Reported as [jellyfin-web #8485](https://github.com/jellyfin/jellyfin-web/issues/8485) ([jellyfin-web #8599](https://github.com/jellyfin/jellyfin-web/pull/8599), open, forces posters there) | On that tab, a Movie card Jellyfin made square gets a poster's height (the portrait padder's 150%) and, under 31.25em wide, where `card.scss` gives squares half the row and posters a third, a poster's width; from 31.25em up both widths are the same. Style rules under a class on `<html>`, there while the page is that tab, worked out as jellyfin-web works it out (the route `/movies`, its `tab`, else the user's landing tab for the library, and the tab's view settings, `movies - <library id>` in `localStorage`) at each change of the router's state (its `HISTORY_UPDATE`, before React draws the page), of the view settings (usehooks-ts' `local-storage` event) and of page (`viewshow`): React's renders are never fought. The picture fills the taller card as every card picture does (`object-fit: cover`, its sides cut off), at the width Jellyfin asked for. The Banner, Disc (squares on purpose), Logo and Thumb image types, a page Auto makes backdrops, the other tabs and libraries, and the TV and legacy layouts are left alone |
| `cast-repair` | Chrome, Edge and other Chromium browsers, and the Android app, with a Chromecast: after Disconnect in the cast menu, picking the Chromecast again does nothing until the page is reloaded or the app restarted | Disconnect ends a remote player's session only for a player listing `EndSession` among its commands (`playerSelectionMenu.js` `disconnectFromPlayer`, the same in `RemotePlayActiveMenu.tsx`), and the Chromecast (`getCurrentTargetInfo`) doesn't: Disconnect only makes this device's player the active one again, and the cast session stays connected, whatever plays on it playing on. Picking the Chromecast asks it to pair (`ChromecastPlayer.tryPair`), which refuses (`tryPair failed`) whenever its `CastPlayer` is still `ACTIVE`; a session that ended without the cast player hearing of it is refused the same way. Reported as [jellyfin-android #1842](https://github.com/jellyfin/jellyfin-android/issues/1842) and [jellyfin-web #35](https://github.com/jellyfin/jellyfin-web/issues/35) | That refusal, while the Chromecast isn't the active player, is answered: a session still connected is taken back (the pairing succeeds, as a reload's auto-join would, and the playing bar gets the state the cast player kept meanwhile); one no longer connected is cleared as Jellyfin clears an ended one (`sessionUpdateListener(false)`), and a Chromecast is asked for again. Taking it back skips the browser's list of Chromecasts: to cast to another one, stop the cast first (on the Chromecast, or in Chrome's cast menu). Wraps `ChromecastPlayer.tryPair` on the cast player Jellyfin announces (`chromecastloaded`) |
| `parental-refusal` | Every web client: once a signed-in user's access schedule has ended (Dashboard › Users › Parental Control), pages come up empty ("Nothing here") or keep loading, even after a reload, instead of signing them out with "Access is currently restricted. Please try again later." | The server, then jellyfin-web. Outside the schedule every request of the user's is refused with a bare 403 (`DefaultAuthorizationHandler`: `context.Fail()`). jellyfin-web signs out only a 403 with `X-Application-Error-Code: ParentalControl` (`appRouter.onRequestFail`, on the API client's `requestfail`), which only jellyfin-apiclient's own requests raise (fetch), not the SDK's (axios), which load most of 12.x's pages. And its message never shows: `showForcedLogoutMessage` hands its timer `onForcedLogoutMessageTimeout` unbound, which reads `forcedLogoutMsg` off `window`. Reported as [jellyfin #17740](https://github.com/jellyfin/jellyfin/issues/17740) and [jellyfin-web #4447](https://github.com/jellyfin/jellyfin-web/issues/4447) | On the server, such a refusal gets `X-Application-Error-Code: ParentalControl` (an administrator, a sign-in refused, or a user refused for being remote without remote access, is left alone). In the web client, a refusal carrying it that jellyfin-web wasn't told of (the SDK's) goes to the API client's `requestfail` through jellyfin-web's own `Events`, as jellyfin-apiclient's own do, so the first one signs out: once for the refused requests of a page, not on the sign-in pages, and not again for the API client's own. And the message the router set aside is shown, with its own function, once its timer has left it |
| `keep-sign-in` | Every web client: opening or reloading Jellyfin while the server can't answer for a moment (a reverse proxy's 502 or timeout, the connection dropping between two requests, a page reloaded quickly in some browsers) signs the user out, and the saved sign-in is gone, so they must sign in again | Once the server has answered `/System/Info/Public` (`tryReconnect`), `connectionManager.js` `validateAuthentication` checks the saved token with a GET of `/System/Info` (`utils/fetch.js` `ajax`, which rejects for a status of 400 or more, a network failure, or a body that isn't JSON), and its error handler clears `UserId` and `AccessToken` whatever the failure, not only for a refused token (401, 403). That server object is the saved one (`getAvailableServers` copies only the list), so `onSuccessfulConnection` saves it cleared to `jellyfin_credentials`, and the sign-in page comes up, after a reload too. It runs at every page load (`ConnectionRequired.tsx`) while auto-login is on. Reported as [jellyfin-web #8905](https://github.com/jellyfin/jellyfin-web/issues/8905) | That one request (a GET of `/System/Info` with a token in its `Authorization` header, before jellyfin-web's first `connected`, which follows it) is answered only once the server has really answered: a network failure, 408, 429 or 5xx is asked again after 1, 2, 4, 8, then every 16 s (later if the server's `Retry-After` says so) for up to 90 s, while jellyfin-web shows its loading spinner (the check has no timeout of its own). Any other answer (2xx, 401, 403, another 4xx, a 200 that isn't JSON) goes to jellyfin-web as it came, and so does the last one at 90 s, as Jellyfin has it now. Once the page is going (`pagehide`), nothing is answered, so a request a reload aborted never reaches the handler. Other `/System/Info` requests (the dashboard's, `apiClient.getSystemInfo`) and the sign-in without auto-login are left alone |

Other plugins can use `window.__webClientFixes`: `wakeAudio(reason)` and `contextStates()`. DogEar calls
`wakeAudio` before it starts a book. The object also holds `modes` (each fix's mode on this page), `applied` (counts),
`log` (the last 50 times a fix stepped in) and `checks` (the last 50 check results sent), handy for checking a device in
its developer tools.

## After a Jellyfin upgrade

Fixes are workarounds, and each should go once Jellyfin fixes its bug. The plugin finds out by itself. When the server
starts on a newer Jellyfin version than last time, each fix that is switched on goes through these steps:

| Mode | The fix | What devices do | Ends |
|---|---|---|---|
| **Checking** | still on | report when the situation behind the bug comes up and Jellyfin handles it by itself (a *clean pass*), or when the bug happens | **5 clean passes on 2 different days, from at least 2 devices**, with no bug: *Watching*. **The bug**: back *on* until the next upgrade. **Jellyfin fixed it**, where one look settles that (`fixed`, the subtitle fix's check): *Retired* at once. **30 days** without enough clean passes: back *on*, checks end |
| **Watching** | off | Jellyfin runs as it is; when the bug shows up anyway, the device reports it and switches the fix back on at once | **The bug**: back *on* for every device. **30 days** without it: *Retired* |
| **Retired** | off | nothing: the script leaves it out | an admin turns it back on (*Turn back on*, or its switch off and on), or Jellyfin is downgraded below the version that handled the bug |

Every check and watch has a fixed end, and nothing is checked between upgrades. A device counts once an hour at most
(and sends a clean pass no more often; a check keeps track of 32 devices at most), and one device alone can't retire a
fix checked by clean passes for everyone: with a single affected device (one LG TV, say) the check simply ends after 30
days and the fix stays on. Only a fix one look settles (`native-subtitles`) retires on one device's word.
Changes reach a device at its next page load, like a change of switches.

What counts, for each fix:

- `stale-player`: a video started in the Android app while audio played. Six seconds later the audio player having let
  go, with no other local player current (the app's own player took the video), is a clean pass; still current with
  nothing loaded is the bug (and it is cleared, as the fix always does). The app's web or external video player
  becoming current tells nothing either way. While a play is under way (as in the table above) nothing is judged or
  cleared: an ordinary change of item, a tap on another song while the server answers, or `nextTrack`, leaves the audio
  player current with nothing loaded for that long too. The judgement comes once that play has landed.
- `wake-audio`: media starting while the audio output that routes it sleeps. While checking or watching, Jellyfin gets
  1.5 s to wake it by itself: awake by then is a clean pass (counted on Android only, where the bug is), still asleep is
  the bug, and it is woken. Only the element that started counts: jellyfin-web routes only its audio player through Web
  Audio, so a video starting says nothing about that context; nor does a context falling asleep while nothing it routes
  plays. While checking, a wake another plugin asks for (DogEar's) is done at once, and that play isn't counted. The
  context `audio-route` makes counts as jellyfin-web's: its gain node is the player's own from then on.
- `audio-route`: jellyfin-web's audio player playing (its `playing` event) in the Android app with audio normalization off
  (`<user id>-selectAudioNormalization` in `localStorage`, as jellyfin-web reads it). A Web Audio graph jellyfin-web built
  itself while normalization was off (the player's `gainNode`) is a clean pass; no graph at all is the bug (and the
  element is routed, as the fix always does). A graph built while normalization was on, which stays once it is turned
  off, and one another plugin built (DogEar's voice boost), tell nothing. The delay itself can't be seen from the page,
  only its cause, so a web view that someday answers at once without Web Audio still reads as the bug, and the fix stays
  on until a plugin release takes it out.
- `bitrate-cap`: an Auto bitrate detection away from home, as Jellyfin saves it (`maxbitrate-Video-false`). While checking
  the fix still corrects the link speed, so the result shows which formula Jellyfin used: exactly at the cap its division
  by 8 gives is the bug; above it is a clean pass. A result below either cap says nothing, so with typical mobile speeds
  checks are often inconclusive and simply end with the fix on. Only a link speed read for that very detection counts
  (one read at home, or for a detection Jellyfin keeps without saving, doesn't carry over). Watching (off), a result exactly at the 8-times-too-low
  cap is the bug, and the fix is on again from the next detection (Jellyfin keeps a detection for up to an hour).
- `home-refresh`: coming back from the app's player after a video. Jellyfin announcing the end by itself (playbackManager's
  `playbackstop` for that video) before you're back is a clean pass; no announcement is the bug (and it is announced, as
  the fix always does).
- `app-fullscreen`: in the Android app only (LG's webOS app has the same shell functions, not the bug), the video page
  that asked for fullscreen closing (its `viewbeforehide`, however it is left), or playback moving to another device,
  while the app is fullscreen. Jellyfin giving fullscreen back within a second is a clean pass; staying fullscreen is
  the bug (and it's given back, as the fix always does). A page that gives it back before it is left tells nothing
  either way, and neither does fullscreen asked for by any other page (the book reader's).
- `app-links`: not checked: finding out would mean letting a link trap the app. A plugin release retires it once the app
  is known to be fixed.
- `app-autoplay`: the first start of one of Jellyfin's video or audio elements in the Android app made without a tap
  (`navigator.userActivation` not active). Starting is a clean pass; the web view refusing it (`NotAllowedError`) is
  the bug (and it starts at the next tap, as the fix always does). Later starts of the same element tell nothing: once
  it has played, the web view lets it play.
- `app-bitrate`: the app's own player starting with Auto on and nothing saved for a network. Jellyfin handing the
  player anything but its 1.5 Mbps fallback for that network is a clean pass; 1.5 Mbps is the bug (and the app's own
  Auto is handed over instead, as the fix always does).
- `cast-rejoin`: in the Android app, a reconnect to the Chromecast session already connected (`onSessionConnected` with
  the same `sessionId` while the cast player is connected). Jellyfin announcing it as a connection (`connect`) or
  sending `Identify` is the bug (and held back, as the fix always does); doing neither, `onSessionConnected` returning
  rather than failing on the way, is a clean pass. So is the receiver starting to play (its `playbackstart`) with no
  reconnect within 10 s, still in the same session: Jellyfin no longer sets up again on it. Watching, a reconnect runs as Jellyfin's until it is
  announced as a connection, which is reported, and from then on held back; a seek to an unknown position is sent as
  Jellyfin sends it until then.
- `app-script-cache`: checked by the server itself, on each request for jellyfin-web's main script with the app's
  `?<build hash>?deferred=true`. With `&ts=<time>` after it is the bug (and it is redirected, as the fix always does);
  without, a clean pass: an app that no longer adds the time. The fix's own redirect target has that shape too, but it
  always follows a request with the time from the same start, whose bug has ended the check by then (on until the next
  upgrade). A script request carries no sign-in, so a clean pass counts only from an address the Android app was
  signed in from in the last 7 days, and for that sign-in's device (of several behind one address, the one its user
  agent's model names, else the address itself, as one device): an invented user agent from anywhere else can't retire
  the fix. A bug counts from anywhere, for no device in particular: it can only keep the fix on, or bring it back, and a
  phone on mobile data starts from a new address each time. Behind a reverse proxy, clean passes count only once it is
  a known proxy in Jellyfin's networking settings (until then every request seems to come from the proxy). So the check
  follows the apps in use, not Jellyfin: it retires the fix only once every app that starts has stopped adding the
  time, and watching, the first start of an older app brings it back, and is redirected.
- `app-notification`: not checked. jellyfin-web sending the notification a speed (`playbackRate`) wouldn't show that
  the app uses it: the app copies a fixed list of keys (`NativeInterface.kt` `updateMediaSession`) and sets 1x itself
  (`MediaExtensions.kt`). So the fix sends listening time without the speed, whatever jellyfin-web sends (an app that
  read it would apply it twice), and stays on through upgrades until it's switched off, or a plugin release retires it
  once both jellyfin-web and the app handle the speed.
- `nowplaying-stop`: playback stopping with nothing next while Now Playing is open in the phone layout. Every listener
  getting through is a clean pass; one failing with a `TypeError` (Now Playing reading `item.Type` on `undefined`,
  however the browser words it) is the bug. A video's stop (a cast's, say) tells nothing: Now Playing only fails on
  audio. A listener failing anywhere else (the computer layout, Now Playing closed) or with another error tells nothing
  either, though it is still run on its own. Watching, Jellyfin's own event dispatch runs untouched.
- `mouse-cursor`: a mouse moving in the phone layout while Jellyfin has the pointer hidden. Jellyfin showing it again
  by itself is a clean pass; still hidden is the bug (and it is shown, as the fix always does). Touch, pens and the
  desktop layout tell nothing.
- `home-empty`: a `fetchQuery` or `query` call that joined a fetch already under way, cancelled as the query's last
  watcher went (the side menu changing at 900 px). The call answering is a clean pass; rejecting with `CancelledError`
  is the bug (and it is made again, as the fix always does). A call that started the fetch itself tells nothing: TanStack
  gives that one the answer it had (with none cached yet, it rejects too, and counts as the bug: home is empty all the
  same).
- `pause-key`: a Pause press from the remote (key code 19 with any `code` but `"Pause"`). Jellyfin handling it by itself
  is a clean pass; leaving it unhandled is the bug (and the press is passed on, as the fix always does).
- `tv-header`: Settings › Display saved with the display mode on Auto on a device Jellyfin lays out for the TV, judged
  once `setLayout` is done (a microtask after its last `modechange`): the TV's layout with Auto saved. `modern` turned
  true after `autoLayout()` announced the TV's layout with it false is the bug (and it is put back, as the fix always
  does); `modern` left false is a clean pass. A layout chosen in the settings tells nothing. Watching, Jellyfin's code
  runs as it is, and once the bug is reported `modern` is put back, before the next page is drawn.
- `tv-guide-scroll`: an Up or Down in the Live TV guide in the TV layout, in a guide taller than its frame, judged in
  Jellyfin's own `getPos` answer for the focused row, as `toCenter` asks for it before scrolling, inside the focus
  event (any other caller of `getPos` gets the corrected answer, neither judged nor counted). Jellyfin's target
  leaving the row outside the frame is the bug (and the answer is corrected, so the row is centred, as the fix always
  does); Jellyfin's target equal to the centred one, short of either end of the guide (where both would stop alike), is
  a clean pass. A row Jellyfin would leave on screen but off centre tells nothing (it is still centred while the fix is
  on). Watching, `getPos` gives Jellyfin's answer as it is until its target would leave a row off screen: that row is
  reported, and centred, and so is every row after it.
- `native-subtitles`: clean passes don't apply. Instead, once a page, one video reads subtitle styling as Jellyfin's own
  "Auto", to see what Jellyfin picks by itself in a Chromium browser on a computer. The browser's text track is the
  bug: the fix stays on, and is back from the next subtitle track on (that one video shows subtitles the browser's
  way). Jellyfin's own subtitle element means Jellyfin fixed it (`fixed`): the fix is retired at once. It looks only
  outside fullscreen, and three times a page at most. Meanwhile its *State* on the settings page shows what the check
  waits for (the fix's `Waiting` in `Fixes.cs`) instead of a count.
- `letter-bar`: a library's letter bar appearing with more letters than fit beside the library. Jellyfin keeping them
  inside (within the space, or scrolling) is a clean pass; running past it is the bug. It is measured without the
  fix's rule, so the check sees what Jellyfin does by itself.
- `card-overlay`: the mouse leaving a card after a click on one of its overlay buttons, the button still focused (and
  not by the keyboard). Jellyfin's overlay gone by itself is a clean pass; still showing is the bug. It is measured
  without the fix's rule.
- `kde-media-keys`: a page change (jellyfin-web's `viewhide`, sent just before its `pagehide`) on a page with the Plasma
  Browser Integration's media session shim. Its `pagehide` reaching `document` on its way to `window` is the bug (and it
  stops there, as the fix always does); no `pagehide` on its way there is a clean pass. Watching, it is caught at
  `document` too, so the bug is reported and repaired before the extension hears it. Pages without the extension tell
  nothing. Few devices have it, so a check often ends after 30 days with the fix on, which costs the others only a look
  at each page change's `pagehide`.
- `episode-end`: in the desktop app, the video page closing after an episode ended with the next video queued (nothing
  started, nor another item asked for, since), while jellyfin-web's own test (`isPlayingVideo`) misses the ended player,
  or it was let go already. The player let go with nothing of it left on the page (no `.videoPlayerContainer`, no
  `hide-scroll`) is a clean pass; still current on the ended episode is the bug (and it is stopped, as the fix always
  does). The app's mpv player passing jellyfin-web's test (keeping its `currentSrc` at the end, as the html player does)
  is the app without the bug: a clean pass once jellyfin-web has let it go. With jellyfin-web's html player (mpv turned
  off in the app) jellyfin-web sees it playing and stops it, which tells nothing; browsers aren't checked.
- `subtitle-offset`: a subtitle offset asked of the slider's `updateOffset` beyond 30 s either way (typed into the box, or
  the G and H keys past 30 s), with Jellyfin's `updateOffset` run as it is. The slider keeping it is a clean pass (a
  Jellyfin whose slider reaches further); cutting it back is the bug (and it is set again with the range widened, as the
  fix always does, and that slider repaired from then on). An offset past 30 s by less than the slider rounds (half its
  0.1 s step) tells nothing. Watching, Jellyfin's `updateOffset` runs as it is until it cuts one back.
- `dashboard-pages`: not checked. A plugin page list that isn't a list shows only that the situation came up, not what
  Jellyfin would do with it, and finding out would mean letting the dashboard crash. It stays on through upgrades, and a
  plugin release that knows the Jellyfin version with the fix (`FixedIn`, below) retires it.
- `user-policy`: a policy save from the user page's Access or Parental Control tab (`#/dashboard/users/<id>/access` or
  `/parentalcontrol`) with the user cached. Half a second after the server's answer, Jellyfin having marked
  `['User', id]` stale, fetching it or having changed it since is a clean pass; still the answer from before the save is
  the bug (and it is marked stale, as the fix always does), after a policy save from anywhere. A user Jellyfin was
  already fetching anew or had marked stale when the answer came tells nothing: Profile's own save does that before it
  saves the policy.
- `dashboard-live`: a Sessions message to the dashboard's Devices widget whose list held a card for a session the
  message's sessions (as jellyfin-web's filter keeps them) don't include, or with two of those sharing a device id,
  looked at right after jellyfin-web's own handler has written the list (another Sessions handler that writes none isn't
  looked at). Exactly those sessions is a clean pass; anything else is the bug (and the list is set, as the fix always
  does). A message with nothing to take off tells nothing. And an `ActivityLogEntry` message while the dashboard home
  shows its Activity lists (the fix asks for them when checking and watching too): Jellyfin starting a fetch of a list
  on screen within a second is a clean pass (a handler of its own, run ahead of the fix's for the same message,
  included; the fix's own fetches don't count); none is the bug (and they are fetched, as the fix always does).
- `home-rows`: a watch-status change: a `UserDataChanged` message from the server (heard through jellyfin-web's own
  `apiClient.subscribe`) that changes an item's `Played` or `PlaybackPositionTicks` from what was last heard or cached.
  A favourite isn't one (its button marks `['User', id, 'Items']` stale itself, and its message changes neither), and
  an item known to neither tells nothing. Jellyfin gets 1.5 s from the message: leaving the home rows' cached answers
  valid by then is the bug; marking them stale itself, or fetching them with a `staleTime` of its own (the query's
  options as its fetch begins, unlike the client's defaults), is a clean pass. Only rows Jellyfin would still have
  served as they were just before count: not marked stale already (the image editor and the home screen settings mark
  every query stale, which says nothing about watch-status changes), younger than their `staleTime` until the
  judgement, and still in the cache then (signing out or a language change clears it). While checking, the rows are still marked stale as when the fix is on: after the judgement, or at once for
  any other `['User', id, 'Items']` mark. A row restored with an answer from before the page loaded is a second
  situation (marked stale as it is restored, as when on): if Jellyfin would have shown that answer (younger than the
  row's `staleTime` as its fetch begins) and the fetch shows something else, that is the bug; the same answer, one
  Jellyfin would have fetched anew anyway, or one fetched after a `UserDataChanged` message (which may be what changed
  it) tells nothing. Watching, restored answers are left as Jellyfin has them.
- `shuffle-order`: a random-sorted play of a list of movies, episodes or songs. Without `shuffle: true` it is the bug (and
  shuffled, as the fix always does); with it, a clean pass.
- `stream-position`: a quality, audio or subtitle change while a reload from an earlier one runs (until the last
  change's reload plays, so a third quick change counts too). Jellyfin reading a position more than 10 s off the one
  before the first change is the bug (and the kept one is used, as the fix always does); agreeing with it is a clean
  pass.
- `stream-speed`: a reload of the video for the same item (its `loadstart` within 15 s of a quality, audio or subtitle
  change, a seek, or the player's error) made while it played at the user's speed, other than 1x. Its speed a second
  after the reload plays, once Jellyfin's own handlers have run: still the user's is a clean pass; back at 1x is the
  bug (and the speed is set again, as the fix always does). A speed the user picked while it reloaded, another item,
  and a speed that is neither (SyncPlay's) tell nothing. Watching, the bug brings the fix back on and that reload's
  speed is set again.
- `playing-favorite`: checked by the server itself, for any app: a favourite changed for an item a session of the user
  plays, whose copy of the item has the favourite from before. The next progress or stop report's save through that
  copy keeping the change is a clean pass; undoing it is the bug (and it is put back, as the fix always does), counted
  for the device whose copy it is. A change set back before the next report, or made through the session's own copy
  (a video Jellyfin kept), tells nothing, and so does a report through a copy loaded since. Watching, the bug brings
  the fix back on and that change is put back.
- `server-name`: a query refused with HTTP 401 (`error.response.status`, `.status` or `.statusCode`, as jellyfin-web reads
  it), heard on the query cache's events and looked at once jellyfin-web's own handler has run. Left as an answer counted
  fresh (a success written since the refusal, not marked stale: jellyfin-web 12.4's `null`) is the bug (and it is marked
  stale, as the fix always does); left stale (still failed, marked stale, or fetching again) is a clean pass, and so is
  removed by jellyfin-web's handler (in the cache when refused, gone once the handler has run), the fix its own comment
  intends. Signing out's `clear()` can't be mistaken for that: it cancels queries silently, so no refusal is heard, and a
  query not in the cache when refused tells nothing. Such refusals come mostly while signing out, and when a sign-in is
  ended from another device.
- `ui-language`: a WebSocket opened to the server's `/socket`, or a request from jellyfin-web's API client (its
  `MediaBrowser` Authorization header) to the server's API, while the display language isn't the browser's. Carrying a
  language of jellyfin-web's own (a `culture` or `ui-culture` parameter, an `Accept-Language`) is a clean pass; none is
  the bug (and the display language is added, as the fix always does). Other requests (a plugin page's own `fetch`) are
  given the language but tell nothing, and nothing is looked at while the two languages agree.
- `movie-posters`: Movie cards drawn on a movies library's Movies tab in the modern layout, with an image type Jellyfin
  leaves to its Auto shape (Primary, or none saved), noticed through a style animation of the script's. Square cards are
  the bug (and drawn as posters, as the fix always does). Poster cards are a clean pass where Auto would have made
  squares: the median ratio of the cards' items worked out as `setCardData` works it out, from the library query whose
  answer the cards show (`['User', id, 'Items', <library>, 'ViewByType', 'movies', ...]` in the query cache, matched by
  the cards' ids). Poster cards where Auto makes posters anyway (most libraries, with ordinary 2:3 posters) tell nothing,
  so a check often ends after 30 days with the fix on. Watching, the first square cards are reported, and drawn as
  posters from then on.
- `cast-repair`: picking the Chromecast (`tryPair`) while another player is active and its session from before is still
  set (the cast player still `ACTIVE`). Jellyfin refusing without asking for a Chromecast (`launchApp`) is the bug
  (and answered, as the fix always does); pairing it, or asking for one, is a clean pass. Picking it while it is the
  active player already tells nothing: playbackManager does that at start-up for auto-cast, and the refusal is harmless
  there. Watching, the refusal is reported and that pick answered.
- `parental-refusal`: checked by the server itself, on each refusal by Jellyfin's authorization (any app's). One the
  access schedule caused (as the fix tells them apart) without `X-Application-Error-Code` is the bug (and the code is
  added, as the fix always does); one Jellyfin marked `ParentalControl` itself is a clean pass, counted for the device
  of the session refused. The web client's part reports the bug too, never a clean pass: a refusal carrying the code
  that jellyfin-web leaves unanswered for a second (an SDK request's: no `requestfail`, still off the sign-in pages),
  or its "access restricted" message still set aside after its timer, so a Jellyfin that fixed only the server keeps
  the fix. Watching, the server's bug brings the fix back for that very refusal, and the web client's at once on that
  device.
- `keep-sign-in`: not checked: seeing what Jellyfin does with a failed check of the saved sign-in means letting it forget
  the sign-in, and the situation (the server failing in the second between two requests at start-up) seldom comes up.
  While the server answers, the fix changes nothing, so it stays on through upgrades until it's switched off, or a plugin
  release that knows the Jellyfin version with the fix (`FixedIn`, below) retires it.

Each plugin release also carries the Jellyfin version that fixed each bug, once known (`FixedIn` in `Fixes.cs`): on that
Jellyfin or later the fix is retired at start-up without checks, once: an admin who turns it back on keeps it on through
restarts, and going back below that Jellyfin switches it on again until the next upgrade past it.

*Turn off fixes Jellyfin no longer needs* on the settings page switches all of this off: every fix then simply follows
its switch. The state is kept in `plugins/configurations/WebClientFixes/retirement.json` (device ids only as short
hashes), and every change of mode is a line in the server log, such as
`Web Client Fixes: Stuck now-playing bar (phones) is now Active: Jellyfin 12.5.0 still needs it (on Test Phone: Cannot read properties of undefined (reading 'Type')): stays on until the next upgrade`.

## How it works

While any fix is on, the server adds one script tag to jellyfin-web's `index.html` as it is served, ahead of
jellyfin-web's own scripts: `<script defer src="../WebClientFixes/fixes.js?v=<version>" data-f="<fixes on>"
data-c="<being checked>" data-w="<being watched>">` (`data-c` and `data-w` only when there are any). The URL carries
only the plugin version, so each device keeps one cached copy of the script per version, whatever the switches. The
server reads it once, without its whole-line comments, blank lines and indentation (104 KB of `fixes.js`'s 239; every
other line break stays, so the script runs as written), compresses it once, at start-up, and sends it Brotli-compressed
(about 26 KB) to devices that accept `br`, which every current browser and WebView does, else gzipped (about 30 KB). The edited page goes out as Jellyfin sends it without the plugin: compressed by Jellyfin's own response
compression as the device's `Accept-Encoding` asks (the plugin takes the header off to read the plain page and puts it
back before writing the edited one; about 1.6 KB with Brotli, 2 KB gzipped, instead of 5.8 KB). Like Jellyfin's own
page, it is compressed only over plain HTTP: Jellyfin leaves compression off over HTTPS it serves itself (ASP.NET
Core's default), so there the page goes out plain, as it does without the plugin, and behind a reverse proxy the
proxy's own compression applies. It also goes out with an ETag made from the edited page (a weak one, since its Brotli,
gzip and plain copies share it) and Jellyfin's `Cache-Control: no-cache`, so a device loading it again gets a 304 with
no body until the page changes (a switch, a check starting, an update). DogEar and Home Load Probe add their scripts to
the same page the same way, each wrapping the next, and the outermost (DogEar, then Home Load Probe, in the order Jellyfin loads
them) decides how the page is sent: inside one of them this plugin hands the page on plain and in full. Nothing on disk
changes, so it survives Jellyfin updates. With every fix off or retired, nothing is added. The script installs only the
hooks of the fixes that are on, and only where a fix's bug can happen (the subtitle fix's on desktop Chromium, the
Android app's waits for its `NavigationHelper` and `ExoPlayer` only in the app, the home screen fix's touch listener
while a video is out in the app's player, the media keys fix acting only where the Plasma Browser Integration is on the
page, the episode fix only in Jellyfin Desktop). Nothing in it polls between events: its timers are single looks a moment
after one (the stale player 3 s after playback stops, say). The one exception is the subtitle check: while it is
checking, it looks four times a second for at most 10 s after a video reads the subtitle setting, three times a page at
most.

Each device reports a fix stepping in to `POST /WebClientFixes/Applied`, at most once a minute per fix with how many
times it stepped in since its last report (so *Stepped in* counts every time; the counts are kept in
`plugins/configurations/WebClientFixes/applied.json` across restarts, in all and on the Jellyfin version running), and
what a check saw to `POST /WebClientFixes/Checked` (`clean`, `bug` or `fixed`; `native` and `jellyfin-own`, which the
subtitle check sent up to 0.17.0, still read as `bug` and `fixed`, since a device runs the script it loaded until its
page reloads); the device and app names come from its sign-in. The settings page reads `GET /WebClientFixes/Status`
(each fix's state, with what a check needs to turn a fix off and, for a fix one look settles, what it waits for) into
the row whose `data-fix` is the fix's id, and turns a fix back on with `POST /WebClientFixes/Restore?fix=<id>` (admins
only).

The code: `Fixes.cs` lists every fix once (id, name, log wording, switch, how it's checked, what a check one look
settles waits for, the Jellyfin release that fixed it), in the settings page's order (Android, phones, TVs, computers,
every device); the switches, the server log, the settings page and retirement all read it. `Web/fixes.js` has shared
helpers (modes and the console, telling the server, the page, jellyfin-web's objects), then one section per fix in the
same order, each ending with `FIXES['<id>']`, the function that installs its hooks. `evidence` sends what a check saw:
a clean pass at most once an hour per fix (the server counts no more), anything else once a page; the bug also brings a
watched fix back on this device (`comeBack`), so its hooks repair from then on, and `fixed` (one look settled that
Jellyfin handles the bug) has the fix stand down on this page as the server retires it. Comments are for people: the
server drops whole-line ones before sending the script, so they cost devices nothing. `Retirement/` holds the checks
after upgrades, `Api/` the endpoints and the counts, `Web/` the page injection and the fixes' parts on the server.

Three shared helpers reach jellyfin-web's insides without polling. `withPlaybackManager` takes `playbackManager` from the
Android app's `NavigationHelper` (waited for only in the app), or in browsers from the first
`Events.on(playbackManager, ...)` jellyfin-web makes once the page shows (`Events.on` is wrapped only until then);
`onPlaybackEvent` subscribes to its events. `withQueryClient` finds jellyfin-web's query cache in React's tree:
`#reactRoot` keeps the root fiber React made it with, and the tree on screen hangs off that fiber's `stateNode.current`,
where the provider is the second fiber, so it is found as React's first render fills `#reactRoot` (an observer on
`#reactRoot` until then, giving up after a while). `withCastPlayer` takes jellyfin-web's Chromecast player, which isn't
a global, from the `chromecastloaded` event it sends on `document` as it makes each one (once a sign-in, only where
Jellyfin loads it: Chromium browsers and the Android app), before adding its own handlers. The Android app's fixes install only where its `NativeInterface`
bridge is, which the app puts in place before the page loads; so do the other fixes' waits for the app's own globals
(`NavigationHelper`, `ExoPlayer`). The fixes that step into one event type's dispatch (`nowplaying-stop` for
`playbackstop`, `tv-header` for `modechange`, `cast-rejoin` for the cast player's `connect`; `movie-posters` only
looks at the router's `HISTORY_UPDATE` as it passes) share one wrapper of
`Events.trigger` (`onTrigger`), whichever is on; every other event goes to Jellyfin's own trigger unchanged. A fix
failing there before it passed the event on hands it to Jellyfin's own trigger: Jellyfin fires some of these events
inside its own promise chains, where a throw would stop playback. The fixes that watch the server's answers share one
wrapper of `fetch` and one listener on `XMLHttpRequest`'s `open` (`onResponse`): each request is shown to the fixes
listening as it goes (its method and URL read once), and only one that some fix wants is followed to its answer. `user-policy`
hears the requests the server accepted (`onRequestDone`; a GET isn't looked at), `parental-refusal` those it refused
with 403, of any method (`onRequestRefused`). `ui-language` adds its header in that same `fetch` wrapper
(`onFetchSend`), before the request goes. `keep-sign-in` hands jellyfin-web another promise for one request (`onFetchResult`), asking
again meanwhile through the same wrapper. On a browser without `fetch` (old TVs' Chrome), jellyfin-web's polyfill is
wrapped once it is set, and the `XMLHttpRequest` it sends through isn't heard a second time. `app-fullscreen` and
`episode-end` hear the video page start to close through one `viewbeforehide` listener captured on `document`
(`onVideoPageClosing`), which jellyfin-web's view manager fires on `#videoOsdPage` however the page is left; captured,
it is heard ahead of the page's own handlers. A page in a layout of its own (the dashboard's) takes the video page out of
the document before it closes, so the same helper also listens on the page itself, captured, from when it is shown
(`viewbeforeshow`; `app-fullscreen` adds it already as the page asks for fullscreen), still ahead of the page's own
handlers. `wake-audio` and `audio-route` share one wrapper of
`AudioContext.prototype.createMediaElementSource`, put in place before jellyfin-web starts, which keeps the contexts that
route each element and tells the fixes of each element routed (`onAudioRoute`); another plugin's wrapper of it
(DogEar's) works around it, either way round.

Three fixes work on the server. `parental-refusal`'s `Web/ParentalRefusal.cs`, a second startup filter, looks at
each response as it starts while the fix's switch is on (read on every request, so no restart), and at a 403 only:
a refusal of an endpoint whose authorization looks at the access schedule (its policy, as ASP.NET Core combines it,
has a requirement with `ValidateParentalSchedule` on: Jellyfin's default and permission policies, not its
administrator-only ones or `IgnoreParentalControl`; worked out once an endpoint), to a user who isn't an administrator,
whose schedule rules now out and who isn't refused for being remote, gets `X-Application-Error-Code: ParentalControl`, exposed to a request from another origin (`Access-Control-Expose-Headers`: Jellyfin's CORS lets any origin in and exposes no header, so a jellyfin-web hosted elsewhere couldn't read the code). The user is looked up only for
such a 403. It counts in *Stepped in* (a device's refusals once a minute: one refused page sends a dozen requests) and
records its checks itself, with the device from the session's sign-in. The report endpoints (`Applied`, `Checked`) take
reports from users outside their access schedule, so a refused device can still report.

`playing-favorite` works there alone (`Web/PlayingFavorite.cs`, a hosted service; no section in `fixes.js`). It hears
every user data save (`IUserDataManager.UserDataSaved`, raised on the saving thread once the save is committed; the
switch read on each). A save that may set the favourite (`UpdateUserRating`: the favourite button or a like;
`UpdateUserData`; `Import`) is remembered per user and item while sessions of the user play the item, with each one's
copy of it (`FullNowPlayingItem`) and device; a playback save (`PlaybackStart`, `PlaybackProgress`,
`PlaybackFinished`) of a remembered item that writes another favourite is followed at once, inside the event, by a save
of the choice through the same copy of the item (`UpdateUserRating`; that save isn't looked at, and wouldn't start
another, but a save another plugin makes from inside it, for another item, is). The first save's transaction is
committed by then, so the second takes the database as any save does. A choice is dropped once the item has stopped on
every session that played it as the choice was made, or a day after its last report (a stop that never came); a
restart forgets them all, and then nothing is put back: a guess could undo a newer choice. Each choice put back counts
in *Stepped in*, for the device whose copy undid it, and it records its checks itself.

`app-script-cache` works there alone too (`Web/AppScriptCache.cs`, a third startup filter, ahead of Jellyfin's own
handling; no section in `fixes.js`). While its switch is on (read on every request), a GET of a `.bundle.js` with a query is looked at:
a path ending in `/web/main.<name>.bundle.js` (any base URL) with exactly `?<build hash>?deferred=true&ts=<digits>` is
answered there with a 302 to `main.<name>.bundle.js?<build hash>?deferred=true` (relative, so the same folder behind
any base URL or reverse proxy path) and `Cache-Control: no-store` on the redirect alone; nothing reaches Jellyfin for
it. The target goes through Jellyfin untouched, so the script is served to the app exactly as to browsers. No cache
header is added to it: it carries the build hash, but a plugin that rewrites jellyfin-web's files as they are served
can change it under the same hash, and the web view keeps it anyway on Jellyfin's ETag and Last-Modified (fresh by
their age, then a 304). Each redirect counts in *Stepped in* once an hour per device (every start of the app steps
in), and it records its checks itself. *Stepped in* and clean passes count only from an address the Android app was
signed in from lately, for that sign-in's device and app (`Web/AndroidSignIns.cs`: Jellyfin's session events, a
session starting and its activity, with the address Jellyfin gave it; kept in memory, 7 days, 500 address and device
pairs at most); of several devices signed in there, the one the user agent's model names, else the address as one
"Android device" (an app signs in with the phone's name, often not its model). A bug counts from anywhere, for no
device. The request's own address is worked out as Jellyfin's forwarded headers will give it further on (its options,
on a copy of the request), so behind a reverse proxy Jellyfin knows it is the client's; with an `X-Forwarded-For`
left over (a proxy Jellyfin doesn't know, whose address every request through it would share) there is none. After a
server restart, an app's start counts from its next start (the app signs in just after the script request).

## Adding a fix for a new Jellyfin bug

1. **Confirm it in Jellyfin's source.** Check the release being built against (`release-12.z` today) and `master`,
   and note the file, function and line. Search jellyfin-web's issues for an existing report.
2. **Write the fix in `Web/fixes.js`** as its own section, in its group (the settings page's order, as in `Fixes.cs`).
   A fix only the server can make goes in `Web/` instead, as a class of its own registered in `PluginServiceRegistrator`
   that counts its steps and records its checks itself (`playing-favorite`'s `PlayingFavorite.cs`). In a section:
   - a comment with the symptom, the cause (file and function), and the issue link if one exists
   - a short id such as `queue-shuffle`, and at the end of the section `FIXES['<id>'] = function () { ... }`, which
     installs the fix's hooks (it runs once at start-up when the fix is on: switched on, checked or watched); install
     only what the fix needs, only where its bug can happen, and nothing on a timer
   - a call to `applied('<id>', detail)` each time it steps in
   - checks for after an upgrade: `evidence('<id>', 'clean', detail)` when the situation behind the bug came up and
     Jellyfin handled it by itself (only where the bug can happen: the right platform, layout or page), and
     `bug('<id>', detail)` when it happened, which tells it and returns whether to repair it; in watch mode
     (`watching('<id>')`) let Jellyfin's own code run until then (the bug brings the fix back on, so `repairing('<id>')`
     is true from then on); where one look leaves no doubt (as `native-subtitles`' does), `fixed('<id>', detail)` when
     Jellyfin handled it by itself, which retires the fix at once on one device's word: such a fix has a `Waiting` in
     `Fixes.cs` (what the look waits for, shown in its *State*), and the server takes `fixed` only from a fix with one,
     and counts no clean passes for it; a fix that can't be checked without letting the bug happen isn't checked
     (`FixCatalog.None`)
   - patch the narrowest thing possible: wrap one method, guard one event type, and check the bug's condition before
     acting, so the fix does nothing once Jellyfin has fixed the bug; wait for globals with `whenSet`, not polling
   - never patch jellyfin-web's files themselves
   - keep the section removable whole (step 6): a helper another fix uses goes in a shared section, and anything the
     section does even with its fix off is pushed to `AFTER_START`
3. **Add a switch:**
   - `PluginConfiguration`: a `bool` property, default `true`
   - `FixCatalog.All` in `Fixes.cs`: the id, its name, the server log's wording, its switch, and how it is checked
     (and `Waiting` for a check one look settles)
   - `configPage.html`: a row in its device's group of the fixes table, `<tr class="wcfFix" data-fix="<id>">`, with the
     checkbox in its first cell, its id the setting's name (every checkbox on the form is loaded and saved as its
     setting), then the empty `wcfState`, `wcfCount` and `wcfLast` cells the status fills (copy a row next to it). The
     label is the symptom, then the scope in parentheses; below it one or two
     sentences on what the user sees, and under *Details* the cause, what the fix does, who it affects and the
     Jellyfin issue. Colours come only from Jellyfin's classes and theme variables, so every Jellyfin theme applies
4. **Test it:**
   - in `tests/js/fixes.test.js`, a fake reproducing the bug: the fix repairs it, does nothing when the bug isn't
     there, and does nothing when switched off; checking (`c=`) reports `clean` and `bug` only in the right situation,
     and watching (`w=`) leaves Jellyfin's code alone until the bug shows
   - in `tests/Tests/Program.cs`, the new id in `AllIds`, in catalogue order; its tests then check that the switch,
     `fixes.js` and the settings page each have it, in the same order, and that its row's `data-fix` sits beside its own
     switch (a fix that works on the server alone goes in
     `serverOnly` instead of `fixes.js`)
5. **Bump the version** in the csproj and `build.yaml`, with a changelog line. Then run `./build.sh` at the repository
   root: it builds every plugin, runs every test suite and writes the release zips to `artifacts/`; `./build.sh --manifest`
   then lists the new version for release (top README, "Releasing").
6. **When Jellyfin's fix ships**, set the fix's `FixedIn` to that Jellyfin version in `FixCatalog.All`, so servers
   on it retire the fix without checks. Once no supported Jellyfin needs it, remove its section and switch, and say so
   in the changelog.

## Build and test

    dotnet build Jellyfin.Plugin.WebClientFixes -c Release                       # NuGet Jellyfin.Controller 12.*
    dotnet build Jellyfin.Plugin.WebClientFixes -c Release -p:JellyfinRefDir=/path/to/jellyfin/dlls   # offline
    cd tests/Tests && dotnet run -c Release [-p:JellyfinRefDir=/path/to/jellyfin/dlls] [-p:DogEarDll=… -p:ProbeDll=…]
    npm ci                                      # once, at the repository root (jsdom for the browser tests)
    node tests/js/fixes.test.js
