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
/// Checking and watching: an add made after the run had passed 0% (the libraries listed) is the situation. When that run
/// ends (ITaskManager.TaskCompleted, raised before TaskManager runs the queued scan: TaskManager.cs 228-233), the library
/// holding items is a clean pass; its folders holding nothing in Jellyfin, while one of them holds something on disk, the
/// bug; both for the device of the add's sign-in. A run cancelled or failed tells nothing. A Jellyfin that fixes it by
/// queuing a scan itself still reads as the bug then: it is retired by hand (FixedIn). Watching (off), nothing is queued
/// at the add; the bug brings the fix back on, and the scan is queued then. Stepped in counts the scans asked for.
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
            ? Adding(context, next, library)
            : next();
    }

    public void Dispose() => _tasks.TaskCompleted -= OnTaskCompleted;

    private async Task Adding(ActionExecutingContext context, ActionExecutionDelegate next, string name)
    {
        Run? before = null;
        try
        {
            before = Now();
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not look at the library scan before a library was added");
        }

        var done = await next().ConfigureAwait(false);
        if (before is not { Running: true } || (done.Exception is not null && !done.ExceptionHandled))
        {
            return; // no scan ran (Jellyfin started its own), or not added
        }

        try
        {
            var user = context.HttpContext.User;
            var added = new Added(name, Array.Empty<string>(), user.FindFirstValue(Claims.DeviceId), user.FindFirstValue(Claims.Device), user.FindFirstValue(Claims.Client));
            var mode = FixRetirement.ModeNow(FixId);
            var watched = mode is FixMode.Checking or FixMode.Watching && before.Progress > 0;
            if (watched)
            {
                added = added with { Paths = _library.GetVirtualFolders().FirstOrDefault(f => f.Name == name)?.Locations ?? Array.Empty<string>() };
            }

            lock (_lock)
            {
                // Under the lock, and while the run goes (IsScanRunning is false before TaskCompleted): its end sees it.
                if (Now() is not { Running: true } after || after.LastEnd != before.LastEnd)
                {
                    return; // the run ended during the add: Jellyfin's look may have found the scan idle
                }

                if (watched)
                {
                    _noted.Add(added);
                }
            }

            if (mode is FixMode.Active or FixMode.Checking)
            {
                Scan(added, 1);
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not ask again for the scan of a library added during a library scan");
        }
    }

    private void Scan(Added last, int libraries)
    {
        _library.QueueLibraryScan();
        var what = libraries == 1 ? $"the library {last.Name}" : $"{libraries} libraries";
        _log.Record(FixId, last.Device, last.Client, $"asked again for the scan of {what}, added during a library scan, which Jellyfin had dropped", count: libraries);
    }

    // The scan as Jellyfin's look sees it, with the run's progress and the end of the run before it (which tells runs apart).
    private Run Now()
    {
        var worker = _tasks.ScheduledTasks.FirstOrDefault(t => t.ScheduledTask.Key == ScanTask);
        return new Run(_library.IsScanRunning, worker?.CurrentProgress, worker?.LastExecutionResult?.EndTimeUtc);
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
    // missed; watching, a missed one brings the fix back on and gets its scan now.
    private void Check(List<Added> ended)
    {
        var missed = new List<Added>();
        foreach (var added in ended)
        {
            var mode = FixRetirement.ModeNow(FixId);
            switch (Scanned(added.Paths))
            {
                case true when mode == FixMode.Checking:
                    FixRetirement.Current?.Record(FixId, CheckResult.Clean, added.DeviceId, added.Device, "a library added during a library scan was scanned");
                    break;
                case false when mode is FixMode.Checking or FixMode.Watching:
                    FixRetirement.Current?.Record(FixId, CheckResult.Bug, added.DeviceId, added.Device, "a library added during a library scan was left unscanned");
                    if (mode == FixMode.Watching)
                    {
                        missed.Add(added);
                    }

                    break;
            }
        }

        if (missed.Count > 0 && FixRetirement.ModeNow(FixId) == FixMode.Active)
        {
            Scan(missed[^1], missed.Count);
        }
    }

    // True: something of the library's in Jellyfin; false: nothing, while one of its folders holds something on disk;
    // null: can't tell (no folder known, or nothing on disk to scan).
    private bool? Scanned(IReadOnlyList<string> paths)
    {
        var folders = paths.Select(p => _library.FindByPath(p, true)).OfType<Folder>().ToList();
        if (folders.Count == 0)
        {
            return null;
        }

        if (folders.Any(f => _library.GetCount(new InternalItemsQuery { ParentId = f.Id }) > 0))
        {
            return true;
        }

        return paths.Any(p => Directory.Exists(p) && Directory.EnumerateFileSystemEntries(p).Any()) ? false : null;
    }

    // The scan as an add saw it.
    private sealed record Run(bool Running, double? Progress, DateTime? LastEnd);

    // A library added during a run: its name, its folders (for the check), and the sign-in that added it.
    private sealed record Added(string Name, IReadOnlyList<string> Paths, string? DeviceId, string? Device, string? Client);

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
