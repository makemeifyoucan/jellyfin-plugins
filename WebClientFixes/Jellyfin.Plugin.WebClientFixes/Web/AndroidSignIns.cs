using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.WebClientFixes.Api;
using MediaBrowser.Controller.Session;
using Microsoft.Extensions.Hosting;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// Where the Android app has been signed in from lately, for app-script-cache: the app's script request carries no
/// sign-in, so it counts in Stepped in, and as a check's clean pass, only from an address the app was signed in from in
/// the last <see cref="Recent"/>, and for that sign-in's device. Anyone can send a script request with an invented user
/// agent; only someone at the address of a signed-in app can have it counted, and never under a name of their own.
/// Fed by Jellyfin's session events (a session starting, and its activity, at most every 10 s), with the address Jellyfin
/// gave the session: the client's own, after a reverse proxy Jellyfin knows. Kept in memory: after a server restart an
/// app's start counts once the app has signed in again (it signs in just after the script request of its start).
/// </summary>
public sealed class AndroidSignIns : IHostedService
{
    /// <summary>How long a sign-in vouches for its address.</summary>
    public static readonly TimeSpan Recent = TimeSpan.FromDays(7);

    /// <summary>At most this many sign-ins are kept (FixLog's bound on device maps); past it, the one seen longest ago goes.</summary>
    public const int MaxKept = FixLog.MaxLogged;

    private readonly ISessionManager _sessions;
    private readonly TimeProvider _time;
    private readonly object _lock = new();

    // Each user's latest sign-in on each device from each address (the app gives every user of a device the same id).
    private readonly Dictionary<(string Address, string DeviceId, Guid User), SignIn> _kept = new();

    public AndroidSignIns(ISessionManager sessions, TimeProvider? time = null)
    {
        _sessions = sessions;
        _time = time ?? TimeProvider.System;
    }

    /// <summary>The Android app's sign-in on <paramref name="DeviceId"/> from an address, seen there last at <paramref name="Seen"/> (UTC); <paramref name="UserId"/> is the one user signed in from there, null when there are several (<see cref="Find"/>).</summary>
    public sealed record SignIn(string DeviceId, string Device, string Client, DateTime Seen, Guid? UserId);

    public Task StartAsync(CancellationToken cancellationToken)
    {
        if (Plugin.StandsAside)
        {
            return Task.CompletedTask; // another copy of the plugin runs, and keeps the sign-ins (see the remarks on Plugin)
        }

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
        var key = (session.RemoteEndPoint, session.DeviceId, session.UserId);
        var signIn = new SignIn(session.DeviceId, string.IsNullOrEmpty(session.DeviceName) ? "an Android device" : session.DeviceName, session.Client, now, session.UserId);
        lock (_lock)
        {
            // The one seen longest ago is a stale one while there are any (Find passes them over anyway).
            if (_kept.Count >= MaxKept && !_kept.ContainsKey(key))
            {
                _kept.Remove(_kept.MinBy(p => p.Value.Seen).Key);
            }

            _kept[key] = signIn;
        }
    }

    /// <summary>
    /// The Android app's sign-in from <paramref name="address"/> within <see cref="Recent"/>, null when none. Of several
    /// devices there (behind one router), the one named <paramref name="model"/> (its user agent's); none named, the
    /// address itself as "an Android device", so one device's starts don't count as several devices' (an app signs in
    /// with the phone's name, which is often not its model). Its user is the address's one user: with several there, a
    /// script request could be anyone's, whatever device its user agent names.
    /// </summary>
    public SignIn? Find(string address, string? model)
    {
        var since = _time.GetUtcNow().UtcDateTime - Recent;
        List<SignIn> here;
        lock (_lock)
        {
            here = _kept.Where(p => p.Key.Address == address && p.Value.Seen >= since).Select(p => p.Value).ToList();
        }

        if (here.Count == 0)
        {
            return null;
        }

        var user = here.All(s => s.UserId == here[0].UserId) ? here[0].UserId : null;
        var device = here.Where(s => s.Device == model).MaxBy(s => s.Seen)
            ?? (here.All(s => s.DeviceId == here[0].DeviceId) ? here.MaxBy(s => s.Seen)! : new SignIn("android@" + address, "an Android device", here[0].Client, here.Max(s => s.Seen), user));
        return device with { UserId = user };
    }

    private void OnSession(object? sender, SessionEventArgs e) => Note(e.SessionInfo);
}
