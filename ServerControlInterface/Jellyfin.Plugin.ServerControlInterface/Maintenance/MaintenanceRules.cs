using System;
using System.Collections.Generic;
using System.Linq;
using Microsoft.AspNetCore.Http;

namespace Jellyfin.Plugin.ServerControlInterface.Maintenance;

/// <summary>Which requests maintenance mode refuses. Pure, for tests.</summary>
public static class MaintenanceRules
{
    public const string DefaultMessage = "Jellyfin is down for maintenance and will be back soon.";

    public const int MaxMessage = 500;

    /// <summary>A finishing device that shows nothing playing for this long has finished (a pause still shows its item).</summary>
    public static readonly TimeSpan FinishGrace = TimeSpan.FromMinutes(2);

    /// <summary>The longest it may stay on by itself: a week.</summary>
    public static readonly TimeSpan LongestUntil = TimeSpan.FromDays(7);

    /// <summary>The request's path without Jellyfin's BaseUrl (the middleware runs before Jellyfin removes it).</summary>
    public static string Relative(HttpRequest request, string? baseUrl) => Relative((request.PathBase + request.Path).Value ?? "/", baseUrl);

    /// <summary>A path without Jellyfin's BaseUrl.</summary>
    public static string Relative(string path, string? baseUrl)
    {
        var b = (baseUrl ?? string.Empty).Trim().TrimEnd('/');
        if (b.Length > 0 && !b.StartsWith('/'))
        {
            b = "/" + b;
        }

        if (b.Length > 0 && path.StartsWith(b, StringComparison.OrdinalIgnoreCase) && (path.Length == b.Length || path[b.Length] == '/'))
        {
            path = path[b.Length..];
        }

        return path.Length == 0 ? "/" : path;
    }

    /// <summary>
    /// Requests that pass whoever asks: the web client's files (so the maintenance screen can show), the plugin's own
    /// (its script and the anonymous state; its other endpoints are for administrators anyway), the public server
    /// info and branding the sign-in page shows, and signing out. Also the server info and the user's own record:
    /// jellyfin-web checks its stored sign-in with System/Info as it loads, and forgets the sign-in when that fails
    /// (Jellyfin lets System/Info past parental schedules for the same reason), so a page loaded during maintenance
    /// would come back signed out. And the reports that end playback (the stream stopped, its conversion stopped):
    /// refused after "now" stops a viewer, they would leave Jellyfin showing the stream for minutes (the Restart dialog
    /// listing it, an idle restart waiting on it) and its conversion running on. Older clients report the stop on the
    /// routes Jellyfin 12.4 still keeps for them (PlaystateController's OnPlaybackStopped). Jellyfin's routing takes
    /// each named route with a slash at the end too.
    /// </summary>
    public static bool AlwaysOpen(string method, string relativePath)
    {
        var p = relativePath;
        if (p == "/" || p.Equals("/web", StringComparison.OrdinalIgnoreCase)
            || p.StartsWith("/web/", StringComparison.OrdinalIgnoreCase)
            || p.StartsWith("/ServerControlInterface/", StringComparison.OrdinalIgnoreCase)
            || p.StartsWith("/Branding/", StringComparison.OrdinalIgnoreCase))
        {
            return true;
        }

        p = WithoutEndSlash(p);
        return p.Equals("/System/Info/Public", StringComparison.OrdinalIgnoreCase)
            || p.Equals("/System/Ping", StringComparison.OrdinalIgnoreCase)
            || (method.Equals("POST", StringComparison.OrdinalIgnoreCase) && (p.Equals("/Sessions/Logout", StringComparison.OrdinalIgnoreCase) || p.Equals("/Sessions/Playing/Stopped", StringComparison.OrdinalIgnoreCase)))
            || (method.Equals("DELETE", StringComparison.OrdinalIgnoreCase) && (p.Equals("/Videos/ActiveEncodings", StringComparison.OrdinalIgnoreCase) || IsOldStop(p)))
            || (method.Equals("GET", StringComparison.OrdinalIgnoreCase) && (p.Equals("/System/Info", StringComparison.OrdinalIgnoreCase) || p.Equals("/Users/Me", StringComparison.OrdinalIgnoreCase)));
    }

    // The old stop report's two routes, each id one path segment: /PlayingItems/{itemId} and
    // /Users/{userId}/PlayingItems/{itemId} (Jellyfin.Api/Controllers/PlaystateController.cs:445 and :490).
    private static bool IsOldStop(string path)
    {
        var s = path.Split('/');
        return (s.Length == 3 || (s.Length == 5 && s[1].Equals("Users", StringComparison.OrdinalIgnoreCase)))
            && s[0].Length == 0 && s[^2].Equals("PlayingItems", StringComparison.OrdinalIgnoreCase) && s.Skip(1).All(part => part.Length > 0);
    }

    /// <summary>
    /// Signing in with a password: refused up front for anyone but an administrator. By name, or by the user's id in
    /// the path (Jellyfin 12.4 still routes its old <c>POST Users/{userId}/Authenticate?pw=</c>, UserController's
    /// AuthenticateUser); Jellyfin's routing takes either with a slash at the end too.
    /// </summary>
    public static bool IsSignIn(string method, string relativePath)
        => method.Equals("POST", StringComparison.OrdinalIgnoreCase)
            && (WithoutEndSlash(relativePath).Equals("/Users/AuthenticateByName", StringComparison.OrdinalIgnoreCase) || SignInUserId(relativePath) is not null);

    /// <summary>The user a sign-in by id names in its path (<c>/Users/{userId}/Authenticate</c>), or null for any other path.</summary>
    public static Guid? SignInUserId(string relativePath)
    {
        const string Head = "/Users/", Tail = "/Authenticate";
        var p = WithoutEndSlash(relativePath);
        return p.Length > Head.Length + Tail.Length && p.StartsWith(Head, StringComparison.OrdinalIgnoreCase) && p.EndsWith(Tail, StringComparison.OrdinalIgnoreCase)
            && Guid.TryParse(p.AsSpan(Head.Length, p.Length - Head.Length - Tail.Length), out var id) ? id : null;
    }

    internal static string WithoutEndSlash(string path) => path.Length > 1 && path.EndsWith('/') ? path[..^1] : path;

    /// <summary>
    /// Whether a signed-in request passes: administrators and API keys always, a device finishing its item under the
    /// sign-in it plays it with (a request names its device itself, so any viewer's can name that one), nobody else. A
    /// request that isn't signed in passes: it can only reach what Jellyfin shows anyone. The stream of an item
    /// (<see cref="StreamItem"/>) passes for the user finishing it, whichever device asks: a Chromecast asks with the token
    /// alone, that of the phone that started it, and Jellyfin takes it for the phone (its AuthorizationContext.cs:146-148 in
    /// 12.4 gives a request that names no device the token's).
    /// </summary>
    public static bool Passes(bool signedIn, bool privileged, string? deviceId, Guid userId, Guid? streamItem, IReadOnlyCollection<FinishingDevice> finishing)
        => !signedIn || privileged
            || (userId != Guid.Empty && finishing.Any(f => f.UserId == userId
                && (f.DeviceId == deviceId || (streamItem is { } item && f.ItemId == item.ToString("N")))));

    /// <summary>
    /// The item whose stream, its parts or its subtitles a request reads (/Videos/{id}/… or /Audio/{id}/…), or null for any
    /// other request. The id is the one its player reports (MediaBrowser.Model/Dlna/StreamInfo.cs:887-894 in 12.4).
    /// </summary>
    public static Guid? StreamItem(string method, string relativePath)
    {
        var s = relativePath.Split('/', 4);
        return (HttpMethods.IsGet(method) || HttpMethods.IsHead(method)) && s.Length == 4
            && (s[1].Equals("Videos", StringComparison.OrdinalIgnoreCase) || s[1].Equals("Audio", StringComparison.OrdinalIgnoreCase))
            && Guid.TryParse(s[2], out var id) ? id : null;
    }

    public static bool Expired(MaintenanceState state, DateTime nowUtc) => state.On && state.UntilUtc is { } until && nowUtc >= until;

    /// <summary>
    /// Follows the finishing devices: one still on its item stays (seen now), one on another item is done, and one
    /// showing nothing is done after <see cref="FinishGrace"/>. Returns the ones that are done, removed from the list.
    /// </summary>
    /// <param name="finishing">The devices let finish.</param>
    /// <param name="playing">
    /// What each session plays. Two viewers can have one on the same device, and one viewer two (Jellyfin tells them apart by
    /// client, device and user: 12.4's SessionManager.cs:481-482).
    /// </param>
    /// <param name="nowUtc">The time now.</param>
    public static List<FinishingDevice> Prune(List<FinishingDevice> finishing, IReadOnlyCollection<(string DeviceId, Guid UserId, string ItemId)> playing, DateTime nowUtc)
    {
        var done = new List<FinishingDevice>();
        foreach (var f in finishing.ToList())
        {
            var items = playing.Where(p => p.DeviceId == f.DeviceId && p.UserId == f.UserId).Select(p => p.ItemId).ToList();
            if (items.Contains(f.ItemId))
            {
                f.LastSeenUtc = nowUtc;
            }
            else if (items.Count > 0 || nowUtc - f.LastSeenUtc >= FinishGrace)
            {
                finishing.Remove(f);
                done.Add(f);
            }
        }

        return done;
    }

    /// <summary>The message as given, trimmed and cut to <see cref="MaxMessage"/>, or the default when empty.</summary>
    public static string CleanMessage(string? message)
    {
        var m = (message ?? string.Empty).Trim();
        return m.Length == 0 ? DefaultMessage : m.Length > MaxMessage ? m[..MaxMessage] : m;
    }
}
