using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Data.Events;
using Jellyfin.Plugin.ServerControlInterface.Logs;
using Jellyfin.Plugin.ServerControlInterface.Maintenance;
using Jellyfin.Plugin.ServerControlInterface.Restart;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Configuration;
using MediaBrowser.Controller.MediaEncoding;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.System;
using MediaBrowser.Model.Tasks;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.ServerControlInterface.Health;

/// <summary>
/// Checks the server: disks, library folders, plugins, scheduled tasks, ffmpeg, crashes and the log's errors. With the
/// health alerts on, it also checks the quick parts (all but the log) every few minutes, and keeps what it found for the
/// dashboard's pages to tell administrators (<see cref="Alerts"/>, in /Status).
/// </summary>
public sealed class HealthService : IHostedService, IDisposable
{
    /// <summary>The longest the storage check waits: a share that doesn't answer would otherwise hold the page.</summary>
    public static readonly TimeSpan StorageWait = TimeSpan.FromSeconds(10);

    /// <summary>
    /// How long the storage check may hear nothing. Jellyfin measures every folder in one call (12.4's SystemManager.cs:86-110), and
    /// a disk that sleeps can take ten seconds to wake, one after the other.
    /// </summary>
    private static readonly TimeSpan StorageSilence = TimeSpan.FromMinutes(1);

    /// <summary>
    /// Gets or sets the longest a look waits for the log to be read: enough for <see cref="LogTotalBytes"/> at about half a
    /// megabyte a second. On a slower drive the read goes on, for a later look; one that doesn't answer is given up on
    /// before (<see cref="DriveReads.Silence"/>). Set by tests alone.
    /// </summary>
    public TimeSpan LogWait { get; set; } = TimeSpan.FromSeconds(30);

    /// <summary>How long a log read too late for the look that began it is kept for the next one.</summary>
    public static readonly TimeSpan LogKept = TimeSpan.FromMinutes(5);

    /// <summary>The most of each log file read, from its end.</summary>
    public const int LogTailBytes = 4 * 1024 * 1024;

    /// <summary>The most read of all of them together, the newest first.</summary>
    public const int LogTotalBytes = 4 * LogTailBytes;

    /// <summary>How often the alerts' check runs; the first is a minute after Jellyfin starts.</summary>
    public static readonly TimeSpan AlertsEvery = TimeSpan.FromMinutes(5);

    // The start of the keys of the findings a check can leave out (Publish).
    private const string DiskKey = "disk:";
    private const string MissingKey = "missing:";
    private const string PluginKey = "plugin:";
    private const string Earlier = " (From an earlier check.)";

    private readonly ISystemManager _system;
    private readonly IServerApplicationHost _host;
    private readonly IPluginManager _plugins;
    private readonly ITaskManager _tasks;
    private readonly IMediaEncoder _encoder;
    private readonly IServerConfigurationManager _config;
    private readonly IApplicationPaths _paths;
    private readonly RestartService _restart;
    private readonly MaintenanceService _maintenance;
    private readonly DriveReads _drives;
    private readonly ILogger<HealthService> _logger;
    private readonly string _failingPath;
    private readonly Dictionary<string, DateTime> _failingSince; // by task id (HealthRules.FailedTasks); its own lock
    private readonly Dictionary<string, DateTime> _unchecked; // those not looked at yet in this start: until when their runs were followed
    private bool _failingUnsaved; // not in its file yet: the next check tries again
    private readonly object _failingSaving = new(); // a write's turn: taken before the _failingSince lock, never under it
    private readonly object _readLock = new();
    private Task<List<FolderLine>>? _storage; // the last storage check, shared by the looks that overlap it
    private Task<LogRead>? _log; // the last read of the log no look has had yet, shared so too
    private volatile List<AlertLine>? _alerts; // none until the first check: a device takes a list as complete
    private int _watching; // 1 while the alerts' check runs
    private Timer? _timer;

    public HealthService(
        ISystemManager system,
        IServerApplicationHost host,
        IPluginManager plugins,
        ITaskManager tasks,
        IMediaEncoder encoder,
        IServerConfigurationManager config,
        IApplicationPaths paths,
        RestartService restart,
        MaintenanceService maintenance,
        DriveReads drives,
        ILogger<HealthService> logger)
    {
        _system = system;
        _host = host;
        _plugins = plugins;
        _tasks = tasks;
        _encoder = encoder;
        _config = config;
        _paths = paths;
        _restart = restart;
        _maintenance = maintenance;
        _drives = drives;
        _logger = logger;
        // Kept through a restart: Jellyfin has only a task's last run, so a dismissed alert would come back as a new one.
        _failingPath = Path.Combine(Plugin.StateFolder(paths), "failing-tasks.json");
        var failing = JsonStateFile.Read<Dictionary<string, FailingTask>>(_failingPath, logger, "each failing task is told again") ?? new();
        _failingSince = failing.ToDictionary(t => t.Key, t => t.Value.SinceUtc);
        _unchecked = failing.ToDictionary(t => t.Key, t => t.Value.FollowedUntilUtc);
    }

    /// <summary>
    /// Gets what the last check found to tell administrators about: its findings with a key, worst first; null until the
    /// first check, and once a tick or a check finds the alerts off. The alerts' check and a look at the health page
    /// both set it, so the page and the dashboard's card agree. A part a check couldn't reach keeps the last check's
    /// alerts, so the card still tells them, and a device keeps a dismissed key while the list holds it, and forgets it
    /// after a day without it (<see cref="Publish"/>).
    /// </summary>
    public List<AlertLine>? Alerts => _alerts;

    public Task StartAsync(CancellationToken cancellationToken)
    {
        if (!Plugin.StandsAside) // another copy runs (see the remarks on Plugin): it checks
        {
            _tasks.TaskExecuting += OnTaskExecuting;
            _tasks.TaskCompleted += OnTaskCompleted;
            _timer = new Timer(_ => _ = WatchAsync(), null, TimeSpan.FromMinutes(1), AlertsEvery);
        }

        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken)
    {
        _tasks.TaskExecuting -= OnTaskExecuting;
        _tasks.TaskCompleted -= OnTaskCompleted;
        Timers.Stop(_timer);
        bool failing;
        lock (_failingSince)
        {
            failing = _failingSince.Count > 0;
        }

        if (failing && !Plugin.StandsAside)
        {
            SaveFailing(true);
        }

        return Task.CompletedTask;
    }

    public void Dispose() => _timer?.Dispose();

    /// <summary>
    /// The alerts' check: the quick parts, one check at a time; none while the alerts are off, or before Jellyfin has
    /// finished starting.
    /// </summary>
    public async Task WatchAsync()
    {
        if (Plugin.StandsAside)
        {
            Timers.Stop(_timer); // started before the copies could be told apart (see the remarks on Plugin)
            return;
        }

        if (!Plugin.Config.HealthAlerts)
        {
            _alerts = null; // turned on again after this, nothing from before is sent until the next check
            return;
        }

        // Jellyfin starts its hosted services, this one's timer among them, before it adds its scheduled tasks and finds
        // ffmpeg (Jellyfin.Server/Program.cs:235 and 253, ApplicationHost.cs:424-438): a check before then would say
        // ffmpeg is missing and leave the tasks out. (The page can't ask before then: Jellyfin answers 503 itself, 12.4's
        // ServerStartupMessageMiddleware.cs:38-46.)
        if (!_host.CoreStartupHasCompleted || Interlocked.Exchange(ref _watching, 1) == 1)
        {
            return;
        }

        try
        {
            await CheckAsync(false).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "Server Control Interface: the health alerts' check failed");
        }
        finally
        {
            Volatile.Write(ref _watching, 0);
        }
    }

    /// <summary>The words for a number of bytes: "812 MB", "4.2 GB", "1.8 TB".</summary>
    public static string Size(long bytes)
    {
        if (bytes >= 1024 * HealthRules.GB)
        {
            return (bytes / (1024.0 * HealthRules.GB)).ToString("0.0", System.Globalization.CultureInfo.InvariantCulture) + " TB";
        }

        return bytes >= HealthRules.GB
            ? (bytes / (double)HealthRules.GB).ToString("0.0", System.Globalization.CultureInfo.InvariantCulture) + " GB"
            : (bytes / (1024.0 * 1024)).ToString("0", System.Globalization.CultureInfo.InvariantCulture) + " MB";
    }

    /// <summary>The findings from what was checked, worst first. Pure, for tests.</summary>
    public static List<Finding> Findings(HealthReport r, IReadOnlyList<(string Name, string Version, PluginStatus Status)>? plugins, bool pendingRestart)
        => StorageFindings(r).Concat(PluginFindings(plugins, pendingRestart)).Concat(ServerFindings(r)).OrderByDescending(x => x.Level).ToList();

    private static IEnumerable<Finding> StorageFindings(HealthReport r)
    {
        foreach (var d in r.Disks.Where(d => d.Level != Level.Ok))
        {
            var names = string.Join(", ", d.Folders.Select(x => x.Label).Distinct());
            yield return new Finding
            {
                Level = d.Level,
                Area = "Storage",
                Key = $"{DiskKey}{d.Id}:{d.Level}", // not its free space, which changes all the time
                Text = $"The disk with {names} has {Size(d.FreeBytes)} free" + (d.TotalBytes > 0 ? $" of {Size(d.TotalBytes)}." : ".") +
                    (d.Folders.Any(x => x.Label == "Transcodes") ? " Converting needs room there, or playback stops." : string.Empty)
            };
        }

        foreach (var m in r.Missing)
        {
            yield return new Finding
            {
                Level = Level.Error,
                Area = m.Server ? "Storage" : "Libraries",
                Key = $"{MissingKey}{m.Label}:{m.Path}",
                Text = $"{m.Label}: {m.Path} isn't there." + (m.Server ? string.Empty : " Is the drive or share mounted (in Docker, the volume)? Until it is, the library looks empty.")
            };
        }

        if (r.StorageTimedOut)
        {
            yield return new Finding { Level = Level.Warning, Area = "Storage", Key = "storage:slow", Text = "The disks and library folders weren't checked: a drive or share is slow, or isn't answering." };
        }

        if (r.StorageError is { } error)
        {
            yield return new Finding { Level = Level.Warning, Area = "Storage", Key = "storage:failed", Text = $"The storage check failed ({error}): the disks and library folders weren't checked." };
        }
    }

    private static IEnumerable<Finding> PluginFindings(IReadOnlyList<(string Name, string Version, PluginStatus Status)>? plugins, bool pendingRestart)
    {
        if (plugins is null)
        {
            yield return new Finding { Level = Level.Warning, Area = "Plugins", Text = "Jellyfin was changing its plugins as they were read: they weren't checked. Check again." };
            plugins = [];
        }

        foreach (var p in plugins)
        {
            if (PluginLine.IsFailed(p.Status))
            {
                yield return new Finding
                {
                    Level = Level.Error,
                    Area = "Plugins",
                    Key = $"{PluginKey}{p.Name}:{p.Version}:{p.Status}",
                    Text = $"{p.Name} {p.Version} " + (p.Status == PluginStatus.NotSupported ? "isn't made for this Jellyfin version." : "failed to load.") + " Dashboard › Plugins shows it."
                };
            }
            else if (PluginLine.IsWaiting(p.Status))
            {
                yield return new Finding { Level = Level.Warning, Area = "Plugins", Text = $"{p.Name} {p.Version} waits for a restart" + (p.Status == PluginStatus.Deleted ? " to be removed." : ": it was installed, updated, or turned on or off.") };
            }
        }

        if (pendingRestart && !plugins.Any(p => PluginLine.IsWaiting(p.Status)))
        {
            yield return new Finding { Level = Level.Warning, Area = "Restarts", Text = "Jellyfin needs a restart to apply changes." };
        }
    }

    // Tasks, ffmpeg, unclean starts, maintenance mode and the log.
    private static IEnumerable<Finding> ServerFindings(HealthReport r)
    {
        foreach (var t in r.FailedTasks)
        {
            yield return new Finding { Level = Level.Warning, Area = "Tasks", Key = TaskKey(t.Name, t.FailingSinceUtc), Text = $"The scheduled task \"{t.Name}\" failed the last time it ran." };
        }

        foreach (var t in r.UnreadTasks)
        {
            // One known to have failed keeps that alert, so it isn't told anew once it can be read.
            yield return new Finding { Level = Level.Warning, Area = "Tasks", Key = t.FailingSinceUtc is { } failing ? TaskKey(t.Name, failing) : null, Text = $"Couldn't read whether the scheduled task \"{t.Name}\" failed the last time it ran. The server's log says why." };
        }

        if (string.IsNullOrEmpty(r.FfmpegPath))
        {
            yield return new Finding { Level = Level.Error, Area = "Transcoding", Key = "ffmpeg", Text = "ffmpeg wasn't found: videos that need converting won't play, and no thumbnails are made." };
        }

        if (r.UncleanStarts > 0)
        {
            yield return new Finding
            {
                Level = Level.Warning,
                Area = "Restarts",
                Key = $"unclean:{r.LastUncleanStartUtc?.Ticks}", // a new one, not the count, which old ones leave
                Text = (r.UncleanStarts == 1 ? "Jellyfin started once" : $"Jellyfin started {r.UncleanStarts} times") +
                    " without stopping cleanly in the last 30 days: a crash, a power cut, or the container being killed."
            };
        }

        if (r.MaintenanceSinceUtc is { } since)
        {
            yield return new Finding
            {
                Level = Level.Warning,
                Area = "Maintenance",
                Text = "Maintenance mode is on" + (r.CheckedUtc - since >= TimeSpan.FromHours(12) ? $" for {(int)(r.CheckedUtc - since).TotalHours} hours" : string.Empty) +
                    ": only administrators can use Jellyfin. Dashboard › Server Control Interface turns it off."
            };
        }

        if (r.MaintenanceUnsaved is { } unsaved)
        {
            // Two alerts: one that is dismissed while the save is under way still tells when it then fails.
            yield return new Finding { Level = r.MaintenanceSaving ? Level.Warning : Level.Error, Area = "Maintenance", Key = $"maintenance:{(r.MaintenanceSaving ? "saving" : "unsaved")}:{r.MaintenanceSinceUtc?.Ticks}", Text = unsaved };
        }

        if (r.LogTimedOut)
        {
            yield return new Finding
            {
                Level = Level.Warning,
                Area = "Log",
                Text = r.LogSlow ? "The server's log is still being read: the drive or share it is on is slow. Check again in a minute."
                    : "The server's log wasn't read: the drive or share it is on isn't answering."
            };
        }

        var fatal = r.LogFatal;
        if (fatal > 0)
        {
            yield return new Finding { Level = Level.Error, Area = "Log", Text = fatal == 1 ? "Found a fatal error in the log's last 24 hours." : $"Found {fatal} fatal errors in the log's last 24 hours." };
        }
    }

    /// <summary>
    /// The alerts to tell: the findings with a key, worst first, and from the last check's alerts those of a part this one
    /// couldn't check (the storage, when a drive or share didn't answer or the check failed; the plugins, when their list
    /// couldn't be read), said to be from an earlier check. A device would otherwise take them as gone. Pure, for tests.
    /// </summary>
    public static List<AlertLine> Publish(IEnumerable<Finding> findings, List<AlertLine>? last, bool storageUnchecked, bool pluginsUnchecked)
    {
        bool Unchecked(AlertLine a) => (storageUnchecked && (a.Key.StartsWith(DiskKey, StringComparison.Ordinal) || a.Key.StartsWith(MissingKey, StringComparison.Ordinal)))
            || (pluginsUnchecked && a.Key.StartsWith(PluginKey, StringComparison.Ordinal));
        return findings.Where(f => f.Key is not null).Select(f => new AlertLine { Key = f.Key!, Problem = f.Level == Level.Error, Text = f.Text })
            .Concat((last ?? new List<AlertLine>()).Where(Unchecked)
                .Select(a => new AlertLine { Key = a.Key, Problem = a.Problem, Text = a.Text.EndsWith(Earlier, StringComparison.Ordinal) ? a.Text : a.Text + Earlier }))
            .OrderByDescending(a => a.Problem).ToList();
    }

    /// <summary>Checks the server; the log only with <paramref name="readLog"/> (it reads up to 16 MB).</summary>
    public async Task<HealthReport> CheckAsync(bool readLog = true)
    {
        var now = DateTime.UtcNow;
        var unclean = _restart.History.Entries.Where(e => e.Kind == "unexpected" && e.ReadyUtc > now.AddDays(-30)).Select(e => e.ReadyUtc).ToList();
        var maintenance = _maintenance.Line();
        var report = new HealthReport
        {
            CheckedUtc = now,
            FfmpegPath = _encoder.EncoderPath,
            FfmpegVersion = _encoder.EncoderVersion?.ToString(),
            HardwareAcceleration = HardwareAcceleration(),
            ServerVersion = _host.ApplicationVersionString,
            StartedUtc = _restart.StartedUtc,
            UncleanStarts = unclean.Count,
            LastUncleanStartUtc = unclean.Max(t => (DateTime?)t),
            MaintenanceSinceUtc = maintenance.On ? maintenance.SinceUtc ?? now : null,
            MaintenanceUnsaved = maintenance.Unsaved,
            MaintenanceSaving = maintenance.Saving
        };
        report.FailedTasks = FailedTasks(_tasks.ScheduledTasks.Select(t => (t.Id, t.Name, LastRun(t, report.UnreadTasks))));

        // The log read alongside the storage check, which can wait up to StorageWait on a drive that doesn't answer; its own
        // wait runs from here too.
        var log = readLog ? LogAsync(now) : null;
        Task logWait = log?.WaitAsync(LogWait) ?? Task.CompletedTask;
        await AddStorageAsync(report, StorageAsync()).ConfigureAwait(false);
        await logWait.ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        if (log is not null)
        {
            await AddLogAsync(report, log).ConfigureAwait(false);
        }

        var plugins = Plugin.Installed(_plugins)?.Select(p => (p.Name, p.Version.ToString(), PluginLine.StatusOf(p))).ToList(); // null: an install was changing the list
        report.Findings = Findings(report, plugins, _host.HasPendingRestart);
        report.Errors = report.Findings.Count(x => x.Level == Level.Error);
        report.Warnings = report.Findings.Count(x => x.Level == Level.Warning);
        // With the alerts off, nothing is kept to send at once when they are turned on again. Turned off and on within
        // one tick (WatchAsync clears them too), the last check's are still sent until the next.
        _alerts = Plugin.Config.HealthAlerts ? Publish(report.Findings, _alerts, report.StorageTimedOut || report.StorageError is not null, plugins is null) : null;

        return report;
    }

    // Looks that overlap share each of these reads. A log read done too late for the look that began it is the next one's; not
    // a storage check, which would tell a share mounted since as missing.
    private Task<LogRead> LogAsync(DateTime now)
    {
        lock (_readLock)
        {
            if (_log is not { } log || (log.IsCompleted && (!log.IsCompletedSuccessfully || log.Result.DoneUtc < now - LogKept)))
            {
                _log = log = _drives.ReadAsync("health log", heard => ReadLog(now, heard));
            }

            return log;
        }
    }

    private Task<List<FolderLine>> StorageAsync()
    {
        lock (_readLock)
        {
            if (_storage is not { IsCompleted: false } storage)
            {
                _storage = storage = _drives.ReadAsync("health storage", Folders, StorageSilence);
            }

            return storage;
        }
    }

    // Neither the wait running out nor the check's own failure throws: both are said.
    private static async Task AddStorageAsync(HealthReport report, Task<List<FolderLine>> storage)
    {
        await ((Task)storage).WaitAsync(StorageWait).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
        if (!storage.IsCompleted || storage.Exception?.InnerException is DriveSilentException)
        {
            report.StorageTimedOut = true;
        }
        else if (storage.Exception is { } failed)
        {
            // Jellyfin's list of libraries can throw (SystemManager.cs:88-96): the rest is still checked.
            report.StorageError = failed.GetBaseException().Message;
        }
        else
        {
            var folders = await storage.ConfigureAwait(false);
            report.Disks = HealthRules.Disks(folders);
            report.Missing = folders.Where(f => !f.Found).ToList();
            report.Unmeasured = folders.Where(f => f.Found && f.FreeBytes < 0).ToList();
        }
    }

    // Once its wait is over.
    private async Task AddLogAsync(HealthReport report, Task<LogRead> log)
    {
        var done = log.IsCompleted; // asked once: it may be done any time
        if (!done || log.Exception?.InnerException is DriveSilentException)
        {
            report.LogTimedOut = true;
            report.LogSlow = !done;
            return;
        }

        lock (_readLock)
        {
            _log = _log == log ? null : _log;
        }

        var read = await log.ConfigureAwait(false);
        report.LogErrors = read.Groups.Take(50).ToList();
        report.LogFatal = read.Groups.Sum(g => g.FatalCount); // counted before the list is cut
        report.LogNewestUtc = read.NewestUtc;
        report.LogReadUtc = read.BegunUtc < report.CheckedUtc ? read.BegunUtc : null;
    }

    // A run as it begins, the result of the one before it still there (12.4's ScheduledTaskWorker.cs:302-318): a task's
    // first look of this start, should it run before the first check.
    private void OnTaskExecuting(object? sender, GenericEventArgs<IScheduledTaskWorker> e) => Follow(e.Argument, LastRun(e.Argument), ended: false);

    // Every run as it ends: a success between two checks, or while the alerts are off, ends a run of failures too.
    private void OnTaskCompleted(object? sender, TaskCompletionEventArgs e) => Follow(e.Task, e.Result, ended: true);

    // The same until the task succeeds.
    private static string TaskKey(string name, DateTime failingSinceUtc) => $"task:{name}:{failingSinceUtc.Ticks}";

    // The task's last result, or null when it never ran, or when it can't be read (it then goes in unread, if given, which takes
    // the _failingSince lock): Jellyfin's getter throws (ScheduledTaskWorker.cs:77-110), which would stop the task about to
    // run, and every other check.
    private TaskResult? LastRun(IScheduledTaskWorker task, List<UnreadTask>? unread = null)
    {
        try
        {
            return task.LastExecutionResult;
        }
        catch (Exception ex)
        {
            // Without its stack trace: the alerts look every five minutes.
            _logger.LogWarning("Server Control Interface: couldn't read the last result of the scheduled task {Task}: {Error}", task.Name, ex.Message);
            unread?.Add(new UnreadTask { Name = task.Name, FailingSinceUtc = _failingSince.TryGetValue(task.Id, out var since) ? since : null });
            return null;
        }
    }

    private void Follow(IScheduledTaskWorker task, TaskResult? last, bool ended)
    {
        if (!Plugin.StandsAside) // learnt after StartAsync, perhaps: the other copy keeps the file
        {
            FailedTasks([(task.Id, task.Name, last)], ended);
        }
    }

    // The page's check and the alerts' can run at once: the runs are read under the lock too (tasks is read there), so
    // neither goes by older ones. Written when a task starts or stops failing, as each run of a failing one ends (for
    // the time it was followed until, should Jellyfin crash), or when the last write failed.
    private List<TaskFailure> FailedTasks(IEnumerable<(string Id, string Name, TaskResult? Last)> tasks, bool ended = false)
    {
        List<TaskFailure> failed;
        bool save;
        lock (_failingSince)
        {
            var before = _failingSince.ToHashSet();
            var runs = tasks.ToList();
            foreach (var (id, _, last) in runs)
            {
                // Begun once the plugin no longer followed the runs (it was off, say): what came before it isn't known, a
                // success perhaps, so a failure is a new one. One only under way as Jellyfin stopped began before that.
                if (last is not null && _unchecked.Remove(id, out var followedUntil) && last.StartTimeUtc > followedUntil)
                {
                    _failingSince.Remove(id);
                }
            }

            failed = HealthRules.FailedTasks(runs, _failingSince);
            _failingUnsaved |= !before.SetEquals(_failingSince) || (ended && runs.Exists(r => _failingSince.ContainsKey(r.Id)));
            save = _failingUnsaved;
        }

        if (save)
        {
            _ = Task.Run(() => SaveFailing(false)); // a drive can hold it up: not the task that starts or ends, nor the check
        }

        return failed;
    }

    // Never under the lock. A task not looked at yet keeps its time, for the next start to compare. Without waiting, one that
    // finds a write under way leaves the change to the next check.
    private void SaveFailing(bool wait)
    {
        if (!Monitor.TryEnter(_failingSaving, wait ? Timeout.Infinite : 0))
        {
            return;
        }

        try
        {
            Dictionary<string, FailingTask> failing;
            lock (_failingSince)
            {
                var now = DateTime.UtcNow;
                failing = _failingSince.ToDictionary(t => t.Key, t => new FailingTask { SinceUtc = t.Value, FollowedUntilUtc = _unchecked.GetValueOrDefault(t.Key, now) });
                _failingUnsaved = false; // what changes from here on isn't in this write
            }

            if (!JsonStateFile.Write(_failingPath, failing, _logger))
            {
                lock (_failingSince)
                {
                    _failingUnsaved = true;
                }
            }
        }
        finally
        {
            Monitor.Exit(_failingSaving);
        }
    }

    private string? HardwareAcceleration()
    {
        try
        {
            return _config.GetEncodingOptions().HardwareAccelerationType.ToString();
        }
        catch (Exception ex) when (ex is InvalidOperationException or IOException)
        {
            return null;
        }
    }

    private List<FolderLine> Folders(Action heard)
    {
        var info = _system.GetSystemStorageInfo();
        heard();
        var list = new List<FolderLine>();
        void Add(string label, FolderStorageInfo? folder, bool server, bool madeWhenNeeded = false)
        {
            if (folder is null || string.IsNullOrEmpty(folder.Path))
            {
                return;
            }

            // One Jellyfin makes when it needs it is no problem while the folder it goes in is there: nothing to say of it yet.
            var path = folder.ResolvedPath ?? folder.Path;
            var found = Directory.Exists(path);
            heard();
            if (!found && madeWhenNeeded && Directory.Exists(Path.GetDirectoryName(path)))
            {
                return;
            }

            list.Add(new FolderLine
            {
                Label = label,
                Path = folder.Path,
                Server = server,
                Found = found,
                FreeBytes = folder.FreeSpace,
                UsedBytes = folder.UsedSpace,
                DeviceId = folder.DeviceId,
                StorageType = folder.StorageType
            });
        }

        Add("Server data", info.ProgramDataFolder, true);
        Add("Metadata", info.InternalMetadataFolder, true);
        Add("Cache", info.CacheFolder, true);
        // Jellyfin makes the image cache when it first resizes an image (src/Jellyfin.Drawing.Skia/SkiaEncoder.cs:717),
        // and Clean Cache Directory deletes it once it is empty (Emby.Server.Implementations/ScheduledTasks/Tasks/
        // DeleteCacheFileTask.cs:139): it isn't missing while the folder it goes in is there.
        Add("Image cache", info.ImageCacheFolder, true, madeWhenNeeded: true);
        Add("Transcodes", info.TranscodingTempFolder, true);
        Add("Logs", info.LogFolder, true);
        foreach (var library in info.Libraries ?? Array.Empty<LibraryStorageInfo>())
        {
            foreach (var folder in library.Folders ?? Array.Empty<FolderStorageInfo>())
            {
                Add(library.Name, folder, false);
            }
        }

        return list;
    }

    // The newest 16 MB of the last 24 hours' logs, of each file at most its last 4 MB.
    private LogRead ReadLog(DateTime nowUtc, Action heard)
    {
        var files = new List<LogFileLine>();
        try
        {
            files.AddRange(LogReader.Files(_paths.LogDirectoryPath, n => LogReader.KindOf(n) == "server", heard)); // those listed before a failure stay
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _logger.LogDebug(ex, "Server Control Interface: couldn't list {Path}", _paths.LogDirectoryPath);
        }

        var chosen = new List<(string Name, long Most)>();
        long left = LogTotalBytes;
        foreach (var file in HealthRules.LogFiles(files, nowUtc, TimeZoneInfo.Local))
        {
            if (left <= 0)
            {
                break;
            }

            chosen.Add((file.Name, Math.Min(LogTailBytes, left)));
            left -= Math.Min(LogTailBytes, file.Size ?? LogTailBytes);
        }

        var read = new LogRead { BegunUtc = nowUtc };
        read.Groups = HealthRules.ScanLog(LogLines(chosen, read, heard), nowUtc.AddHours(-24));
        read.DoneUtc = DateTime.UtcNow;
        return read;
    }

    // The files' lines, the oldest file first, read as the scan asks for them, not kept. The newest entry's time is noted in
    // read on the way.
    private IEnumerable<string> LogLines(List<(string Name, long Most)> files, LogRead read, Action heard)
    {
        foreach (var (name, most) in Enumerable.Reverse(files))
        {
            var path = Path.Combine(_paths.LogDirectoryPath, name);
            using var reader = OpenTail(path, most);
            heard();
            if (reader is null)
            {
                continue;
            }

            while (true)
            {
                string? line;
                try
                {
                    line = reader.ReadLine();
                }
                catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                {
                    _logger.LogDebug(ex, "Server Control Interface: couldn't read {Path}", path);
                    break;
                }

                heard();
                if (line is null)
                {
                    break;
                }

                if (LogReader.TimeOf(line) is { } at && !(read.NewestUtc >= at))
                {
                    read.NewestUtc = at;
                }

                yield return line;
            }
        }
    }

    // Jellyfin keeps writing the file: read it shared, only its end. Null when it's gone or can't be read.
    private StreamReader? OpenTail(string path, long most)
    {
        FileStream? stream = null;
        StreamReader? reader = null;
        try
        {
            if (!File.Exists(path))
            {
                return null;
            }

            stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete, 65536, FileOptions.SequentialScan);
            var skip = Math.Max(0, stream.Length - most);
            stream.Seek(skip, SeekOrigin.Begin);
            reader = new StreamReader(stream, Encoding.UTF8, true, 65536);
            if (skip > 0)
            {
                reader.ReadLine(); // the cut line
            }

            return reader;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            reader?.Dispose();
            stream?.Dispose();
            _logger.LogDebug(ex, "Server Control Interface: couldn't read {Path}", path);
            return null;
        }
    }

    // In failing-tasks.json, by the task's id: when it began to fail, and until when the plugin followed its runs.
    // A struct: the file can't hold a null for one, which would stop Jellyfin from starting.
    private struct FailingTask
    {
        public DateTime SinceUtc { get; set; }

        public DateTime FollowedUntilUtc { get; set; }
    }

    // The log's errors of the last 24 hours, the latest group first, and when the newest entry read was written.
    private sealed class LogRead
    {
        public List<LogGroup> Groups { get; set; } = new();

        public DateTime? NewestUtc { get; set; }

        // When the look that began it did.
        public DateTime BegunUtc { get; set; }

        public DateTime DoneUtc { get; set; }
    }
}
