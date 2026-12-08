using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Data;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Database.Implementations.Enums;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Activity;
using MediaBrowser.Model.Session;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.ServerControlInterface.Maintenance;

/// <summary>Maintenance mode as the pages see it.</summary>
public sealed class MaintenanceLine
{
    public bool On { get; set; }

    public string Message { get; set; } = string.Empty;

    public string Mode { get; set; } = "now";

    public DateTime? SinceUtc { get; set; }

    public string? By { get; set; }

    public DateTime? UntilUtc { get; set; }

    /// <summary>Gets or sets the devices still finishing what they played, in words.</summary>
    public List<string> Finishing { get; set; } = new();

    /// <summary>Gets or sets how many requests it refused since this start of the server.</summary>
    public long Refused { get; set; }
}

/// <summary>What anyone may know: whether it is on, the message, and until when.</summary>
public sealed class PublicMaintenanceLine
{
    public bool On { get; set; }

    public string? Message { get; set; }

    public DateTime? UntilUtc { get; set; }
}

/// <summary>
/// Maintenance mode: while on, only administrators can use Jellyfin. It keeps the state in maintenance.json (so it
/// stays on through a restart), tells viewers and stops their playback when it comes on, follows the devices let
/// finish, and turns itself off at the time given. The refusing is done by <see cref="MaintenanceStartupFilter"/>.
/// </summary>
public sealed class MaintenanceService : IHostedService, IDisposable
{
    private static readonly JsonSerializerOptions Json = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    private readonly ISessionManager _sessions;
    private readonly IUserManager _users;
    private readonly IActivityManager _activity;
    private readonly ILogger<MaintenanceService> _logger;
    private readonly object _lock = new();
    private readonly string _path;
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
        var dir = Path.Combine(paths.PluginConfigurationsPath, "ServerControlInterface");
        _path = Path.Combine(dir, "maintenance.json");
        _state = Read() ?? new MaintenanceState();

        // A file edited by hand can hold null where the rest of the code expects a value (and Jellyfin wouldn't start
        // with this service throwing: both startup filters need it).
        _state.Finishing = new List<FinishingDevice>(); // a restart ended their playback
        _state.Message ??= string.Empty;
        _state.Mode = _state.Mode == "finish" ? "finish" : "now";
        _on = _state.On;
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
            _logger.LogInformation("Server Control Interface: maintenance mode is on (since {Since}, by {By}): only administrators can use Jellyfin", _state.SinceUtc, _state.By);
        }

        _timer = new Timer(_ => Tick(), null, TimeSpan.FromSeconds(5), TimeSpan.FromSeconds(5));
        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken)
    {
        _timer?.Change(Timeout.Infinite, Timeout.Infinite);
        return Task.CompletedTask;
    }

    public void Dispose() => _timer?.Dispose();

    // A tick queued as the server shuts down can find the timer disposed: it is stopped then anyway.
    private void StopTimer()
    {
        try
        {
            _timer?.Change(Timeout.Infinite, Timeout.Infinite);
        }
        catch (ObjectDisposedException)
        {
        }
    }

    public void CountRefused() => Interlocked.Increment(ref _refused);

    /// <summary>Whether a request passes while maintenance mode is on: <see cref="MaintenanceRules.Passes"/>, with the devices finishing now.</summary>
    public bool Passes(bool signedIn, bool privileged, string? deviceId)
    {
        lock (_lock)
        {
            return MaintenanceRules.Passes(signedIn, privileged, deviceId, _state.Finishing);
        }
    }

    public MaintenanceLine Line()
    {
        lock (_lock)
        {
            return new MaintenanceLine
            {
                On = _state.On,
                Message = string.IsNullOrEmpty(_state.Message) ? MaintenanceRules.DefaultMessage : _state.Message,
                Mode = _state.Mode,
                SinceUtc = _state.On ? _state.SinceUtc : null,
                By = _state.On ? _state.By : null,
                UntilUtc = _state.On ? _state.UntilUtc : null,
                Finishing = _state.Finishing.Select(f => f.Name).ToList(),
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
        var viewers = _sessions.Sessions.Where(s => s.IsActive && !IsAdministrator(s.UserId == Guid.Empty ? null : _users.GetUserById(s.UserId))).ToList();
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
            _logger.LogInformation("Server Control Interface: maintenance mode on, by {By} ({Mode}): only administrators can use Jellyfin", by, finish ? "finish" : "now");
            await LogActivityAsync($"Maintenance mode on, by {by ?? "an administrator"}: only administrators can use Jellyfin", byUserId).ConfigureAwait(false);

            // Not with the request's token: closing the page that asked would cancel it, and every viewer after that
            // would be skipped (telling and stopping each go on past a failure, failing at once).
            foreach (var s in viewers)
            {
                await TellAsync(s, finish && s.NowPlayingItem is not null ? text + " You can finish what you're watching." : text).ConfigureAwait(false);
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

            _state.On = false;
            _state.Finishing.Clear();
            _state.UntilUtc = null;
            _on = false;
            Save();
        }

        _logger.LogInformation("Server Control Interface: maintenance mode off, {By}", by is null ? "by itself, at the time given" : "by " + by);
        await LogActivityAsync(by is null ? "Maintenance mode off, at the time given" : $"Maintenance mode off, by {by}", byUserId).ConfigureAwait(false);
        return Line();
    }

    private void Tick()
    {
        try
        {
            if (Plugin.StandsAside)
            {
                // Started before the copies could be told apart (see the remarks on Plugin): stop for good.
                StopTimer();
                return;
            }

            if (!_on)
            {
                return;
            }

            bool expired;
            lock (_lock)
            {
                expired = MaintenanceRules.Expired(_state, DateTime.UtcNow);
                if (!expired && _state.Finishing.Count > 0)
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
                _ = TurnOffAsync(null, Guid.Empty);
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Server Control Interface: maintenance check failed");
        }
    }

    private async Task TellAsync(SessionInfo s, string text)
    {
        try
        {
            await _sessions.SendMessageCommand(null, s.Id, new MessageCommand { Header = "Maintenance", Text = text, TimeoutMs = 20000 }, CancellationToken.None).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "Server Control Interface: couldn't tell {Device} about maintenance", s.DeviceName);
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

    private MaintenanceState? Read()
    {
        try
        {
            return File.Exists(_path) ? JsonSerializer.Deserialize<MaintenanceState>(File.ReadAllText(_path), Json) : null;
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Server Control Interface: couldn't read {Path}; maintenance mode starts off", _path);
            return null;
        }
    }

    private void Save()
    {
        try
        {
            AtomicFile.Write(_path, JsonSerializer.SerializeToUtf8Bytes(_state, Json));
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Server Control Interface: couldn't save {Path}", _path);
        }
    }
}
