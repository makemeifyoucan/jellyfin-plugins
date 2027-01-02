using System;
using System.Collections.Generic;
using System.Linq;
using MediaBrowser.Controller.Net;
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
    /// info and branding the sign-in page shows, asking for a Quick Connect code (it gives nothing by itself, and an
    /// administrator can want one where a viewer is signed in), and signing out. Also the server info and the user's own record:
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
            || (method.Equals("GET", StringComparison.OrdinalIgnoreCase) && (p.Equals("/QuickConnect/Enabled", StringComparison.OrdinalIgnoreCase) || p.Equals("/QuickConnect/Connect", StringComparison.OrdinalIgnoreCase)))
            || (method.Equals("POST", StringComparison.OrdinalIgnoreCase) && p.Equals("/QuickConnect/Initiate", StringComparison.OrdinalIgnoreCase))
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
    /// Signing in: with a password, by name or by the user's id in the path (Jellyfin 12.4 still routes its old
    /// <c>POST Users/{userId}/Authenticate?pw=</c>, UserController's AuthenticateUser), or with Quick Connect.
    /// <see cref="SignInFilter"/> refuses a viewer's once Jellyfin has read it, so the gate lets each by, whatever sign-in
    /// it comes with: an administrator can sign in where a viewer is signed in. Jellyfin's routing takes each with a slash
    /// at the end too.
    /// </summary>
    public static bool IsSignIn(string method, string relativePath)
    {
        const string Head = "/Users/", Tail = "/Authenticate";
        var p = WithoutEndSlash(relativePath);
        return method.Equals("POST", StringComparison.OrdinalIgnoreCase)
            && (p.Equals("/Users/AuthenticateByName", StringComparison.OrdinalIgnoreCase)
                || p.Equals("/Users/AuthenticateWithQuickConnect", StringComparison.OrdinalIgnoreCase)
                || (p.Length > Head.Length + Tail.Length && p.StartsWith(Head, StringComparison.OrdinalIgnoreCase) && p.EndsWith(Tail, StringComparison.OrdinalIgnoreCase)
                    && Guid.TryParse(p.AsSpan(Head.Length, p.Length - Head.Length - Tail.Length), out _)));
    }

    internal static string WithoutEndSlash(string path) => path.Length > 1 && path.EndsWith('/') ? path[..^1] : path;

    /// <summary>
    /// Whether a request passes. Administrators' and API keys' do, and one that isn't signed in: it can only reach what
    /// Jellyfin shows anyone. That includes a stream asked for without a sign-in, as Android's external players ask
    /// (jellyfin-android's ExternalPlayer.kt:121 in 2.7.3), administrators' too: nothing in it tells whose it is. Of the
    /// others, only what a device let finish needs:
    /// <list type="bullet">
    /// <item>Anything from the device itself, with the sign-in it plays with (<see cref="FinishingDevice.Token"/>; while that
    /// isn't known, any of its user's).</item>
    /// <item>The stream of its item (<see cref="StreamItem"/>) with that sign-in, from wherever: a stream can name no device.
    /// A Chromecast's comes with the token alone, that of the phone that started it, and Jellyfin takes it for the phone (its
    /// AuthorizationContext.cs:146-148 in 12.4).</item>
    /// <item>A Chromecast's stream, with any sign-in of its user's (<see cref="FinishingDevice.Shared"/>). It takes the token
    /// of whatever phone or browser spoke to it last (jellyfin-chromecast's maincontroller.ts:311 on master, 2 Jan 2027), and
    /// a browser speaks to it as it opens Jellyfin, while its stream keeps the one it began with: nothing tells which that
    /// was. So that viewer can stream that one item elsewhere too, and nothing else.</item>
    /// <item>Its progress reports, with any sign-in of its user's, for the same reason. Refused, they would lose the place,
    /// and Jellyfin would take the item as ended. They only write that user's own places.</item>
    /// </list>
    /// </summary>
    public static bool Passes(AuthorizationInfo who, bool privileged, string method, string relativePath, IReadOnlyCollection<FinishingDevice> finishing)
    {
        if (!who.IsAuthenticated || privileged)
        {
            return true;
        }

        var item = StreamItem(method, relativePath)?.ToString("N");
        var report = IsProgress(method, relativePath);
        return finishing.Any(f =>
        {
            var own = f.DeviceId == who.DeviceId;
            var users = f.UserId == who.UserId;
            var its = f.Token is null ? users : f.Token == who.Token;
            return (own && (its || (report && users))) || (f.ItemId == item && (its || (f.Shared && users)));
        });
    }

    /// <summary>
    /// Whether a client plays with the sign-ins of the devices that speak to it: a Chromecast, told as Jellyfin tells it
    /// (12.4's AuthorizationContext.cs:151-152).
    /// </summary>
    public static bool IsShared(string? client) => client?.Contains("chromecast", StringComparison.OrdinalIgnoreCase) == true;

    // What a player tells while it plays (PlaystateController's ReportPlaybackProgress and PingPlaybackSession): not a start.
    private static bool IsProgress(string method, string relativePath)
    {
        var p = WithoutEndSlash(relativePath);
        return HttpMethods.IsPost(method) && (p.Equals("/Sessions/Playing/Progress", StringComparison.OrdinalIgnoreCase) || p.Equals("/Sessions/Playing/Ping", StringComparison.OrdinalIgnoreCase));
    }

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
