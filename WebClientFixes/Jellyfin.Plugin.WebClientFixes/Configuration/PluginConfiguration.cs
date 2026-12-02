using System.Collections.Generic;
using MediaBrowser.Model.Plugins;

namespace Jellyfin.Plugin.WebClientFixes.Configuration;

public class PluginConfiguration : BasePluginConfiguration
{
    /// <summary>Gets or sets a value indicating whether to clear the audio player that playbackManager leaves current after a video (jellyfin-web #8900).</summary>
    public bool FixStalePlayer { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether to stop Now Playing's failing stop handler (phone layout) from cutting short Jellyfin's stop cleanup, and close Now Playing as it meant to.</summary>
    public bool FixNowPlayingStop { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether to wake Web Audio contexts that Android suspended while media plays.</summary>
    public bool WakeAudio { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether subtitle styling "Auto" uses Jellyfin's subtitle element in desktop Chromium browsers, whose own subtitles vanish in fullscreen (jellyfin-web #6728, #8621).</summary>
    public bool FixNativeSubtitles { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether the remote's Pause key, which LG webOS TVs send without a key code jellyfin-web 12 knows, is passed on as Pause (jellyfin-web #8484).</summary>
    public bool FixPauseKey { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether Auto quality away from home gets the cap jellyfin-web means, not one 8 times too low (Android; jellyfin-web #8554).</summary>
    public bool FixBitrateCap { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether a subtitle offset typed outside the slider's -30..+30 s is kept instead of clamped (jellyfin-web #3783).</summary>
    public bool FixSubtitleOffset { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether a plugin page list that isn't a list reads as an empty one, and a saved one is dropped, so the dashboard doesn't crash with "r.map is not a function" (jellyfin-web #8190).</summary>
    public bool FixDashboardPages { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether the end of a video in the Android app's own player is announced to the page, so the home screen refreshes (jellyfin-android #822).</summary>
    public bool FixHomeRefresh { get; set; } = true;

    /// <summary>Gets or sets a value indicating whether the Android app leaves fullscreen and landscape after a web-player video ends or moves to another device (jellyfin-android #1133, #1850).</summary>
    public bool FixAppFullscreen { get; set; } = true;

    /// <summary>
    /// Gets or sets a value indicating whether, after each Jellyfin upgrade, devices check whether Jellyfin still needs
    /// each fix, and a fix it no longer needs is turned off (and retired after a month without the bug).
    /// </summary>
    public bool AutoRetire { get; set; } = true;

    /// <summary>The ids of the fixes switched on, as the device script reads them.</summary>
    public IReadOnlyList<string> EnabledFixes()
    {
        var list = new List<string>();
        if (FixStalePlayer)
        {
            list.Add("stale-player");
        }

        if (FixNowPlayingStop)
        {
            list.Add("nowplaying-stop");
        }

        if (WakeAudio)
        {
            list.Add("wake-audio");
        }

        if (FixNativeSubtitles)
        {
            list.Add("native-subtitles");
        }

        if (FixPauseKey)
        {
            list.Add("pause-key");
        }

        if (FixBitrateCap)
        {
            list.Add("bitrate-cap");
        }

        if (FixSubtitleOffset)
        {
            list.Add("subtitle-offset");
        }

        if (FixDashboardPages)
        {
            list.Add("dashboard-pages");
        }

        if (FixHomeRefresh)
        {
            list.Add("home-refresh");
        }

        if (FixAppFullscreen)
        {
            list.Add("app-fullscreen");
        }

        return list;
    }
}
