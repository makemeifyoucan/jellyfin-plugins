using System;
using System.Collections.Generic;
using System.Linq;
using MediaBrowser.Common.Extensions;
using MediaBrowser.Controller;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// The order of a user's Jellyfin home screen sections (Settings › Home › Home screen sections), read as jellyfin-web
/// reads it: the display preferences "usersettings" of client "emby", one entry per slot, Jellyfin's default where a
/// slot was never set. The web client puts the plugin's rows above their Jellyfin counterparts with it, so they move
/// when the user reorders Jellyfin's sections.
/// </summary>
public static class HomeLayout
{
    /// <summary>jellyfin-web's number of home slots (homesections.js 12.4 line 24, MAX_SECTIONS).</summary>
    public const int Slots = 10;

    private const string PreferencesId = "usersettings";
    private const string Client = "emby";

    // jellyfin-web's DEFAULT_SECTIONS (constants/homeSectionType.ts), the same as the server's defaults.
    private static readonly string[] Defaults =
    {
        "smalllibrarytiles", "resume", "resumeaudio", "resumebook", "livetv", "nextup", "latestmedia", "none", "none", "none"
    };

    /// <summary>The user's section types in slot order, lower case as jellyfin-web names them.</summary>
    public static string[] Read(IDisplayPreferencesManager preferences, Guid userId)
    {
        var stored = preferences.GetDisplayPreferences(userId, PreferencesId.GetMD5(), Client).HomeSections;
        return Resolve(stored.Select(s => (s.Order, s.Type.ToString())));
    }

    /// <summary>Stored slots over Jellyfin's defaults (jellyfin-web: <c>homesection{i} || default(i)</c>).</summary>
    public static string[] Resolve(IEnumerable<(int Order, string Type)> stored)
    {
        var slots = (string[])Defaults.Clone();
        foreach (var (order, type) in stored)
        {
            if (order >= 0 && order < Slots && !string.IsNullOrEmpty(type))
            {
                slots[order] = type.ToLowerInvariant();
            }
        }

        return slots;
    }
}
