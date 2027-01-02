using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.ServerControlInterface.Sessions;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Controller;
using MediaBrowser.Controller.LiveTv;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Tasks;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.ServerControlInterface.Restart;

/// <summary>
/// One per server start. Gives the start its own id (so a page can tell a restarted server from one that never went
/// down), records each stop and start in the history, keeps a scheduled restart, and restarts the server.
/// </summary>
public sealed class RestartService : IHostedService, IDisposable
{
    private static readonly TimeSpan Tick = TimeSpan.FromSeconds(1);

    private readonly ISystemManager _system;
    private readonly IServerApplicationHost _host;
    private readonly ISessionManager _sessions;
    private readonly ITaskManager _tasks;
    private readonly IPluginManager _plugins;
    private readonly IHostApplicationLifetime _lifetime;
    private readonly IRecordingsManager _recordings;
    private readonly ILiveTvService? _recorder; // Jellyfin's own (12.4's DefaultLiveTvService.cs:32): another's records without Jellyfin
    private readonly ILogger<RestartService> _logger;
    private volatile Task _stopNoted = Task.CompletedTask; // the write of the stop's record
    private readonly object _lock = new();
    private Timer? _timer;
    private DateTime _lastPlanCheck;
    private RestartPlan? _plan;
    private StopRecord? _asked; // set once its call is made: until then a stop is someone else's (sci-bug-restart-skip-asked)
    private RestartEntry? _unnoted;
    private bool _restarting;
    private bool _stopping;
    private int _readyTaken;

    public RestartService(
        ISystemManager system,
        IServerApplicationHost host,
        ISessionManager sessions,
        ITaskManager tasks,
        IPluginManager plugins,
        IApplicationPaths paths,
        IHostApplicationLifetime lifetime,
        IEnumerable<ILiveTvService> liveTv,
        IRecordingsManager recordings,
        ILogger<RestartService> logger)
    {
        _system = system;
        _host = host;
        _sessions = sessions;
        _tasks = tasks;
        _plugins = plugins;
        _lifetime = lifetime;
        _recordings = recordings;
        _recorder = liveTv.FirstOrDefault(s => s.Name == "Emby");
        _logger = logger;
        History = new RestartHistory(Plugin.StateFolder(paths), logger);
    }

    /// <summary>Gets this start's id: a new one each time the server starts, in-process restarts included.</summary>
    public string BootId { get; } = Guid.NewGuid().ToString("N");

    public DateTime StartedUtc { get; } = DateTime.UtcNow;

    /// <summary>Gets when this start finished (Jellyfin answered requests again), or null while it is starting.</summary>
    public DateTime? ReadyUtc { get; private set; }

    public RestartHistory History { get; }

    /// <summary>Gets or sets how long a check may take for what it read to count as nobody watching. Set by tests alone.</summary>
    public TimeSpan CheckWithin { get; set; } = RestartPlan.CheckEvery;

    /// <summary>Gets the scheduled restart, one that was missed included (<see cref="RestartPlan.Missed"/>), or null.</summary>
    public RestartPlan? Plan
    {
        get
        {
            lock (_lock)
            {
                return _plan;
            }
        }
    }

    /// <summary>Gets a value indicating whether Jellyfin restarts or stops: a plan is gone then, and none is taken.</summary>
    public bool IsRestarting
    {
        get
        {
            lock (_lock)
            {
                return _restarting;
            }
        }
    }

    /// <summary>Gets a value indicating whether the server runs in a container (Docker, Podman), where a shutdown is often followed by a fresh start.</summary>
    public static bool InContainer =>
        string.Equals(Environment.GetEnvironmentVariable("DOTNET_RUNNING_IN_CONTAINER"), "true", StringComparison.OrdinalIgnoreCase)
        || File.Exists("/.dockerenv") || File.Exists("/run/.containerenv");

    public Task StartAsync(CancellationToken cancellationToken)
    {
        if (Plugin.StandsAside)
        {
            return Task.CompletedTask; // another copy of the plugin runs (see the remarks on Plugin): it keeps the history and the plan
        }

        _lifetime.ApplicationStopping.Register(OnStopping);
        _timer = new Timer(_ => OnTick(), null, Tick, Tick);
        return Task.CompletedTask;
    }

    public async Task StopAsync(CancellationToken cancellationToken)
    {
        Timers.Stop(_timer);

        // No longer than Jellyfin waits for its services: a drive may not answer.
        await _stopNoted.WaitAsync(cancellationToken).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
    }

    public void Dispose()
    {
        _timer?.Dispose();
    }

    /// <summary>
    /// Restarts the server in a moment (after the answer to the request that asked has gone out); false, restarting
    /// nothing more, once Jellyfin restarts or stops.
    /// </summary>
    public bool RestartSoon(string? by, string how) => StopSoon(by, how, shutdown: false);

    /// <summary>
    /// Shuts the server down in a moment (after the answer to the request that asked has gone out); false, stopping
    /// nothing, once Jellyfin restarts or stops.
    /// </summary>
    public bool ShutdownSoon(string? by) => StopSoon(by, "now", shutdown: true);

    private bool StopSoon(string? by, string how, bool shutdown)
    {
        lock (_lock)
        {
            if (!TakeRestart())
            {
                return false;
            }
        }

        BeginRestart(by, how, shutdown);
        return true;
    }

    // Under the lock: the first to ask restarts (or shuts down), and the plan is done with.
    private bool TakeRestart()
    {
        if (_restarting)
        {
            return false;
        }

        _restarting = true;
        _plan = null;
        return true;
    }

    private void BeginRestart(string? by, string how, bool shutdown = false)
    {
        _logger.LogInformation("Server Control Interface: {What} ({How}, asked by {By})", shutdown ? "shutting down" : "restarting", how, by ?? "an administrator"); // null: an API key
        _ = Task.Run(async () =>
        {
            await Task.Delay(500).ConfigureAwait(false);
            lock (_lock)
            {
                if (_stopping || _host.ShouldRestart)
                {
                    // A stop under way is left as it is: ours would undo it, as the last to set ShouldRestart decides
                    // (SystemManager.cs v12.4:131-139, read at Program.cs:267). Seen: Jellyfin stopping, or set to
                    // restart (a backup restore sets it 500 ms before it stops: BackupService.cs v12.4:75-84). Not
                    // seen: Jellyfin's own Restart or Shutdown in its first 100 ms, before it sets either (the plan's
                    // accepted window, sci-idea-shutdown-dialog).
                    return;
                }

                _asked = new StopRecord { By = by, How = how }; // its Kind is written as it stops
            }

            if (shutdown)
            {
                _system.Shutdown();
            }
            else
            {
                _system.Restart();
            }
        });
    }

    /// <summary>
    /// Puts the plan in place of any other; false, with no plan, once Jellyfin restarts or stops. With <paramref
    /// name="replaces"/> (a plan's id, or empty for none), only in place of that one, or of one that was missed (it restarts
    /// nothing any more): another there stays, and it answers false.
    /// </summary>
    public bool Schedule(RestartPlan plan, string? replaces = null)
    {
        lock (_lock)
        {
            if (_restarting || (replaces is not null && _plan is { Missed: false } && _plan.Id != replaces))
            {
                return false; // restarting: its first check would warn of a restart while the server restarts
            }

            _plan = plan;
            _lastPlanCheck = DateTime.MinValue; // its first warning goes out at the next tick
        }

        _logger.LogInformation("Server Control Interface: restart scheduled ({Mode}, {At}, by {By})", plan.Mode, plan.AtUtc, plan.By ?? "an administrator");
        return true;
    }

    /// <summary>
    /// Cancels the scheduled restart, or dismisses one that was missed; false when there is none. With
    /// <paramref name="id"/>, only that plan (<see cref="RestartPlan.Id"/>): another one, scheduled since it was shown,
    /// stays, and it answers false.
    /// </summary>
    public bool Cancel(string? id = null)
    {
        lock (_lock)
        {
            if (_plan is null || (id is not null && _plan.Id != id))
            {
                return false;
            }

            _plan = null;
            return true;
        }
    }

    /// <summary>What is happening on the server, for the Restart dialog and the settings page.</summary>
    public ServerSnapshot Snapshot()
    {
        // A list that can't be read for now (an install changing it) shows no plugins until the next look.
        var plugins = Plugin.Installed(_plugins) ?? Array.Empty<LocalPlugin>();
        return new ServerSnapshot
        {
            BootId = BootId,
            StartedUtc = StartedUtc,
            ReadyUtc = ReadyUtc,
            InContainer = InContainer,
            PendingRestart = _host.HasPendingRestart,
            WaitingPlugins = plugins.Where(p => PluginLine.IsWaiting(p)).Select(PluginLine.From).ToList(),
            FailedPlugins = plugins.Where(p => PluginLine.IsFailed(p.Manifest.Status)).Select(PluginLine.From).ToList(),
            Streams = Playing().Select(s => new StreamLine
            {
                User = s.UserName,
                Device = s.DeviceName,
                Client = s.Client,
                Title = Title(s),
                Paused = s.PlayState?.IsPaused == true,
                Transcoding = SessionsService.Conversion(s.TranscodingInfo) is not null
            }).ToList(),
            Tasks = Running(),
            Plan = PlanLine.From(Plan),
            TypicalSeconds = History.TypicalSeconds,
            History = History.Entries.Reverse().Take(10).Select(HistoryLine.From).ToList(),
            CountdownMinutes = Math.Clamp(Plugin.Config.CountdownMinutes, 1, 1440),
            ViewerMessage = Plugin.Config.ViewerMessage ?? string.Empty
        };
    }

    private static string? Title(SessionInfo s)
    {
        var item = s.NowPlayingItem;
        if (item is null)
        {
            return null;
        }

        return string.IsNullOrEmpty(item.SeriesName) ? item.Name : item.SeriesName + " · " + item.Name;
    }

    private IEnumerable<SessionInfo> Playing() => _sessions.Sessions.Where(s => s.NowPlayingItem is not null);

    // The scheduled tasks running, and Jellyfin's own Live TV recordings under way: a restart cuts those off
    // (12.4's RecordingsManager.cs:437-440), and Jellyfin has them neither as a task nor as a stream.
    private List<TaskLine> Running()
    {
        var running = _tasks.ScheduledTasks.Where(t => t.State == TaskState.Running)
            .Select(t => new TaskLine { Name = t.Name, Progress = t.CurrentProgress }).ToList();
        if (_recorder is not null)
        {
            // Not a wait: it answers from memory (12.4's DefaultLiveTvService.cs:392-403). Not by a timer's status, which is
            // saved: one cut off by a crash still says it is recorded, for as long as Jellyfin can't take it up again.
            running.AddRange(_recorder.GetTimersAsync(CancellationToken.None).GetAwaiter().GetResult()
                .Where(t => _recordings.GetActiveRecordingPath(t.Id) is not null).Select(t => new TaskLine { Name = "Recording " + t.Name }));
        }

        return running;
    }

    private void OnTick()
    {
        try
        {
            if (Plugin.StandsAside)
            {
                // Started before the copies could be told apart (see the remarks on Plugin): stop for good.
                Timers.Stop(_timer);
                return;
            }

            // Once: the timer's checks overlap when one runs past the next (the first, slow on its disk), and a second
            // OnReady would find the stop record taken and note a crash besides the restart.
            if (ReadyUtc is null && _host.CoreStartupHasCompleted && Interlocked.Exchange(ref _readyTaken, 1) == 0)
            {
                OnReady();
            }

            NoteStart();

            var now = DateTime.UtcNow;
            RestartPlan? plan;
            lock (_lock)
            {
                plan = _plan;
                if (plan is null || plan.Missed || ReadyUtc is null || now - _lastPlanCheck < RestartPlan.CheckEvery)
                {
                    return;
                }

                _lastPlanCheck = now;
            }

            // Jellyfin's lists read outside the lock, then the step decided and taken in one turn of it: a Cancel or a new
            // plan that lands while they are read leaves nothing to do from this one, and a Cancel after it finds the
            // restart under way (or the warning on its way). Read only for a plan that waits for them: the computer can sleep
            // through a read, and a plan with a time would then go by one long past. One that waits for them takes a check
            // that took long as one that found someone: what it read may be as old.
            var idle = plan.Mode == PlanMode.Idle;
            var anyonePlaying = idle && Playing().Any();
            var taskRunning = idle && Running().Count > 0;
            var how = plan.Mode.ToString().ToLowerInvariant();
            PlanStep step;
            lock (_lock)
            {
                if (!ReferenceEquals(_plan, plan))
                {
                    return;
                }

                step = plan.Next(now, anyonePlaying || DateTime.UtcNow - now > CheckWithin, taskRunning);
                if (step == PlanStep.Restart && !TakeRestart())
                {
                    return;
                }
            }

            if (step == PlanStep.Warn && plan.AtUtc is { } at)
            {
                _ = WarnAsync(plan, $"Jellyfin restarts {RestartPlan.MinutesLeft(now, at)}. {plan.Message}".Trim());
            }
            else if (step == PlanStep.Restart)
            {
                BeginRestart(plan.By, how);
            }
            else if (step == PlanStep.Missed)
            {
                _logger.LogWarning("Server Control Interface: the restart set for {At} didn't happen: the server slept, or its clock was changed, and that time has passed", plan.AtUtc);
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Server Control Interface: check failed");
        }
    }

    // Ready at once (Ping, the plan's checks, the start's ready time): only the history entry waits on the plugin list.
    private void OnReady()
    {
        ReadyUtc = DateTime.UtcNow;
        var stop = History.TakeStopping();
        if (stop is null && !History.Existed)
        {
            // The plugin's first start on this server: nothing of its own to compare with.
            History.Add(new RestartEntry { StartedUtc = StartedUtc, ReadyUtc = ReadyUtc.Value, Kind = "first" });
            return;
        }

        Volatile.Write(ref _unnoted, new RestartEntry
        {
            StoppedUtc = stop?.AtUtc,
            StartedUtc = StartedUtc,
            ReadyUtc = ReadyUtc.Value,
            Kind = stop?.Kind ?? "unexpected",
            By = stop?.By,
            How = stop?.How
        });
    }

    // Not until Jellyfin's plugin list can be read: noted while an install changes it, the start would keep "no plugin
    // failed" in the history for good. Until then each tick tries again.
    private void NoteStart()
    {
        if (Volatile.Read(ref _unnoted) is null || Plugin.Installed(_plugins) is not { } plugins || Interlocked.Exchange(ref _unnoted, null) is not { } entry)
        {
            return;
        }

        entry.FailedPlugins = plugins.Where(p => PluginLine.IsFailed(p.Manifest.Status)).Select(p => p.Name + " " + p.Version).ToList();
        History.Add(entry);
    }

    private void OnStopping()
    {
        try
        {
            if (Plugin.StandsAside)
            {
                return;
            }

            StopRecord record;
            lock (_lock)
            {
                // However Jellyfin stops (its own Restart or Shutdown, an update, docker stop), the host stops
                // Kestrel, waiting up to 30 s for its requests, before StopAsync stops the timer (plugins' services
                // are registered before Kestrel's, so stop after it: Jellyfin.Server/Program.cs:180-181). A tick
                // meanwhile would take a due restart (a shutdown made a restart) or warn viewers. Taken, as a restart
                // asked here takes it.
                _restarting = true;
                _stopping = true;
                _plan = null;
                // The asker's only once its call is made: a stop that comes first (Jellyfin's own, within the 500 ms
                // before it) is written as nobody's here.
                record = _asked ?? new StopRecord();
            }

            record.AtUtc = DateTime.UtcNow;
            record.Kind = _host.ShouldRestart ? "restart" : "shutdown";
            _stopNoted = Task.Run(() => History.WriteStopping(record)); // StopAsync waits for it
        }
        catch (Exception ex)
        {
            // The restart report then says "unexpected": better than a stop that fails.
            _logger.LogError(ex, "Server Control Interface: couldn't note the stop");
        }
    }

    private async Task WarnAsync(RestartPlan plan, string text)
    {
        foreach (var session in SessionMessages.Active(_sessions))
        {
            await SessionMessages.SendAsync(_sessions, session, "Restart", text, 15000, _logger).ConfigureAwait(false);
        }

        _logger.LogInformation("Server Control Interface: warned viewers ({Mode}): {Text}", plan.Mode, text);
    }
}
