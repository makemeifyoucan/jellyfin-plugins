using System;
using Jellyfin.Plugin.ServerControlInterface.Maintenance;
using Microsoft.AspNetCore.Http;

namespace Jellyfin.Plugin.ServerControlInterface.Restart;

/// <summary>Tells playback's requests from the others.</summary>
public static class PlaybackRequests
{
    /// <summary>What the request is, by its path: every request comes through here, so the rest are let go at the first look.</summary>
    public static PlaybackRequest Of(HttpRequest request, string? baseUrl)
    {
        var path = MaintenanceRules.Relative((request.PathBase + request.Path).Value ?? "/", baseUrl);
        if (Starts(path, "/Videos/") || Starts(path, "/Audio/"))
        {
            return MaintenanceRules.StreamItem(request.Method, path) is null ? PlaybackRequest.None : PlaybackRequest.Stream;
        }

        if (!Starts(path, "/Items/"))
        {
            return PlaybackRequest.None;
        }

        if (Ends(path, "/PlaybackInfo"))
        {
            return PlaybackRequest.Info;
        }

        return HttpMethods.IsGet(request.Method) && (Ends(path, "/Download") || Ends(path, "/File")) ? PlaybackRequest.Download : PlaybackRequest.None;
    }

    private static bool Starts(string path, string with) => path.StartsWith(with, StringComparison.OrdinalIgnoreCase);

    private static bool Ends(string path, string with) => path.EndsWith(with, StringComparison.OrdinalIgnoreCase);
}
