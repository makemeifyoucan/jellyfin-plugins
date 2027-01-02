using System;
using System.Collections.Generic;
using System.Linq;
using System.Xml.Serialization;
using MediaBrowser.Model.Plugins;

namespace Jellyfin.Plugin.WebClientFixes.Configuration;

public class PluginConfiguration : BasePluginConfiguration
{
    /// <summary>Gets or sets since when the settings file can't be read, for the settings page: these are the defaults then, not the user's. Null otherwise, and never in the file.</summary>
    [XmlIgnore]
    public DateTime? UnreadSince { get; set; }

    /// <summary>
    /// Gets or sets a value indicating whether the fixes run at all. Off, none does, whatever its own switch says, except
    /// those that keep Jellyfin from deleting files (<see cref="FixInfo.ProtectsFiles"/>). The switches stay as they are.
    /// </summary>
    public bool UseFixes { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether to clear the audio player that playbackManager leaves current after a video (jellyfin-web #8900).</summary>
    public bool FixStalePlayer { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether to stop Now Playing's failing stop handler (phone layout) from cutting short Jellyfin's stop cleanup, and close Now Playing as it meant to.</summary>
    public bool FixNowPlayingStop { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether to wake Web Audio contexts that Android suspended while media plays.</summary>
    public bool WakeAudio { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether, in the Android app with audio normalization off, Jellyfin's audio player plays through Web Audio as it does with normalization on, so it answers pause, seek and stop at once instead of about half a second late.</summary>
    public bool FixAudioRoute { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether subtitle styling "Auto" uses Jellyfin's subtitle element in desktop Chromium browsers, whose own subtitles vanish in fullscreen (jellyfin-web #6728, #8621).</summary>
    public bool FixNativeSubtitles { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether the server converts the MP2 sound of an MKV video for Chromium browsers on a computer, which play such a file without any sound (jellyfin-web #8823).</summary>
    public bool FixMkvSound { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether the remote's Pause key, which LG webOS TVs send without a key code jellyfin-web 12 knows, is passed on as Pause (jellyfin-web #8484).</summary>
    public bool FixPauseKey { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether, on TVs with the display mode on Auto, saving Settings › Display keeps the header, which jellyfin-web hides until the app restarts (jellyfin-web #8868).</summary>
    public bool FixTvHeader { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether, in the TV layout, moving up and down in the Live TV guide keeps the focused channel in view, which jellyfin-web has scrolled too little since 10.9 (jellyfin-web #5705).</summary>
    public bool FixTvGuideScroll { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether Auto quality away from home gets the cap jellyfin-web means, not one 8 times too low (Android; jellyfin-web #8554).</summary>
    public bool FixBitrateCap { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether a subtitle offset beyond the slider's -30..+30 s (typed into the box, or reached with the G and H keys) is kept instead of clamped (jellyfin-web #3783).</summary>
    public bool FixSubtitleOffset { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether a plugin page list that isn't a list reads as an empty one, and a saved one is dropped, so the dashboard doesn't crash with "r.map is not a function" (jellyfin-web #8190).</summary>
    public bool FixDashboardPages { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether each plugin page in the dashboard's menu gets an id of its own there, so the links of a plugin with several pages don't repeat or stay when a plugin is uninstalled or installed.</summary>
    public bool FixSidebarLinks { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether the end of a video in the Android app's own player is announced to the page, so the home screen refreshes (jellyfin-android #822).</summary>
    public bool FixHomeRefresh { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether the Android app leaves fullscreen and landscape after a web-player video ends or moves to another device (jellyfin-android #1133, #1850).</summary>
    public bool FixAppFullscreen { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether the home screen's Continue Watching, Next Up and Recently Added rows are fetched fresh, which jellyfin-web 12.x keeps cached for a minute (and across reloads) after a watch-status change (jellyfin-web #8498, #8543).</summary>
    public bool FixHomeRows { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether the full Next Up list has all its pages, instead of stopping after the first (jellyfin-web #8844).</summary>
    public bool FixNextUpList { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether the default screen chosen for a library is followed on every device, instead of only on the one it was chosen on (jellyfin-web #8814).</summary>
    public bool FixLandingTab { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether a user who may not download media can still read books, PDFs and comics in Jellyfin (jellyfin #8187).</summary>
    public bool FixBookReader { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether the song or episode picked in a list is the one that plays, when others in the list are gone from the server or the list has more than 300 (jellyfin-web #8419, #5374).</summary>
    public bool FixListPick { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether an episode or song just deleted leaves the list it was deleted from, instead of staying there until the page is opened again (jellyfin discussion #10700).</summary>
    public bool FixDeletedRows { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether deleting a video leaves the other videos and photos in its folder and the folders below, instead of deleting that folder with all it holds (jellyfin #18919), and deleting any item leaves the files whose names only begin with its own.</summary>
    public bool FixDeleteFolder { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether Jellyfin keeps its transcodes in a folder of its own where the one picked for them holds other files, instead of deleting those (jellyfin #19012).</summary>
    public bool FixTranscodeFolder { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether Jellyfin keeps its cache in a folder of its own where the cache path holds other files, instead of deleting those over 30 days old (jellyfin #9785).</summary>
    public bool FixCacheFolder { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether Shuffle in a filtered view really shuffles: jellyfin-web plays the items shown in order (jellyfin-web #8617).</summary>
    public bool FixShuffleOrder { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether Shuffle and Play All in a filtered view play from all the filters leave: jellyfin-web plays from the page shown, and of shows or albums the first one alone, or nothing (jellyfin-web #8505, #8834, #6955).</summary>
    public bool FixFilteredPlay { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether playing the items already queued again (Play on a track of the album playing) keeps the repeat mode, which jellyfin-web turns off at every play (jellyfin-web #6908, #8595).</summary>
    public bool FixRepeatMode { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether a library opens straight in its saved sort and filters, which jellyfin-web 12.x shows for a moment in Name order with the default settings first (jellyfin-web #8489).</summary>
    public bool FixLibraryFlash { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether Back returns to the place a page was left at, where jellyfin-web 12.x goes to the top of Home and of every page it builds again (jellyfin-android #2157).</summary>
    public bool FixBackPlace { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether a library sorted by Random keeps its order until the sort is changed, which jellyfin-web 12.x reshuffles at every track change and on coming back to it (jellyfin-web #8892).</summary>
    public bool FixRandomSort { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether a library's Genres tab is fetched once when something plays or is marked, not once more for each of its rows (jellyfin-web #8993).</summary>
    public bool FixGenresRefresh { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether, in the Android app, a link to another site opens in the phone's browser instead of inside the app with no way back (jellyfin-web #8394).</summary>
    public bool FixAppLinks { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether, in the Android app, Back closes the web client's menu that is open, instead of leaving the page, or the app, with the menu still open (not reported).</summary>
    public bool FixAppBack { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether changing quality, audio or subtitles while the video is still loading from a change keeps the position instead of starting at 0:00 (jellyfin-web #8725).</summary>
    public bool FixStreamPosition { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether the web player keeps the playback speed when a quality, audio or subtitle change (or the retry after a playback error) reloads the video, instead of dropping back to 1x (not reported for the web player; jellyfin-android #1023 reports it in the app's own player).</summary>
    public bool FixStreamSpeed { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether Stop pressed while a quality, audio or subtitle change (or a seek in a transcode) reloads the stream stops playback, instead of being set aside while the new stream plays anyway (not reported).</summary>
    public bool FixStreamStop { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether a quality, audio or subtitle change (or a seek in a transcode, or the retry after a playback error) made before the first stream plays stays the stream jellyfin-web keeps for the player, instead of jellyfin-web going back to the first stream once that first play settles (not reported).</summary>
    public bool FixStreamEarly { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether a song or video playing in jellyfin-web's players waits for the server while it restarts or can't be reached, and goes on where it was, instead of freezing with its saved place lost, or stopping (not reported).</summary>
    public bool FixServerWait { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether a Next pressed while a pressed Next's song still loads is kept back and carried out once that song has started, instead of loading the same song a second time and moving on by one song only (not reported).</summary>
    public bool FixNextTwice { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether Next goes on to the next song or video while Repeat one is on, instead of starting the same one again (jellyfin-web #7246).</summary>
    public bool FixNextRepeat { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether each copy of an item put in the play queue twice gets an id of its own, so that a playlist holding an item twice plays through (jellyfin-web #8957).</summary>
    public bool FixPlaylistTwice { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether an episode's intro and other segments are forgotten as it stops, so that the next episode isn't skipped by them (jellyfin-web #8588).</summary>
    public bool FixOldSegments { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether the next-episode box waits for an episode's outro where the server has it marked, instead of showing at a fixed time before the end (jellyfin-web #8977).</summary>
    public bool FixNextEpisodeBox { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether a song or video that something else was picked over while it still loaded is kept from playing once it arrives, instead of replacing the later pick or playing along with it (not reported).</summary>
    public bool FixSkippedLoad { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether Stop pressed while jellyfin-web moves on to the next item in the queue (a song, chapter or episode ending with another after it, Next, or another item picked) stops playback, instead of being lost while the next item plays (not reported).</summary>
    public bool FixNextStop { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether a film or audiobook stopped or left while it still loads keeps its place on the server, instead of going back to the 0:00 Jellyfin reports for it (not reported).</summary>
    public bool FixLoadingPlace { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether a stream change made while a new item's first stream loads (a seek in a transcode, a quality, audio or subtitle change) asks for that item's audio and subtitle tracks, instead of the previous item's (not reported).</summary>
    public bool FixEarlyTracks { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether a video with no audio track flagged as the default has its sound checked before it plays, so that it isn't sent with sound the player can't play (not reported).</summary>
    public bool FixUnflaggedSound { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether a Pause pressed after a song or video is picked, but before it starts, makes the item come paused, instead of being lost while the item plays (not reported).</summary>
    public bool FixEarlyPause { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether, in the Android app, a video the app's web view refused to start without a tap (SyncPlay, "Play on") starts at the next tap (jellyfin-android #2259).</summary>
    public bool FixAppAutoplay { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether the Android app's own player gets its own Auto (up to 120 Mbps), not 1.5 Mbps, for a network on Auto with nothing saved (jellyfin-android #2227).</summary>
    public bool FixAppBitrate { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether, in the Android app, a reconnect to the Chromecast it is casting to keeps the playing bar and Remote Control, which jellyfin-web takes down as if playback had stopped (jellyfin-android #459).</summary>
    public bool FixCastRejoin { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether the Android app's request for jellyfin-web's main script with a new URL at every start (?deferred=true&amp;ts=) is sent to the same URL without the time, so the app keeps the script cached and compiled across starts.</summary>
    public bool FixAppScriptCache { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether, in the Android app, the media notification gets the position and length of audio in listening time at the playback speed (seeks from it turned back), and the position again after a seek or a speed change in the page.</summary>
    public bool FixAppNotification { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether the Chromecast can be picked again after Disconnect, which leaves its session connected so that jellyfin-web refuses to pair it until a reload (jellyfin-android #1842, jellyfin-web #35).</summary>
    public bool FixCastRepair { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether, in the phone layout, moving the mouse shows the pointer the video player hid (jellyfin-web #8716, jellyfin-android #2231).</summary>
    public bool FixMouseCursor { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether, in a phone's browser, a wide video in fullscreen turns the screen to landscape, which jellyfin-web's own try at it never does (jellyfin-web #8974).</summary>
    public bool FixVideoLandscape { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether, in the phone layout, an item's description can be selected, as on a computer (jellyfin-web #8285).</summary>
    public bool FixDescriptionSelect { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether the side menu is let go of when the phone takes a touch at its edge over (a Back swipe), instead of opening at the next tap.</summary>
    public bool FixEdgeSwipe { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether a home screen request that jellyfin-web's query cache cancelled because the side menu changed under it (a phone turning, the window crossing 900 px) is made again, instead of leaving the home screen empty.</summary>
    public bool FixHomeEmpty { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether the library's letter bar keeps its letters inside the window, scrolling when they don't fit (jellyfin-web #8562).</summary>
    public bool FixLetterBar { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether a card's overlay fades once the mouse leaves after a click on one of its buttons (jellyfin-web #8542).</summary>
    public bool FixCardOverlay { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether the now-playing bar keeps Previous, play/pause and Next in a narrow window on a computer, where jellyfin-web hides them (jellyfin-web #8685).</summary>
    public bool FixNarrowBar { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether jellyfin-web's page-change pagehide event is kept from the window, where the Plasma Browser Integration takes it for the page closing and greys out Next and Previous in KDE Plasma's media controls (jellyfin-web #5208, #5087).</summary>
    public bool FixKdeMediaKeys { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether, in Jellyfin Desktop, the player an episode left behind when it ended with the next one queued and autoplay off is stopped once the video page closes, instead of keeping the window black (jellyfin-desktop #634).</summary>
    public bool FixEpisodeEnd { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether a space typed in a field over the Now Playing page (the playlist editor's Name, say) is typed, and a checkbox there ticks, instead of jellyfin-web taking the space bar for play/pause (not reported).</summary>
    public bool FixQueueSpace { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether a favourite changed while its item plays is sent again when the server's stop report undid it (jellyfin #14981, jellyfin-web #8595).</summary>
    public bool FixPlayingFavorite { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether the server puts the next item back on a session that a transcoded item's late Stop has cleared (not reported to Jellyfin).</summary>
    public bool FixLateStop { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether what plays is reported at once when the server answers an earlier play's Stop, so that a transcoded song played again doesn't show as not playing until the next progress report (not reported to Jellyfin).</summary>
    public bool FixStopAnswered { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether the server also sends a user who isn't an administrator the sessions of others they may control, so that their remote control stays connected (jellyfin #18286).</summary>
    public bool FixRemoteSessions { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether jellyfin-web's audio player, when a stop cuts its fade-out short (something played within about 0.7 s of a stop), has its fade-out flag cleared and its volume put back, instead of no longer reporting its time or saving volume changes until the page is reloaded (not reported to Jellyfin).</summary>
    public bool FixAudioFade { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether an episode the user chose (Next, Previous, a media key, Up Next's Start Now) starts the Still Watching Prompt's count over, instead of being asked about as one that played on by itself (jellyfin-web #8492).</summary>
    public bool FixStillWatching { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether a query refused while signing out (401), which jellyfin-web keeps as a fresh empty answer for a minute and across reloads, is marked stale, so the server name and the rest are fetched again at the next sign-in (jellyfin-web #8753).</summary>
    public bool FixServerName { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether, in Dashboard › Users, a user saved on the Access or Parental Control tab is loaded again, so saving the Profile tab afterwards doesn't put the old access and parental settings back.</summary>
    public bool FixUserPolicy { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether a dashboard left open keeps up: its Devices list drops the sessions the server no longer lists as active, and its Activity list is fetched again when the server reports a new entry (jellyfin-web #7561).</summary>
    public bool FixDashboardLive { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether, after a user who isn't an administrator lists sessions, the server puts back the hardware acceleration Jellyfin set to none on their transcodes for everyone (the dashboard, other plugins).</summary>
    public bool FixSessionsHardware { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether a library added while a library scan runs, which Jellyfin leaves unscanned once that scan has listed the libraries, gets its scan once that scan ends, which Jellyfin had dropped.</summary>
    public bool FixLibraryAddScan { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether OK in Manage library does nothing until the library's saved settings are in the form, which jellyfin-web lets it save over half-loaded, wiping them (jellyfin-web #8955).</summary>
    public bool FixLibraryOptions { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether, while the display language isn't the browser's, the server socket and the API client's requests ask the server for the display language, so its text (scheduled tasks, track names) isn't in the browser's (jellyfin #18516, jellyfin-web #8708).</summary>
    public bool FixUiLanguage { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether, in the modern layout, a movies library's Movies tab with the Primary image type shows its movies as posters, where jellyfin-web draws them as squares when half or more of the page's pictures are squarish, or none has a known size (jellyfin-web #8485).</summary>
    public bool FixMoviePosters { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether an episode without a picture of its own shows its show's picture on a wide card (Next Up, Continue Watching), where jellyfin-web draws an icon when the show has only a poster (jellyfin-web #8784).</summary>
    public bool FixEpisodePoster { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether Jellyfin sends a resized picture only once it is whole, and makes one it left empty or cut off again (jellyfin #17135).</summary>
    public bool FixEmptyImages { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether other plugins' scripts and styles, asked for while Jellyfin starts, are sent once it is ready, where Jellyfin refuses them and the page goes without until it is reloaded.</summary>
    public bool FixPluginScripts { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether, once a signed-in user's access schedule has ended, the server's refusals say so (X-Application-Error-Code: ParentalControl) and the web client signs them out with Jellyfin's "Access restricted" message, instead of showing empty pages (jellyfin #17740, jellyfin-web #4447).</summary>
    public bool FixParentalRefusal { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether jellyfin-web's check of the saved sign-in as it starts is asked again while the server can't answer (a network failure, 408, 429 or 5xx, for up to 90 s), instead of the sign-in being forgotten (jellyfin-web #8905).</summary>
    public bool FixKeepSignIn { get; set; } = true;

    /// <summary>
    /// Gets or sets a value indicating whether, after each Jellyfin upgrade, devices check whether Jellyfin still needs
    /// each fix, and a fix it no longer needs is turned off (and retired after a month without the bug).
    /// </summary>
    public bool AutoRetire { get; set; } = true;

    /// <summary>The ids of the fixes switched on, in catalogue order, as the device script reads them: none while <see cref="UseFixes"/> is off.</summary>
    public IReadOnlyList<string> EnabledFixes() => FixCatalog.All.Where(f => UseFixes && f.IsOn(this)).Select(f => f.Id).ToList();

    /// <summary>Settings with every switch off, AutoRetire too: what a copy of the plugin that stands aside reads (Plugin.StandsAside).</summary>
    public static PluginConfiguration AllOff()
    {
        var off = new PluginConfiguration();
        foreach (var p in typeof(PluginConfiguration).GetProperties().Where(p => p.PropertyType == typeof(bool) && p.CanWrite))
        {
            p.SetValue(off, false);
        }

        return off;
    }
}
