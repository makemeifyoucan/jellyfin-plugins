using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Claims;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.IO;
using MediaBrowser.Model.Tasks;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.ApplicationModels;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// library-add-scan, on the server alone (not reported). A library added with refreshLibrary=true (the dashboard's Add
/// Media Library) while a library scan runs is never scanned: LibraryManager.AddVirtualFolder
/// (Emby.Server.Implementations/Library/LibraryManager.cs 3866-3872, Jellyfin 12.4) calls StartScanInBackground
/// (3939-3949), which drops the scan while IsScanRunning ("an active scan already handles library structure changes").
/// It doesn't once that scan has listed the libraries, which it does first (PerformLibraryValidation 1494-1499; its
/// progress passes 0 only after: Folder.ValidateChildrenInternal2 438-456): the library gets its folder and nothing in it
/// until the next scan (12-hourly by default, or Scan All Libraries). Seen live on 12.4 with no plugin.
/// Here, an MVC action filter on that action alone (LibraryStructureController.AddVirtualFolder, put there by
/// <see cref="Register"/>). An add with refreshLibrary=true made while a scan ran and returned while one still runs had
/// its scan dropped: the scan is owed. Not left in Jellyfin's queue (QueueLibraryScan while a scan runs): TaskManager
/// empties its queue whenever any task ends and starts only the idle ones (ExecuteQueuedTasks, TaskManager.cs 237-262),
/// so another task ending during the scan would drop it again. When that run of Scan Media Library ends
/// (ITaskManager.TaskCompleted, any status), <see cref="Settle"/> later, after the tasks Jellyfin queued meanwhile have
/// started, the owed scan is asked for (QueueLibraryScan, which starts it at once) unless a scan is running again (one
/// started after the run lists the libraries afresh). An add made as the run starts, before it lists the libraries, costs
/// a scan it didn't need, and so does one whose run ends during the add when Jellyfin's own scan then starts before the
/// filter looks again. A scan that starts during the add, before the library exists, isn't seen (the filter saw none).
/// Checking and watching: an add made after the run had passed 0% (the libraries listed), returned during that same run,
/// is the situation, when the one new library is known (Jellyfin may rename it) and, right after the add, its folders
/// hold nothing in Jellyfin (not a folder another library holds) and one of them something on disk. When that run
/// completes (TaskCompleted is raised before TaskManager runs anything queued: TaskManager.cs 228-233), the library
/// holding items is a clean pass (and owes no scan), still nothing the bug; both for the device of the add's sign-in. A
/// Jellyfin that fixes it by queuing a scan itself still reads as the bug then: it is retired by hand (FixedIn). Watching
/// (off), the owed scan is asked for only if the fix is on by the run's end (the bug brought it back, or an admin did).
/// Stepped in counts the libraries whose scan it asked for, each for the device that added it. Known limit: a library an
/// admin scans by hand during the run reads as a clean pass.
/// </summary>
public sealed class LibraryAddScanFilter : IAsyncActionFilter, IDisposable
{
    public const string FixId = "library-add-scan";

    // RefreshMediaLibraryTask's Key: Scan Media Library.
    private const string ScanTask = "RefreshLibrary";

    private readonly ILibraryManager _library;
    private readonly ITaskManager _tasks;
    private readonly FixLog _log;
    private readonly ILogger<LibraryAddScanFilter> _logger;
    private readonly object _lock = new();
    private readonly CancellationTokenSource _stop = new(); // Dispose: no ask from a host being stopped (Restart)
    private List<Added> _owed = new(); // under _lock: libraries whose scan the run going now dropped
    private int _disposed;

    public LibraryAddScanFilter(ILibraryManager library, ITaskManager tasks, FixLog log, ILogger<LibraryAddScanFilter> logger)
    {
        _library = library;
        _tasks = tasks;
        _log = log;
        _logger = logger;
        _tasks.TaskCompleted += OnTaskCompleted;
    }

    /// <summary>
    /// Gets how long after a run's end it waits before asking for the owed scan: what Jellyfin queued meanwhile starts as
    /// the run ends (ExecuteQueuedTasks, through ScheduledTaskWorker.Execute's Task.Run: ScheduledTaskWorker.cs 284-286),
    /// and is running by then.
    /// </summary>
    public TimeSpan Settle { get; init; } = TimeSpan.FromSeconds(2);

    /// <summary>Gets the last ask after a run's end (the tests wait on it).</summary>
    public Task LastAsk { get; private set; } = Task.CompletedTask;

    /// <summary>Puts the filter on Jellyfin's AddVirtualFolder alone, so other actions don't pay for it.</summary>
    /// <param name="options">The MVC options, as the plugin's services configure them.</param>
    public static void Register(MvcOptions options) => options.Conventions.Add(new OnAddVirtualFolder());

    public Task OnActionExecutionAsync(ActionExecutingContext context, ActionExecutionDelegate next)
    {
        return Plugin.Config.FixLibraryAddScan
            && context.ActionArguments.TryGetValue("refreshLibrary", out var refresh) && refresh is true
            && context.ActionArguments.TryGetValue("name", out var name) && name is string library
            && FixRetirement.ModeNow(FixId) is not null
            ? AddingAsync(context, next, library)
            : next();
    }

    public void Dispose()
    {
        if (Interlocked.Exchange(ref _disposed, 1) == 1)
        {
            return;
        }

        _tasks.TaskCompleted -= OnTaskCompleted;
        _stop.Cancel();
        _stop.Dispose();
    }

    private async Task AddingAsync(ActionExecutingContext context, ActionExecutionDelegate next, string name)
    {
        Run? before = null;
        HashSet<string>? known = null; // the libraries before the add: the one new after it is the add's
        try
        {
            before = Now();
            if (before is { Running: true })
            {
                known = _library.GetVirtualFolders().Select(f => f.Name).ToHashSet(StringComparer.Ordinal);
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not look at the library scan before a library was added");
        }

        var done = await next().ConfigureAwait(false);
        if (before is not { Running: true } || done.Canceled || (done.Exception is not null && !done.ExceptionHandled))
        {
            return; // no scan ran (Jellyfin started its own), or nothing added
        }

        Added added;
        try
        {
            var user = context.HttpContext.User;
            added = new Added(name, user.FindFirstValue(Claims.DeviceId), user.FindFirstValue(Claims.Device), user.FindFirstValue(Claims.Client), DateTime.UtcNow);
            lock (_lock)
            {
                // Under the lock, and while a run goes (IsScanRunning is false before TaskCompleted): its end sees it.
                if (Now() is not { Running: true } after)
                {
                    return; // the run ended during the add: Jellyfin's look may have found the scan idle
                }

                added.Situation = after.LastEnd == before.LastEnd && before.Progress > 0;
                _owed.Add(added);
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not note a library added during a library scan");
            return;
        }

        Identify(added, known);
    }

    // The library the add made (the one not there before: Jellyfin may have renamed it, GetValidFilename, and Movies2
    // beside Movies, LibraryManager.cs 3814-3826), and, for the check, its folders, when it can tell: they hold nothing in
    // Jellyfin yet (a folder another library holds or shares has its items) and one of them something on disk that
    // Jellyfin doesn't ignore (.DS_Store, @eaDir: IgnoreFile, IgnorePatterns.cs 85-86 and 103, Jellyfin 12.4). Looked at once the library is owed its scan, so a run that
    // ends meanwhile still asks for it; the add's answer waits for it (a slow share slows the add).
    private void Identify(Added added, HashSet<string>? known)
    {
        try
        {
            if (known is null || _library.GetVirtualFolders().Where(f => !known.Contains(f.Name)).ToList() is not [var made])
            {
                return; // none or several new (another add at once): can't tell which
            }

            IReadOnlyList<string>? paths = null;
            if (added.Situation && FixRetirement.ModeNow(FixId) is FixMode.Checking or FixMode.Watching && Reached(made.Locations) == false
                && made.Locations.Any(Holds))
            {
                paths = made.Locations;
            }

            lock (_lock)
            {
                if (_owed.Contains(added))
                {
                    added.Name = made.Name;
                    added.Paths = paths;
                }
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not look at a library added during a library scan");
        }
    }

    // The scan as Jellyfin's look sees it, with the run's progress and the end of the run before it (which tells runs
    // apart); null when a run ended while it was read, so its parts don't belong together.
    private Run? Now()
    {
        var worker = _tasks.ScheduledTasks.FirstOrDefault(t => t.ScheduledTask.Key == ScanTask);
        var lastEnd = worker?.LastExecutionResult?.EndTimeUtc;
        var run = new Run(_library.IsScanRunning, worker?.CurrentProgress, lastEnd);
        return worker?.LastExecutionResult?.EndTimeUtc == lastEnd ? run : null;
    }

    // Raised on the task's thread before TaskManager runs the queued tasks: whatever happens, it returns at once.
    private void OnTaskCompleted(object? sender, TaskCompletionEventArgs e)
    {
        try
        {
            if (e.Task?.ScheduledTask?.Key != ScanTask)
            {
                return;
            }

            List<Added> ended;
            lock (_lock)
            {
                if (_owed.Count == 0)
                {
                    return;
                }

                ended = _owed;
                _owed = new List<Added>();
            }

            // An add from before this run (whose own run's end was never raised): this run listed it afresh.
            var start = e.Result?.StartTimeUtc ?? DateTime.MinValue;
            ended.RemoveAll(a => a.At < start);
            if (e.Result?.Status == TaskCompletionStatus.Completed)
            {
                Check(ended);
            }

            if (ended.Count > 0)
            {
                LastAsk = AskAsync(ended, _stop.Token);
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not look at the libraries added during a library scan");
        }
    }

    // As the run ends, before anything queued after it: for each add of the situation, a clean pass when the run reached
    // the library (which then owes no scan), the bug when it didn't. Each library in its own try.
    private void Check(List<Added> ended)
    {
        foreach (var added in ended.ToList())
        {
            try
            {
                var mode = FixRetirement.ModeNow(FixId);
                if (added.Paths is not { } paths || mode is not (FixMode.Checking or FixMode.Watching) || Reached(paths) is not { } reached)
                {
                    continue;
                }

                if (reached)
                {
                    ended.Remove(added);
                    if (mode == FixMode.Checking)
                    {
                        FixRetirement.Current?.Record(FixId, CheckResult.Clean, added.DeviceId, added.Device, "a library added during a library scan was scanned");
                    }
                }
                else
                {
                    // Checking, the bug keeps it on; watching, it brings it back on.
                    FixRetirement.Current?.Record(FixId, CheckResult.Bug, added.DeviceId, added.Device, "a library added during a library scan was left unscanned");
                }
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Web Client Fixes: could not look at the library {Library}, added during a library scan", added.Name);
            }
        }
    }

    // Settle after the run's end: the owed scan, unless a scan is running again (it lists the libraries afresh) or the fix
    // is off (watching, switched off or retired).
    private async Task AskAsync(List<Added> owed, CancellationToken stop)
    {
        try
        {
            await Task.Delay(Settle, stop).ConfigureAwait(false);
            if (FixRetirement.ModeNow(FixId) is not (FixMode.Active or FixMode.Checking)
                || _library.IsScanRunning
                || _tasks.ScheduledTasks.FirstOrDefault(t => t.ScheduledTask.Key == ScanTask)?.State is not TaskState.Idle)
            {
                return;
            }

            _library.QueueLibraryScan();
            foreach (var added in owed)
            {
                _log.Record(FixId, added.Device, added.Client, $"asked again for the scan of the library {added.Name}, added during a library scan, which Jellyfin had dropped");
            }
        }
        catch (OperationCanceledException)
        {
            // Stopped (Dispose) while waiting: the host is going.
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not ask again for the scan of the libraries added during a library scan");
        }
    }

    // Whether the folder holds something on disk Jellyfin would look at: an entry its ignore rules don't skip.
    private bool Holds(string path)
    {
        if (!Directory.Exists(path) || _library.FindByPath(path, true) is not Folder folder)
        {
            return false;
        }

        var dir = new DirectoryInfo(path);
        return dir.EnumerateFileSystemInfos().Any(e => !_library.IgnoreFile(
            new FileSystemMetadata { FullName = e.FullName, Name = e.Name, Extension = e.Extension, IsDirectory = e is DirectoryInfo, Exists = true },
            folder));
    }

    // Whether the library's folders hold anything in Jellyfin; null when none of them is known.
    private bool? Reached(IReadOnlyList<string> paths)
    {
        var folders = paths.Select(p => _library.FindByPath(p, true)).OfType<Folder>().ToList();
        return folders.Count == 0 ? null : folders.Any(f => _library.GetCount(new InternalItemsQuery { ParentId = f.Id }) > 0);
    }

    // The scan as an add saw it.
    private sealed record Run(bool Running, double? Progress, DateTime? LastEnd);

    // A library whose scan a run dropped: its name (as Jellyfin made it, once known), the sign-in that added it, when,
    // whether it is the check's situation, and its folders when the check can tell about it. Name and Paths change under
    // the filter's lock until the run's end takes it.
    private sealed class Added
    {
        public Added(string name, string? deviceId, string? device, string? client, DateTime at)
        {
            Name = name;
            DeviceId = deviceId;
            Device = device;
            Client = client;
            At = at;
        }

        public string Name { get; set; }

        public string? DeviceId { get; }

        public string? Device { get; }

        public string? Client { get; }

        public DateTime At { get; }

        public bool Situation { get; set; }

        public IReadOnlyList<string>? Paths { get; set; }
    }

    // Jellyfin's LibraryStructureController.AddVirtualFolder (POST /Library/VirtualFolders) gets the filter, nothing else.
    private sealed class OnAddVirtualFolder : IApplicationModelConvention
    {
        public void Apply(ApplicationModel application)
        {
            foreach (var action in application.Controllers.Where(c => c.ControllerName == "LibraryStructure").SelectMany(c => c.Actions).Where(a => a.ActionName == "AddVirtualFolder"))
            {
                action.Filters.Add(new ServiceFilterAttribute(typeof(LibraryAddScanFilter)));
            }
        }
    }
}
