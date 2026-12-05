using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Controller.Session;
using Microsoft.Extensions.Hosting;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// Where the Android app has been signed in from lately, for app-script-cache: the app's script request carries no
/// sign-in, so it counts (in Stepped in, and as a check's clean pass or bug) only from an address the app was signed in
/// from in the last <see cref="Recent"/>, and for that sign-in's device. Anyone can send a script request with an
/// invented user agent; only someone at the address of a signed-in app can have it counted, and only for a real device.
/// Fed by Jellyfin's session events (a session starting, and its activity, at most every 10 s), with the address Jellyfin
/// gave the session: the client's own, after a reverse proxy Jellyfin knows. Kept in memory: after a server restart an
/// app's start counts once the app has signed in again (it signs in just after the script request of its start).
/// </summary>
public sealed class AndroidSignIns : IHostedService
{
    /// <summary>How long a sign-in vouches for its address.</summary>
    public static readonly TimeSpan Recent = TimeSpan.FromDays(7);

    /// <summary>At most this many devices' addresses are kept; past it, the one seen longest ago goes.</summary>
    public const int MaxKept = 500;

    private readonly ISessionManager _sessions;
    private readonly TimeProvider _time;
    private readonly object _lock = new();

    // Each device's latest sign-in from each address, by address and device id.
    private readonly Dictionary<(string Address, string DeviceId), SignIn> _kept = new();

    public AndroidSignIns(ISessionManager sessions, TimeProvider? time = null)
    {
        _sessions = sessions;
        _time = time ?? TimeProvider.System;
    }

    /// <summary>The Android app's sign-in from <paramref name="Address"/> on <paramref name="DeviceId"/>, seen last at <paramref name="Seen"/> (UTC).</summary>
    public sealed record SignIn(string Address, string DeviceId, string Device, string Client, DateTime Seen);

    public Task StartAsync(CancellationToken cancellationToken)
    {
        _sessions.SessionStarted += OnSession;
        _sessions.SessionActivity += OnSession;
        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken)
    {
        _sessions.SessionStarted -= OnSession;
        _sessions.SessionActivity -= OnSession;
        return Task.CompletedTask;
    }

    /// <summary>
    /// Whether <paramref name="client"/> is the Android app's name: "Jellyfin for Android" (jellyfin-android's
    /// Constants.APP_INFO_NAME, which its web view gives jellyfin-web). Jellyfin's Android TV app ("Android TV") has no
    /// web view, so it never sends the script request. Pure, for tests.
    /// </summary>
    public static bool IsAndroidApp(string? client) => client is not null
        && client.Contains("Android", StringComparison.OrdinalIgnoreCase) && !client.Contains("TV", StringComparison.OrdinalIgnoreCase);

    /// <summary>Keeps <paramref name="session"/>'s address, if it's the Android app's, signed in.</summary>
    public void Note(SessionInfo? session)
    {
        if (session is null || session.UserId == Guid.Empty || !IsAndroidApp(session.Client)
            || string.IsNullOrEmpty(session.DeviceId) || string.IsNullOrEmpty(session.RemoteEndPoint))
        {
            return;
        }

        var now = _time.GetUtcNow().UtcDateTime;
        var key = (session.RemoteEndPoint, session.DeviceId);
        var signIn = new SignIn(session.RemoteEndPoint, session.DeviceId, string.IsNullOrEmpty(session.DeviceName) ? "an Android device" : session.DeviceName, session.Client, now);
        lock (_lock)
        {
            if (_kept.Count >= MaxKept && !_kept.ContainsKey(key))
            {
                foreach (var stale in _kept.Where(p => now - p.Value.Seen > Recent).Select(p => p.Key).ToList())
                {
                    _kept.Remove(stale);
                }

                if (_kept.Count >= MaxKept)
                {
                    _kept.Remove(_kept.MinBy(p => p.Value.Seen).Key);
                }
            }

            _kept[key] = signIn;
        }
    }

    /// <summary>
    /// The Android app's latest sign-in from <paramref name="address"/> within <see cref="Recent"/>: of several devices
    /// there (behind one router), the one named <paramref name="model"/> (its user agent's) first; null when none.
    /// </summary>
    public SignIn? Find(string address, string? model)
    {
        var since = _time.GetUtcNow().UtcDateTime - Recent;
        SignIn? best = null;
        lock (_lock)
        {
            foreach (var s in _kept.Values)
            {
                if (s.Address != address || s.Seen < since)
                {
                    continue;
                }

                bool named = s.Device == model, bestNamed = best is not null && best.Device == model;
                if (best is null || (named && !bestNamed) || (named == bestNamed && s.Seen > best.Seen))
                {
                    best = s;
                }
            }
        }

        return best;
    }

    private void OnSession(object? sender, SessionEventArgs e) => Note(e.SessionInfo);
}
