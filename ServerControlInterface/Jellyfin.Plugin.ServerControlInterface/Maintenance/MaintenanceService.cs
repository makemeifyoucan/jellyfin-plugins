using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Data;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Database.Implementations.Enums;
using Jellyfin.Plugin.ServerControlInterface.Sessions;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Controller.Library;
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
    private readonly ISessionManager _sessions;
    private readonly IUserManager _users;
    private readonly IActivityManager _activity;
    private readonly ILogger<MaintenanceService> _logger;
    private readonly object _lock = new();
    private readonly string _path;
    private MaintenanceState _state;
    private (bool On, string Message, DateTime? UntilUtc) _saved; // Kept() as maintenance.json holds it
    private DateTime _saveTriedUtc;
    private volatile bool _on;
    private long _refused;
    private Timer? _timer;

    public MaintenanceService(ISessionManager sessions, IUserManager users, IActivityManager activity, IApplicationPaths paths, ILogger<MaintenanceService> logger)
    {
        _sessions = sessions;
        _users = users;
        _activity = activity;
        _logger = logger;
        _path = Path.Combine(Plugin.StateFolder(paths), "maintenance.json");
        _state = JsonStateFile.Read<MaintenanceState>(_path, logger, "maintenance mode starts off") ?? new MaintenanceState();

        // A file edited by hand can hold null where the rest of the code expects a value (and Jellyfin wouldn't start
        // with this service throwing: both startup filters need it).
        _state.Finishing = new List<FinishingDevice>(); // a restart ended their playback
        _state.Message = MaintenanceRules.CleanMessage(_state.Message); // null or empty: the default, as TurnOnAsync stores it
        _state.Mode = _state.Mode == "finish" ? "finish" : "now";
        _on = _state.On;
        _saved = Kept();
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
        return Task.CompletedTask;
    }

    public void Dispose() => _timer?.Dispose();

    public void CountRefused() => Interlocked.Increment(ref _refused);

    /// <summary>Whether a request passes while maintenance mode is on: <see cref="MaintenanceRules.Passes"/>, with the devices finishing now.</summary>
    public bool Passes(bool signedIn, bool privileged, string? deviceId, Guid userId, Guid? streamItem)
    {
        lock (_lock)
        {
            return MaintenanceRules.Passes(signedIn, privileged, deviceId, userId, streamItem, _state.Finishing);
        }
    }

    public MaintenanceLine Line()
    {
        lock (_lock)
        {
            return new MaintenanceLine
            {
                On = _state.On,
                Message = _state.Message,
                Mode = _state.Mode,
                SinceUtc = _state.On ? _state.SinceUtc : null,
                By = _state.On ? _state.By : null,
                UntilUtc = _state.On ? _state.UntilUtc : null,
                Finishing = _state.Finishing.Select(f => f.Name).ToList(),
                Unsaved = Unsaved(),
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
        lock (_lock)
        {
            wasOn = _state.On;
            _state.On = true;
            _state.Message = text;
            _state.UntilUtc = untilUtc;
            if (!wasOn)
            {
                _state.Mode = finish ? "finish" : "now";
                _state.SinceUtc = now;
                _state.By = by;
                _state.Finishing = finish
                    ? viewers.Where(s => s.NowPlayingItem is not null && !string.IsNullOrEmpty(s.DeviceId)).Select(s => new FinishingDevice
                    {
                        DeviceId = s.DeviceId,
                        UserId = s.UserId,
                        ItemId = s.NowPlayingItem.Id.ToString("N"),
                        Name = $"{s.UserName} on {s.DeviceName}: {s.NowPlayingItem.Name}",
                        LastSeenUtc = now
                    }).ToList()
                    : new List<FinishingDevice>();
            }

            _on = true;
            Save();
        }

        if (!wasOn)
        {
            _logger.LogInformation("Server Control Interface: maintenance mode on, by {By} ({Mode}): only administrators can use Jellyfin", by ?? "an administrator", finish ? "finish" : "now");
            await LogActivityAsync($"Maintenance mode on, by {by ?? "an administrator"}: only administrators can use Jellyfin", byUserId).ConfigureAwait(false);

            // Not with the request's token: closing the page that asked would cancel it, and every viewer after that
            // would be skipped (telling and stopping each go on past a failure, failing at once).
            foreach (var s in viewers)
            {
                await SessionMessages.SendAsync(_sessions, s, "Maintenance", finish && s.NowPlayingItem is not null ? text + " You can finish what you're watching." : text, 20000, _logger).ConfigureAwait(false);
                if (!finish && s.NowPlayingItem is not null)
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

        return Line();
    }

    public async Task<MaintenanceLine> TurnOffAsync(string? by, Guid byUserId)
    {
        lock (_lock)
        {
            if (!_state.On)
            {
                return Line();
            }

            SwitchOff();
        }

        await NoteOffAsync(by, byUserId).ConfigureAwait(false);
        return Line();
    }

    // Under the lock.
    private void SwitchOff()
    {
        _state.On = false;
        _state.Finishing.Clear();
        _state.UntilUtc = null;
        _on = false;
        Save();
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

            lock (_lock)
            {
                // A change that couldn't be saved (a full disk, say), once it can be: each try that fails is an error in the log.
                if (Unsaved() is not null && DateTime.UtcNow - _saveTriedUtc >= TimeSpan.FromMinutes(1))
                {
                    Save();
                }
            }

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
                    SwitchOff();
                }
                else if (_state.Finishing.Count > 0)
                {
                    var playing = _sessions.Sessions.Where(s => !string.IsNullOrEmpty(s.DeviceId))
                        .GroupBy(s => s.DeviceId).ToDictionary(g => g.Key, g => g.Select(s => s.NowPlayingItem?.Id.ToString("N")).FirstOrDefault(i => i is not null));
                    var done = MaintenanceRules.Prune(_state.Finishing, playing, DateTime.UtcNow);
                    if (done.Count > 0)
                    {
                        Save();
                        foreach (var d in done)
                        {
                            _logger.LogInformation("Server Control Interface: {Device} finished; maintenance mode keeps it out now", d.Name);
                        }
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
    private (bool On, string Message, DateTime? UntilUtc) Kept() => (_state.On, _state.Message, _state.UntilUtc);

    // Under the lock, as Save is. What a restart would undo, in words, or null. While off, the message changes nothing.
    private string? Unsaved()
    {
        if (_saved == Kept() || (!_saved.On && !_state.On))
        {
            return null;
        }

        var undone = !_state.On ? "turns it on again" : !_saved.On ? "turns it off" : "brings back its message and end from before";
        return $"Maintenance mode is {(_state.On ? "on" : "off")}, but the change couldn't be saved: a restart {undone}. The server's log says why.";
    }

    private void Save()
    {
        _saveTriedUtc = DateTime.UtcNow;
        if (JsonStateFile.Write(_path, _state, _logger))
        {
            _saved = Kept();
        }
    }
}
