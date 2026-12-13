using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Security.Claims;
using System.Threading.Tasks;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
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
/// <see cref="Register"/>). An add with refreshLibrary=true made while a scan ran, and returned while the same run still
/// goes, had its scan dropped: the filter asks for it again through Jellyfin's own queue (ILibraryManager.QueueLibraryScan),
/// which runs it once the running scan ends, as one run with any other scan queued meanwhile (TaskManager.cs 157-172 and
/// 238-260). An add made as the run starts, before it lists the libraries, costs a scan it didn't need.
/// Checking and watching: an add made after the run had passed 0% (the libraries listed) is the situation, when the one
/// new library is known (Jellyfin may rename it) and, right after the add, its folders hold nothing in Jellyfin (not a
/// folder another library holds) and one of them something on disk. When that run ends (ITaskManager.TaskCompleted,
/// raised before TaskManager runs the queued scan: TaskManager.cs 228-233), the library holding items is a clean pass,
/// still nothing the bug; both for the device of the add's sign-in. A run cancelled or failed tells nothing. A Jellyfin
/// that fixes it by queuing a scan itself still reads as the bug then: it is retired by hand (FixedIn). Watching (off),
/// nothing is queued at the add; at the run's end a missed library gets its scan if the fix is on by then (the bug
/// brought it back, or an admin did). Stepped in counts the scans asked for.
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
    private List<Added> _noted = new(); // under _lock: adds the run going now is to tell the check about

    public LibraryAddScanFilter(ILibraryManager library, ITaskManager tasks, FixLog log, ILogger<LibraryAddScanFilter> logger)
    {
        _library = library;
        _tasks = tasks;
        _log = log;
        _logger = logger;
        _tasks.TaskCompleted += OnTaskCompleted;
    }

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

    public void Dispose() => _tasks.TaskCompleted -= OnTaskCompleted;

    private async Task AddingAsync(ActionExecutingContext context, ActionExecutionDelegate next, string name)
    {
        Run? before = null;
        HashSet<string>? known = null; // the libraries before the add, when the check may look at this one
        try
        {
            before = Now();
            if (before is { Running: true, Progress: > 0 } && FixRetirement.ModeNow(FixId) is FixMode.Checking or FixMode.Watching)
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

        var user = context.HttpContext.User;
        var added = new Added(name, null, user.FindFirstValue(Claims.DeviceId), user.FindFirstValue(Claims.Device), user.FindFirstValue(Claims.Client), false);
        if (known is not null)
        {
            added = ForTheCheck(added, known);
        }

        try
        {
            var ask = FixRetirement.ModeNow(FixId) is FixMode.Active or FixMode.Checking;
            lock (_lock)
            {
                // Under the lock, and while the run goes (IsScanRunning is false before TaskCompleted): its end sees it.
                if (Now() is not { Running: true } after || after.LastEnd != before.LastEnd)
                {
                    return; // the run ended during the add: Jellyfin's look may have found the scan idle
                }

                if (added.Paths is not null)
                {
                    _noted.Add(added with { Asked = ask });
                }
            }

            if (ask)
            {
                Scan(added, 1);
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not ask again for the scan of a library added during a library scan");
        }
    }

    // The library the add made, with its folders, when the check can tell about it: the one library not there before
    // (Jellyfin may have renamed it: GetValidFilename, and Movies2 beside Movies, LibraryManager.cs 3814-3826), whose
    // folders hold nothing in Jellyfin yet (a folder another library holds or shares has its items) and one of them
    // something on disk. Otherwise as it was: the fix goes on without the check.
    private Added ForTheCheck(Added added, HashSet<string> known)
    {
        try
        {
            var made = _library.GetVirtualFolders().Where(f => !known.Contains(f.Name)).ToList();
            if (made.Count == 1 && made[0].Locations is { } paths && Reached(paths) == false
                && paths.Any(p => Directory.Exists(p) && Directory.EnumerateFileSystemEntries(p).Any()))
            {
                return added with { Name = made[0].Name, Paths = paths };
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not look at a library added during a library scan, for its check");
        }

        return added;
    }

    private void Scan(Added last, int libraries)
    {
        _library.QueueLibraryScan();
        var what = libraries == 1 ? $"the library {last.Name}" : $"{libraries} libraries";
        _log.Record(FixId, last.Device, last.Client, $"asked again for the scan of {what}, added during a library scan, which Jellyfin had dropped", count: libraries);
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

    // Raised on the task's thread before TaskManager runs the queued tasks: whatever happens, it returns.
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
                if (_noted.Count == 0)
                {
                    return;
                }

                ended = _noted;
                _noted = new List<Added>();
            }

            if (e.Result?.Status == TaskCompletionStatus.Completed)
            {
                Check(ended);
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not look at the libraries added during a library scan");
        }
    }

    // As the run ends, before the scan queued after it: a clean pass for each library it reached, the bug for each it
    // missed. A missed one whose scan wasn't asked for at the add (watching then) gets it now if the fix is on: the bug
    // brought it back, or an admin did meanwhile.
    private void Check(List<Added> ended)
    {
        var unasked = new List<Added>();
        foreach (var added in ended)
        {
            try
            {
                var mode = FixRetirement.ModeNow(FixId);
                var reached = added.Paths is { } paths ? Reached(paths) : null;
                if (reached is null || mode is null)
                {
                    continue; // can't tell, or switched off or retired since
                }

                if (reached == true)
                {
                    if (mode == FixMode.Checking)
                    {
                        FixRetirement.Current?.Record(FixId, CheckResult.Clean, added.DeviceId, added.Device, "a library added during a library scan was scanned");
                    }

                    continue;
                }

                if (mode != FixMode.Active)
                {
                    // Checking, the bug keeps it on; watching, it brings it back on.
                    FixRetirement.Current?.Record(FixId, CheckResult.Bug, added.DeviceId, added.Device, "a library added during a library scan was left unscanned");
                }

                if (!added.Asked)
                {
                    unasked.Add(added);
                }
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Web Client Fixes: could not look at the library {Library}, added during a library scan", added.Name);
            }
        }

        if (unasked.Count > 0 && FixRetirement.ModeNow(FixId) == FixMode.Active)
        {
            Scan(unasked[^1], unasked.Count);
        }
    }

    // Whether the library's folders hold anything in Jellyfin; null when none of them is known.
    private bool? Reached(IReadOnlyList<string> paths)
    {
        var folders = paths.Select(p => _library.FindByPath(p, true)).OfType<Folder>().ToList();
        return folders.Count == 0 ? null : folders.Any(f => _library.GetCount(new InternalItemsQuery { ParentId = f.Id }) > 0);
    }

    // The scan as an add saw it.
    private sealed record Run(bool Running, double? Progress, DateTime? LastEnd);

    // A library added during a run: its name, its folders (only when the check can tell about it), the sign-in that
    // added it, and whether its scan was asked for then.
    private sealed record Added(string Name, IReadOnlyList<string>? Paths, string? DeviceId, string? Device, string? Client, bool Asked);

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
