using System;
using System.Collections.Generic;
using System.Linq;
using Jellyfin.Plugin.WebClientFixes.Configuration;

namespace Jellyfin.Plugin.WebClientFixes;

/// <summary>
/// A fix, everywhere the server needs it: its id (as the device script and its settings know it), what the server log calls
/// it, its switch, how devices check it after a Jellyfin upgrade, and the Jellyfin release known to fix its bug.
/// </summary>
/// <param name="Id">The fix id.</param>
/// <param name="Name">What the retirement log and the Status API call it (the settings page shows its switch's label).</param>
/// <param name="Logged">What the server log says it did when a device reports it stepped in.</param>
/// <param name="IsOn">Its switch in the settings.</param>
/// <param name="Checks">How devices check it: <see cref="FixCatalog.Evidence"/> or <see cref="FixCatalog.None"/>.</param>
/// <param name="FixedIn">The Jellyfin release that fixed the bug, filled in by a plugin update once known; null while unknown.</param>
/// <param name="Waiting">
/// For a fix one look settles (the device reports fixed or the bug; its clean passes don't count, and only such a fix's
/// fixed does): what the look waits for, shown after "Waiting for" on the settings page while checking, and in the
/// reason when a check runs out without it. Null for a fix checked by clean passes.
/// </param>
/// <param name="OnServer">
/// Made on the server alone (no file in Web/fixes/): the server counts it and checks it itself, so no device's
/// report of it is taken (any signed-in user can post one). playing-favorite had a web client part up to 0.17.0: a page
/// still running that script has its reports of it refused too, on purpose.
/// </param>
/// <param name="CleanOnServer">
/// Its clean passes are the server's to record (its file in Web/fixes/ sends the bug alone, as parental-refusal's):
/// a device's clean of it is refused, since any signed-in user can post one and enough of them switch the fix off.
/// </param>
/// <param name="ProtectsFiles">
/// Keeps Jellyfin from deleting the user's files: it stays on while all fixes are off
/// (<see cref="PluginConfiguration.UseFixes"/>), and only its own switch turns it off. On the server alone, so OnServer too.
/// </param>
public sealed record FixInfo(string Id, string Name, string Logged, Func<PluginConfiguration, bool> IsOn, string Checks, Version? FixedIn = null, string? Waiting = null, bool OnServer = false, bool CleanOnServer = false, bool ProtectsFiles = false);

/// <summary>
/// Every fix, in the order the device script and the settings page list them (Android, phones, TVs, computers, every
/// device). Adding one: a switch in
/// <see cref="PluginConfiguration"/>, an entry here, its code in Web/fixes/ (or, made on the server alone, OnServer and a class in
/// Web/, as playing-favorite's, late-stop's and app-script-cache's) and a checkbox in configPage.html.
/// </summary>
public static class FixCatalog
{
    /// <summary>Devices report clean passes (Jellyfin handled the situation by itself) and the bug, or that one look settled it (fixed).</summary>
    public const string Evidence = "evidence";

    /// <summary>Devices can't tell whether Jellyfin still needs it without letting the bug happen: never checked after an upgrade.</summary>
    public const string None = "none";

    public static readonly IReadOnlyList<FixInfo> All = new[]
    {
        new FixInfo("stale-player", "No audio after a video (Android)", "cleared the audio player Jellyfin left behind after a video (jellyfin-web #8900)", c => c.FixStalePlayer, Evidence),
        new FixInfo("wake-audio", "Sleeping audio output (Android)", "woke a suspended audio output", c => c.WakeAudio, Evidence),
        new FixInfo("audio-route", "Audio answering pause and seek late (Android app)", "played the Android app's audio through Web Audio, which answers pause, seek and stop at once", c => c.FixAudioRoute, Evidence),
        new FixInfo("bitrate-cap", "Auto quality capped far too low (Android, away from home)", "raised the Auto quality cap jellyfin-web sets 8 times too low away from home (jellyfin-web #8554)", c => c.FixBitrateCap, Evidence),
        new FixInfo("home-refresh", "Home screen not updated after watching (Android app)", "announced the end of a video in the Android app's player, so the home screen refreshes (jellyfin-android #822)", c => c.FixHomeRefresh, Evidence),
        new FixInfo("app-fullscreen", "Stuck fullscreen and landscape after a video or casting (Android app)", "took the Android app out of fullscreen and landscape after a video ended or moved to another device (jellyfin-android #1133)", c => c.FixAppFullscreen, Evidence),
        new FixInfo("app-links", "Links stuck inside the Android app", "opened a link in the phone's browser instead of inside the Android app (jellyfin-web #8394)", c => c.FixAppLinks, None),
        new FixInfo("app-back", "Back leaving the page with a menu open (Android app)", "closed the menu that was open at Back, where the Android app would have left the page, or closed", c => c.FixAppBack, None),
        new FixInfo("app-autoplay", "Video frozen at 0:00 when started without a tap (Android app)", "started a video the Android app held back until a tap (jellyfin-android #2259)", c => c.FixAppAutoplay, Evidence),
        new FixInfo("app-bitrate", "Auto quality held to 1.5 Mbps in the app's player (Android app)", "gave the Android app's player its own Auto instead of 1.5 Mbps (jellyfin-android #2227)", c => c.FixAppBitrate, Evidence),
        new FixInfo("cast-rejoin", "Casting controls gone soon after casting starts (Android app)", "kept the casting controls when the Android app reconnected to the Chromecast it was casting to (jellyfin-android #459)", c => c.FixCastRejoin, Evidence),
        new FixInfo("app-script-cache", "Web client downloaded again at every start (Android app)", "let the Android app keep jellyfin-web's main script cached across starts, instead of downloading and compiling it again at each one", c => c.FixAppScriptCache, None, OnServer: true),
        new FixInfo("app-notification", "Notification's progress off at other speeds (Android app)", "sent the Android app's notification its position and length at the playback speed, and again after a seek in the page", c => c.FixAppNotification, None),
        new FixInfo("nowplaying-stop", "Stuck now-playing bar (phones)", "kept Now Playing's failing stop handler from blocking Jellyfin's stop cleanup", c => c.FixNowPlayingStop, Evidence),
        new FixInfo("mouse-cursor", "Mouse pointer gone in the video player (phone layout)", "showed the mouse pointer again over the video player in the phone layout (jellyfin-web #8716)", c => c.FixMouseCursor, Evidence),
        new FixInfo("video-landscape", "Videos not turning to landscape (phone browsers)", "turned a phone's screen to landscape for a video in fullscreen, where jellyfin-web's own try fails (jellyfin-web #8974)", c => c.FixVideoLandscape, None),
        new FixInfo("description-select", "Descriptions that can't be selected (phones)", "let an item's description be selected in the phone layout, where jellyfin-web keeps all text from it (jellyfin-web #8285)", c => c.FixDescriptionSelect, Evidence),
        new FixInfo("edge-swipe", "Side menu opening at the first tap after a Back swipe (phones)", "let go of the side menu, which jellyfin-web held over the page after a swipe from its edge that the phone took over", c => c.FixEdgeSwipe, None),
        new FixInfo("home-empty", "Empty home screen after a landscape video (phones)", "fetched again the library list the home screen waited on, which the side menu changing at a rotation had cancelled", c => c.FixHomeEmpty, Evidence),
        new FixInfo("pause-key", "Remote's Pause key ignored (LG TVs)", "passed the remote's Pause key on to Jellyfin, which has ignored it on LG TVs since 12.0 (jellyfin-web #8484)", c => c.FixPauseKey, Evidence),
        new FixInfo("tv-header", "Header gone after saving Display settings (TVs)", "kept the TV layout's header, which jellyfin-web hides after Display settings are saved on Auto (jellyfin-web #8868)", c => c.FixTvHeader, Evidence),
        new FixInfo("tv-guide-scroll", "Live TV guide not following the focus (TVs)", "kept the focused channel in view in the Live TV guide, which jellyfin-web scrolls too little in the TV layout (jellyfin-web #5705)", c => c.FixTvGuideScroll, Evidence),
        new FixInfo("native-subtitles", "Subtitles vanishing in fullscreen (Chromium)", "used Jellyfin's subtitle element instead of the browser's, whose subtitles vanish in fullscreen (jellyfin-web #6728)", c => c.FixNativeSubtitles, Evidence, Waiting: "a video with subtitles in a Chromium browser on a computer"),
        new FixInfo("mkv-sound", "No sound in MKV videos with MP2 sound (Chromium)", "had the server convert the MP2 sound of an MKV video, which Chromium browsers play without any sound (jellyfin-web #8823)", c => c.FixMkvSound, Evidence, Waiting: "a video played in a Chromium browser on a computer"),
        new FixInfo("letter-bar", "Letter bar running off short windows", "kept the library's letter bar on screen (jellyfin-web #8562)", c => c.FixLetterBar, Evidence),
        new FixInfo("card-overlay", "Card stays dark after a click (computers)", "hid the overlay a mouse click left on a card (jellyfin-web #8542)", c => c.FixCardOverlay, Evidence),
        new FixInfo("narrow-bar", "No play/pause in the playing bar of a narrow window (computers)", "showed Previous, play/pause and Next in the playing bar of a narrow window, where jellyfin-web hides them (jellyfin-web #8685)", c => c.FixNarrowBar, Evidence),
        new FixInfo("kde-media-keys", "Next and Previous greyed out in media controls (KDE Plasma)", "kept a page change from greying out Next and Previous in KDE Plasma's media controls (jellyfin-web #5208)", c => c.FixKdeMediaKeys, Evidence),
        new FixInfo("episode-end", "Black screen left after an episode ends (Jellyfin Desktop)", "stopped the player an episode left behind when it ended with autoplay off, which kept the window black (jellyfin-desktop #634)", c => c.FixEpisodeEnd, Evidence),
        new FixInfo("queue-space", "Space can't be typed in a field on Now Playing", "let a space typed in a field over Now Playing be typed, which jellyfin-web took for play/pause", c => c.FixQueueSpace, Evidence),
        new FixInfo("subtitle-offset", "Subtitle offset stuck at 30 s", "kept a subtitle offset beyond the slider's 30 s (jellyfin-web #3783)", c => c.FixSubtitleOffset, Evidence),
        new FixInfo("dashboard-pages", "Dashboard crash: r.map is not a function", "kept a plugin page list that wasn't a list from crashing the dashboard (jellyfin-web #8190)", c => c.FixDashboardPages, None),
        new FixInfo("sidebar-links", "Plugin links repeated or left in the dashboard's menu", "kept the dashboard's menu from repeating or leaving plugin links as its list of plugin pages changed", c => c.FixSidebarLinks, None),
        new FixInfo("user-policy", "Access and parental settings undone by Profile (dashboard)", "reloaded a user the dashboard kept from before an Access or Parental Control save (which saving Profile would have undone)", c => c.FixUserPolicy, Evidence),
        new FixInfo("dashboard-live", "Dashboard's Activity and Devices not updating", "took ended sessions off the dashboard's Devices, or fetched its Activity again after a new entry, which jellyfin-web leaves as they were (jellyfin-web #7561)", c => c.FixDashboardLive, Evidence),
        new FixInfo("sessions-hardware", "Hardware acceleration gone from Sessions (dashboard)", "put back the hardware acceleration of a transcode, which a user who isn't an administrator had set to none for everyone by listing sessions", c => c.FixSessionsHardware, Evidence, OnServer: true),
        new FixInfo("library-add-scan", "New library left empty when added during a scan (dashboard)", "asked again for the scan of a library added during a library scan, which Jellyfin had dropped", c => c.FixLibraryAddScan, Evidence, OnServer: true),
        new FixInfo("library-options", "Library settings wiped by an early OK (dashboard)", "dropped an OK in Manage library pressed before the library's saved settings were in the form, which jellyfin-web would have wiped (jellyfin-web #8955)", c => c.FixLibraryOptions, None),
        new FixInfo("home-rows", "Home rows not updated after watching", "fetched the home screen's rows fresh, which jellyfin-web 12.x kept cached after a watch-status change (jellyfin-web #8498)", c => c.FixHomeRows, Evidence),
        new FixInfo("next-up-list", "Full Next Up list stopping after its first page", "asked for the page and the total of the full Next Up list, which jellyfin-web leaves out (jellyfin-web #8844)", c => c.FixNextUpList, Evidence, Waiting: "someone opening the full Next Up list, from its heading on the home screen"),
        new FixInfo("landing-tab", "A library's default screen kept to one device", "took the default screens chosen for the libraries from the server, where jellyfin-web follows only the ones chosen on this device (jellyfin-web #8814)", c => c.FixLandingTab, None),
        new FixInfo("book-reader", "Books not opening without the download permission", "had a book opened from the address for reading, where jellyfin-web asks for the one for downloads, refused to users who may not download (jellyfin #8187)", c => c.FixBookReader, None),
        new FixInfo("list-pick", "Another song playing than the one picked in a list", "started the item picked in a list, where jellyfin-web would have started another one or none (jellyfin-web #8419, #5374)", c => c.FixListPick, None),
        new FixInfo("deleted-rows", "Deleted episodes and songs staying in the list", "took a deleted item out of the list on the page, where jellyfin-web leaves it until the page is opened again (jellyfin #10700)", c => c.FixDeletedRows, None),
        new FixInfo("delete-folder", "A deleted video taking its folder or similarly named files with it", "deleted an item with its own files alone, where Jellyfin would have deleted others too: its whole folder (jellyfin #18919), or files whose names only begin with the item's", c => c.FixDeleteFolder, None, OnServer: true, ProtectsFiles: true),
        new FixInfo("transcode-folder", "Media deleted from a folder picked for transcodes", "gave Jellyfin a folder of its own for transcodes, where it would have deleted all else in the one picked (jellyfin #19012)", c => c.FixTranscodeFolder, None, OnServer: true, ProtectsFiles: true),
        new FixInfo("cache-folder", "Media deleted from a folder picked for the cache", "gave Jellyfin a folder of its own for its cache, where it would have deleted the other old files in the one picked (jellyfin #9785)", c => c.FixCacheFolder, None, OnServer: true, ProtectsFiles: true),
        new FixInfo("shuffle-order", "Shuffle playing in order in filtered views", "shuffled a filtered view's queue, which jellyfin-web played in order (jellyfin-web #8617)", c => c.FixShuffleOrder, Evidence),
        new FixInfo("filtered-play", "Shuffle and Play All playing one show, no album, or one page, in filtered views", "played from all the filters leave, where jellyfin-web would have played the page shown, or of shows and albums the first one alone or nothing (jellyfin-web #8505, #8834, #6955)", c => c.FixFilteredPlay, None),
        new FixInfo("repeat-mode", "Repeat turned off by playing the queued album again", "put back the repeat mode that jellyfin-web turned off when the items already queued were played again (jellyfin-web #6908, #8595)", c => c.FixRepeatMode, Evidence),
        new FixInfo("library-flash", "Library showing in Name order for a moment", "kept a library from showing its items in Name order before its saved sort and filters (jellyfin-web #8489)", c => c.FixLibraryFlash, Evidence),
        new FixInfo("back-place", "Back returning to the top of the page", "went back to where a page was left (how far down, its tab, or a list's page of results and letter), where jellyfin-web had gone back to its start (jellyfin-android #2157)", c => c.FixBackPlace, Evidence),
        new FixInfo("random-sort", "Library sorted by Random reshuffling", "kept a library sorted by Random in its order instead of fetching a new shuffle (jellyfin-web #8892)", c => c.FixRandomSort, Evidence),
        new FixInfo("genres-refresh", "Genres tab freezing when something plays or is marked", "fetched a library's Genres tab once after a change, not once more for each of its rows (jellyfin-web #8993)", c => c.FixGenresRefresh, Evidence),
        new FixInfo("stream-position", "Video restarting at 0:00 after a quick quality, audio or subtitle change", "kept the position when quality, audio or subtitles changed while the video was loading (jellyfin-web #8725)", c => c.FixStreamPosition, Evidence),
        new FixInfo("stream-speed", "Playback speed back at 1x after a quality, audio or subtitle change", "set the playback speed again after a quality, audio or subtitle change reloaded the video at 1x", c => c.FixStreamSpeed, Evidence),
        new FixInfo("stream-stop", "Stop ignored during a quality, audio or subtitle change", "carried out a Stop that jellyfin-web set aside while a quality, audio or subtitle change (or a seek) reloaded the stream, instead of playing the new stream", c => c.FixStreamStop, Evidence),
        new FixInfo("stream-early", "A change made as playback starts forgotten", "kept the stream of a quality, audio or subtitle change (or a seek, or a retry) made before the first stream played, instead of going back to the first stream", c => c.FixStreamEarly, Evidence),
        new FixInfo("server-wait", "Playback lost when Jellyfin restarts or the signal drops", "waited for the server during a restart or an outage and went on playing, instead of freezing or stopping", c => c.FixServerWait, None),
        new FixInfo("next-twice", "Next or Previous pressed twice quickly skipping only one song", "carried out a Next or Previous pressed while a song was still loading, where jellyfin-web would have loaded that song a second time", c => c.FixNextTwice, Evidence),
        new FixInfo("next-repeat", "Next starting the same song again with Repeat one on", "went on to the next item at a Next pressed with Repeat one on, where jellyfin-web would have started the same one again (jellyfin-web #7246)", c => c.FixNextRepeat, None),
        new FixInfo("playlist-twice", "Playlist stuck on an item it holds twice, or playing it once", "played each copy of an item a playlist holds twice, where jellyfin-web would have played the second copy over and over, or only one (jellyfin-web #8957)", c => c.FixPlaylistTwice, Evidence),
        new FixInfo("old-segments", "Skip Intro acting on the next episode", "forgot an episode's intro and other segments as it stopped, where jellyfin-web would have gone by them in the next one (jellyfin-web #8588)", c => c.FixOldSegments, None),
        new FixInfo("next-episode-box", "Next-episode box showing before the credits", "kept the next-episode box back until an episode's outro began, where jellyfin-web would have shown it before (jellyfin-web #8977)", c => c.FixNextEpisodeBox, None),
        new FixInfo("skipped-load", "Skipped song or video playing anyway", "kept a song or video from playing once it had loaded, when another had been picked meanwhile", c => c.FixSkippedLoad, None),
        new FixInfo("next-stop", "Stop ignored as the next song or episode starts", "carried out a Stop pressed while jellyfin-web moved on to the next item in the queue, instead of playing that item", c => c.FixNextStop, Evidence),
        new FixInfo("loading-place", "Place lost when stopped while loading", "kept the place of a film or audiobook stopped or left while it was still loading, instead of letting it go back to the beginning", c => c.FixLoadingPlace, Evidence),
        new FixInfo("early-tracks", "Wrong audio or subtitles after a change as an item opens", "kept a change made as an item opened from asking for the previous item's audio and subtitle tracks", c => c.FixEarlyTracks, Evidence),
        new FixInfo("unflagged-sound", "Videos silent when no audio track is flagged as the default", "had the sound of a video with no default audio track checked, which Jellyfin sends as it is even where the player can't play it", c => c.FixUnflaggedSound, None, OnServer: true),
        new FixInfo("early-pause", "Pause ignored as a song or video starts", "kept a song or video paused whose Pause came while it was still loading, or before its quality, sound or subtitles were changed, instead of letting it play", c => c.FixEarlyPause, None),
        new FixInfo("playing-favorite", "Favourite undone while playing", "put back a favourite that the server's playback report undid (jellyfin #14981)", c => c.FixPlayingFavorite, Evidence, OnServer: true),
        new FixInfo("late-stop", "Next item shown as not playing after a transcode", "put back the item that a transcoded item's late Stop had cleared from the session, so it keeps showing as playing", c => c.FixLateStop, Evidence, OnServer: true),
        new FixInfo("stop-answered", "Song played again shown as not playing", "reported what plays once the server had handled an earlier item's late Stop, which clears it from the session", c => c.FixStopAnswered, None),
        new FixInfo("remote-sessions", "Remote control lost for users who aren't administrators", "sent a user who isn't an administrator the sessions of others they may control, which Jellyfin leaves out, so that their remote control stays connected (jellyfin #18286)", c => c.FixRemoteSessions, Evidence, OnServer: true),
        new FixInfo("audio-fade", "Music or book time stuck after picking another track quickly", "let Jellyfin's audio player report its time again (and put its volume back) after a stop cut its fade-out short", c => c.FixAudioFade, Evidence),
        new FixInfo("still-watching", "\"Are you still watching?\" after choosing the next episode", "started Still Watching's count over at an episode the user chose, instead of asking \"Are you still watching?\" (jellyfin-web #8492)", c => c.FixStillWatching, None),
        new FixInfo("server-name", "Server name gone after signing in again", "marked stale the empty answer jellyfin-web keeps for a request refused while signing out, so the server name is fetched again (jellyfin-web #8753)", c => c.FixServerName, Evidence),
        new FixInfo("ui-language", "Server text in the browser's language, not the display language", "asked the server for the display language on the socket and requests jellyfin-web left in the browser's language (jellyfin #18516)", c => c.FixUiLanguage, Evidence),
        new FixInfo("movie-posters", "Movies shown as squares instead of posters (Movies tab)", "drew the Movies tab's movies as posters, which jellyfin-web drew as squares from the shape of their pictures (jellyfin-web #8485)", c => c.FixMoviePosters, Evidence),
        new FixInfo("episode-poster", "Next Up and Continue Watching: an icon instead of the show's picture", "showed the show's picture on wide cards of episodes without one of their own, which jellyfin-web drew as an icon (jellyfin-web #8784)", c => c.FixEpisodePoster, Evidence),
        new FixInfo("empty-images", "Posters staying blank", "had a resized picture sent whole, where Jellyfin would have sent an empty or half-written file (jellyfin #17135)", c => c.FixEmptyImages, None, OnServer: true),
        new FixInfo("plugin-scripts", "Other plugins missing from a page opened as Jellyfin starts", "had other plugins' scripts and styles, asked for while Jellyfin started, sent once it was ready, where Jellyfin would have refused them", c => c.FixPluginScripts, None, OnServer: true),
        new FixInfo("cast-repair", "Chromecast can't be picked again after Disconnect", "let the Chromecast be picked again after Disconnect, which leaves its session connected (jellyfin-android #1842)", c => c.FixCastRepair, Evidence),
        new FixInfo("parental-refusal", "Empty pages when an access schedule ends", "said why the server refused a user whose access schedule had ended, so the web client signs them out (jellyfin #17740)", c => c.FixParentalRefusal, Evidence, CleanOnServer: true),
        new FixInfo("keep-sign-in", "Signed out when the server can't answer for a moment", "kept the saved sign-in, which jellyfin-web forgets when the server can't answer its check at start-up for a moment (jellyfin-web #8905)", c => c.FixKeepSignIn, None)
    };

    private static readonly Dictionary<string, FixInfo> ById = All.ToDictionary(f => f.Id);

    public static FixInfo? Find(string id) => ById.GetValueOrDefault(id);
}
