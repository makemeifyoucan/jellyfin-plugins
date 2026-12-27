using System;
using Jellyfin.Plugin.ServerControlInterface.Maintenance;
using Microsoft.AspNetCore.Http;

namespace Jellyfin.Plugin.ServerControlInterface.Restart;

/// <summary>Tells playback's requests from the others.</summary>
public static class PlaybackRequests
{
    /// <summary>
    /// Whether the request is a player's: an item's stream, its parts or its subtitles; its own file (a download, or an
    /// e-book, comic or PDF opened in jellyfin-web); or how to play it. Every request comes through here, so the rest are
    /// let go at the first look.
    /// </summary>
    public static bool Has(HttpRequest request, string? baseUrl)
    {
        var path = MaintenanceRules.Relative(request, baseUrl);
        if (Starts(path, "/Videos/") || Starts(path, "/Audio/"))
        {
            return MaintenanceRules.StreamItem(request.Method, path) is not null;
        }

        if (!Starts(path, "/Items/"))
        {
            return false;
        }

        path = MaintenanceRules.WithoutEndSlash(path);
        return Ends(path, "/PlaybackInfo") || (HttpMethods.IsGet(request.Method) && (Ends(path, "/Download") || Ends(path, "/File")));
    }

    private static bool Starts(string path, string with) => path.StartsWith(with, StringComparison.OrdinalIgnoreCase);

    private static bool Ends(string path, string with) => path.EndsWith(with, StringComparison.OrdinalIgnoreCase);
}
