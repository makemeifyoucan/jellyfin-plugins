using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Data;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Database.Implementations.Enums;
using Jellyfin.Plugin.ServerControlInterface.Sessions;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Net;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Activity;
using MediaBrowser.Model.Session;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.ServerControlInterface.Maintenance;

/// <summary>
/// Maintenance mode: while on, only administrators can use Jellyfin. It keeps the state in maintenance.json (so it
/// stays on through a restart), tells viewers and stops their playback when it comes on, follows the devices let
/// finish, and turns itself off at the time given. The refusing is done by <see cref="MaintenanceStartupFilter"/>.
/// </summary>
public sealed class MaintenanceService : IHostedService, IDisposable
{
    /// <summary>A write that takes this long is told as still under way.</summary>
    private static readonly TimeSpan SavingLong = TimeSpan.FromSeconds(15);

    private readonly ISessionManager _sessions;
    private readonly IUserManager _users;
    private readonly IActivityManager _activity;
    private readonly ILogger<MaintenanceService> _logger;
    private readonly object _lock = new();

    // maintenance.json. Every refusal and every check of a request takes _lock, so nothing is written under it.
    private readonly StateFile<MaintenanceState> _file;

    // The tokens each session has reported the item it plays with. Jellyfin keeps the sessions: these go with their session.
    private readonly ConditionalWeakTable<SessionInfo, SignIns> _signIns = new();

    private MaintenanceState _state;
    private volatile bool _on;
    private long _refused;
    private Timer? _timer;

    public MaintenanceService(ISessionManager sessions, IUserManager users, IActivityManager activity, IApplicationPaths paths, ILogger<MaintenanceService> logger)
    {
        _sessions = sessions;
        _users = users;
        _activity = activity;
        _logger = logger;
        var path = Path.Combine(Plugin.StateFolder(paths), "maintenance.json");
        _state = JsonStateFile.Read<MaintenanceState>(path, logger, "maintenance mode starts off") ?? new MaintenanceState();

        // A file edited by hand can hold null where the rest of the code expects a value (and Jellyfin wouldn't start
        // with this service throwing: both startup filters need it).
        _state.Message = MaintenanceRules.CleanMessage(_state.Message); // null or empty: the default, as TurnOnAsync stores it
        _state.Mode = _state.Mode == "finish" ? "finish" : "now";
        _on = _state.On;
        _file = new StateFile<MaintenanceState>(path, _state.Copy(), Copied, logger);
    }

    /// <summary>Gets a value indicating whether maintenance mode is on: read on every request, so without a lock.</summary>
    public bool IsOn => _on;

    public Task StartAsync(CancellationToken cancellationToken)
    {
        if (Plugin.StandsAside)
        {
            return Task.CompletedTask; // another copy of the plugin runs (see the remarks on Plugin): it keeps maintenance mode
        }

        if (_on)
        {
            _logger.LogInformation("Server Control Interface: maintenance mode is on (since {Since}, by {By}): only administrators can use Jellyfin", _state.SinceUtc, _state.By ?? "an administrator"); // null: an API key
        }

        _timer = new Timer(_ => Tick(), null, TimeSpan.FromSeconds(5), TimeSpan.FromSeconds(5));
        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken)
    {
        Timers.Stop(_timer);
        return _file.FinishAsync(); // not cut short: see RestartService.OnStopping
    }

    public void Dispose() => _timer?.Dispose();

    public void CountRefused() => Interlocked.Increment(ref _refused);

    /// <summary>Whether a request passes while maintenance mode is on: <see cref="MaintenanceRules.Passes"/>, with the devices finishing now.</summary>
    /// <param name="who">Who asks, as Jellyfin says.</param>
    /// <param name="method">The request's method.</param>
    /// <param name="relativePath">Its path (<see cref="MaintenanceRules.Relative(string, string?)"/>).</param>
    /// <param name="playSessionId">The playback it names, or null.</param>
    public bool Passes(AuthorizationInfo who, string method, string relativePath, string? playSessionId)
    {
        var privileged = who.IsApiKey || IsAdministrator(who.User);
        lock (_lock)
        {
            // Over, when it ended while Jellyfin was asked who this is.
            return !_state.On || MaintenanceRules.Passes(who, privileged, method, relativePath, playSessionId, _state.Finishing);
        }
    }

    /// <summary>Whether a sign-in of this user's is refused. Asked once it is known whose it is: that can take seconds.</summary>
    public bool Refuses(User? user) => IsOn && !IsAdministrator(user);

    /// <summary>
    /// A session reported its playback with this token: one that it plays with (<see cref="PlayingSignIns"/>). They are
    /// gathered from the item's start, and only then: of a playback that was under way as Jellyfin itself started, say, the
    /// sign-in its stream began with can be another than those it reports with since. A new start begins anew (the same item
    /// again can be another sign-in's), one told again doesn't: a Chromecast tells it each time it goes on after a pause
    /// (jellyfin-chromecast's maincontroller.ts:248).
    /// </summary>
    /// <param name="session">The session.</param>
    /// <param name="token">The token its report came with.</param>
    /// <param name="playSessionId">The playback it names, or null.</param>
    /// <param name="starts">Whether it is the report of a start.</param>
    public void NoteSignIn(SessionInfo session, string token, string? playSessionId, bool starts)
    {
        lock (_lock)
        {
            if (session.NowPlayingItem is not { } item)
            {
                return;
            }

            var signIns = SignInsOf(session, item.Id);
            var toldAgain = !string.IsNullOrEmpty(playSessionId) && signIns?.PlaySessionId == playSessionId;
            if (starts && !toldAgain)
            {
                _signIns.AddOrUpdate(session, signIns = new SignIns(item.Id));
            }

            if (signIns is not null)
            {
                signIns.Tokens.Add(token);
                signIns.PlaySessionId = playSessionId;
            }
        }
    }

    // Under the lock. Null while its item's start wasn't told.
    private SignIns? SignInsOf(SessionInfo session, Guid itemId) => _signIns.TryGetValue(session, out var noted) && noted.ItemId == itemId ? noted : null;

    public MaintenanceLine Line()
    {
        lock (_lock)
        {
            var (unsaved, saving, unsavedSinceUtc) = Unsaved();
            return new MaintenanceLine
            {
                On = _state.On,
                Message = _state.Message,
                Mode = _state.Mode,
                SinceUtc = _state.On ? _state.SinceUtc : null,
                By = _state.On ? _state.By : null,
                UntilUtc = _state.On ? _state.UntilUtc : null,
                Finishing = _state.Finishing.Select(f => f.Name).ToList(),
                Unsaved = unsaved,
                Saving = saving,
                UnsavedSinceUtc = unsavedSinceUtc,
                Refused = Interlocked.Read(ref _refused)
            };
        }
    }

    public PublicMaintenanceLine PublicLine()
    {
        lock (_lock)
        {
            return _state.On ? new PublicMaintenanceLine { On = true, Message = _state.Message, UntilUtc = _state.UntilUtc } : new PublicMaintenanceLine();
        }
    }

    /// <summary>
    /// What marks this maintenance's refusals: when it came on, so the page script can tell it from an earlier one. The same
    /// while its message or end is changed, and after a restart (once it could be saved).
    /// </summary>
    public string Mark()
    {
        lock (_lock)
        {
            return (_state.SinceUtc?.Ticks ?? 1).ToString(CultureInfo.InvariantCulture);
        }
    }

    /// <summary>Gets a value indicating whether a user may use Jellyfin during maintenance: an administrator.</summary>
    public static bool IsAdministrator(User? user) => user is not null && user.HasPermission(PermissionKind.IsAdministrator);

    /// <summary>
    /// Turns it on, or changes its message and end while on. "now" stops what viewers play, with the message on their
    /// screen; "finish" lets each finish the item it plays and shows the message. Administrators' devices are left
    /// alone. While on, it keeps the mode it came on with: the devices let finish were chosen then (none for "now").
    /// </summary>
    public async Task<MaintenanceLine> TurnOnAsync(string? by, Guid byUserId, string? message, string mode, DateTime? untilUtc)
    {
        var now = DateTime.UtcNow;
        var text = MaintenanceRules.CleanMessage(message);
        var finish = mode == "finish";
        var viewers = SessionMessages.Active(_sessions).Where(s => !IsAdministrator(s.UserId == Guid.Empty ? null : _users.GetUserById(s.UserId))).ToList();
        bool wasOn;
        Task saving;
        lock (_lock)
        {
            wasOn = _state.On;
            if (!wasOn)
            {
                _state.Finishing = finish ? Finishing(viewers, now) : []; // first: nothing has changed should it throw
                _state.Mode = finish ? "finish" : "now";
                _state.SinceUtc = now;
                _state.By = by;
            }

            _state.On = true;
            _state.Message = text;
            _state.UntilUtc = untilUtc;
            _on = true;
            saving = _file.SaveAsync(); // awaited at the end: the viewers are refused from now on, so each is told, and stopped, now
        }

        if (!wasOn)
        {
            _logger.LogInformation("Server Control Interface: maintenance mode on, by {By} ({Mode}): only administrators can use Jellyfin", by ?? "an administrator", finish ? "finish" : "now");
            await LogActivityAsync($"Maintenance mode on, by {by ?? "an administrator"}: only administrators can use Jellyfin", byUserId).ConfigureAwait(false);

            // Not with the request's token: closing the page that asked would cancel it, and every viewer after that
            // would be skipped (telling and stopping each go on past a failure, failing at once).
            foreach (var s in viewers)
            {
                if (!IsOnSince(now))
                {
                    break; // turned off meanwhile
                }

                await SessionMessages.SendAsync(_sessions, s, "Maintenance", finish && s.NowPlayingItem is not null ? text + " You can finish what you're watching." : text, 20000, _logger).ConfigureAwait(false);
                if (!finish && s.NowPlayingItem is not null && IsOnSince(now)) // asked again: the message can take its time
                {
                    try
                    {
                        await _sessions.SendPlaystateCommand(null, s.Id, new PlaystateRequest { Command = PlaystateCommand.Stop }, CancellationToken.None).ConfigureAwait(false);
                    }
                    catch (Exception ex)
                    {
                        _logger.LogDebug(ex, "Server Control Interface: couldn't stop {Device} for maintenance", s.DeviceName);
                    }
                }
            }
        }

        await saving.ConfigureAwait(false);
        return Line();
    }

    // What each viewer's device plays. Under the lock. A session's item can go at any moment (its playback ends), so it is read
    // once.
    private List<FinishingDevice> Finishing(List<SessionInfo> viewers, DateTime now)
    {
        var finishing = new List<FinishingDevice>();
        foreach (var s in viewers)
        {
            if (s.NowPlayingItem is { } item && !string.IsNullOrEmpty(s.DeviceId))
            {
                var signIns = SignInsOf(s, item.Id);
                finishing.Add(new FinishingDevice
                {
                    DeviceId = s.DeviceId,
                    UserId = s.UserId,
                    Tokens = signIns?.Tokens.ToList() ?? [],
                    PlaySessionId = signIns?.PlaySessionId,
                    ItemId = item.Id.ToString("N"),
                    Name = $"{s.UserName} on {s.DeviceName}: {item.Name}",
                    LastSeenUtc = now
                });
            }
        }

        return finishing;
    }

    private bool IsOnSince(DateTime sinceUtc)
    {
        lock (_lock)
        {
            return _state.On && _state.SinceUtc == sinceUtc;
        }
    }

    public async Task<MaintenanceLine> TurnOffAsync(string? by, Guid byUserId)
    {
        Task saving;
        lock (_lock)
        {
            if (!_state.On)
            {
                return Line();
            }

            saving = SwitchOffAsync();
        }

        await NoteOffAsync(by, byUserId).ConfigureAwait(false); // before the save: "on" again meanwhile is noted after it
        await saving.ConfigureAwait(false);
        return Line();
    }

    // Under the lock. The task is its save.
    private Task SwitchOffAsync()
    {
        _state.On = false;
        _state.Finishing.Clear();
        _state.UntilUtc = null;
        _on = false;
        return _file.SaveAsync();
    }

    private async Task NoteOffAsync(string? by, Guid byUserId)
    {
        _logger.LogInformation("Server Control Interface: maintenance mode off, {By}", by is null ? "by itself, at the time given" : "by " + by);
        await LogActivityAsync(by is null ? "Maintenance mode off, at the time given" : $"Maintenance mode off, by {by}", byUserId).ConfigureAwait(false);
    }

    private void Tick()
    {
        try
        {
            if (Plugin.StandsAside)
            {
                // Started before the copies could be told apart (see the remarks on Plugin): stop for good.
                Timers.Stop(_timer);
                return;
            }

            // A change that couldn't be saved (a full disk, say), once it can be: each try that fails is an error in the log.
            _file.Retry(TimeSpan.FromMinutes(1));
            if (!_on)
            {
                return;
            }

            bool expired;
            lock (_lock)
            {
                // Turned off in the turn that finds it expired: a TurnOn that moves the end time, or takes it away, comes
                // before it (nothing expired) or after it (on again), never in between.
                expired = MaintenanceRules.Expired(_state, DateTime.UtcNow);
                if (expired)
                {
                    _ = SwitchOffAsync();
                }
                else if (_state.Finishing.Count > 0)
                {
                    var playing = new List<(string DeviceId, Guid UserId, string ItemId)>();
                    foreach (var s in _sessions.Sessions)
                    {
                        if (s.NowPlayingItem is { } item) // read once, as in Finishing
                        {
                            playing.Add((s.DeviceId, s.UserId, item.Id.ToString("N")));
                        }
                    }

                    foreach (var d in MaintenanceRules.Prune(_state.Finishing, playing, DateTime.UtcNow))
                    {
                        _logger.LogInformation("Server Control Interface: {Device} finished; maintenance mode keeps it out now", d.Name);
                    }
                }
            }

            if (expired)
            {
                _ = NoteOffAsync(null, Guid.Empty);
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Server Control Interface: maintenance check failed");
        }
    }

    private async Task LogActivityAsync(string name, Guid userId)
    {
        try
        {
            await _activity.CreateAsync(new ActivityLog(name, "ServerControlInterface", userId)).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "Server Control Interface: couldn't add to the activity log");
        }
    }

    // What a restart brings back of the state.
    private static (bool On, string Message, DateTime? UntilUtc) Kept(MaintenanceState state) => (state.On, state.Message, state.UntilUtc);

    // Under the lock. What a restart would undo, in words, or null. While off, the message changes nothing. A write still
    // under way is told only once it takes long: most end at once.
    private (string? Text, bool Saving, DateTime? SinceUtc) Unsaved()
    {
        var now = _file.Now;
        var saved = Kept(now.Written!); // as read, at first
        var failed = now.FailedUtc is not null;
        if (saved == Kept(_state) || (!saved.On && !_state.On) || !(failed || DateTime.UtcNow - now.SavingSinceUtc >= SavingLong))
        {
            return (null, false, null);
        }

        var undone = !_state.On ? "turns it on again" : !saved.On ? "turns it off" : "brings back its message and end from before";
        var change = $"Maintenance mode is {(_state.On ? "on" : "off")}, but the change ";
        return failed
            ? (change + $"couldn't be saved: a restart {undone}. The server's log says why.", false, now.ChangedUtc)
            : (change + $"is still being saved. Jellyfin waits for that as it stops, but a crash before then, or a container stopped with too little time, {undone}.", true, now.ChangedUtc);
    }

    private MaintenanceState Copied()
    {
        lock (_lock)
        {
            return _state.Copy();
        }
    }

    private sealed record SignIns(Guid ItemId)
    {
        public HashSet<string> Tokens { get; } = [];

        public string? PlaySessionId { get; set; }
    }
}
