// ---------------- The plugin's services and controllers, with Jellyfin's services faked
// Maintenance mode from a hand-edited file, Jellyfin's plugin list changing as it is read, the health check's storage
// and log, the controllers as an API key or a page that has gone away calls them, streams as the Sessions page and the
// restart card count them, the restart plan's and maintenance mode's checks against what changes them meanwhile, a
// restart asked for twice, and Jellyfin stopping another way.
using System.Collections;
using System.Diagnostics;
using System.Globalization;
using System.Reflection;
using System.Security.Claims;
using System.Text.Json;
using Jellyfin.Data.Events;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.ServerControlInterface;
using Jellyfin.Plugin.ServerControlInterface.Api;
using Jellyfin.Plugin.ServerControlInterface.Health;
using Jellyfin.Plugin.ServerControlInterface.Logs;
using Jellyfin.Plugin.ServerControlInterface.Maintenance;
using Jellyfin.Plugin.ServerControlInterface.Restart;
using Jellyfin.Plugin.ServerControlInterface.Sessions;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Net;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Configuration;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.Movies;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.LiveTv;
using MediaBrowser.Controller.MediaEncoding;
using MediaBrowser.Controller.Net;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Activity;
using MediaBrowser.Model.Configuration;
using MediaBrowser.Model.Dto;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.LiveTv;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Session;
using MediaBrowser.Model.System;
using MediaBrowser.Model.Tasks;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

static class Services
{
    // A plugin that failed to load.
    private static readonly LocalPlugin Broken = new("/plugins/Broken_1.0.0.0", true, new PluginManifest { Id = Guid.NewGuid(), Name = "Broken", Version = "1.0.0.0", Status = PluginStatus.Malfunctioned });

    internal static readonly IPluginManager NoPlugins = Fake<IPluginManager>.Of((m, _) => m.Name == "get_Plugins" ? Array.Empty<LocalPlugin>() : null);

    private static readonly ISystemManager NoStorage = Fake<ISystemManager>.Of((m, _) => m.Name == nameof(ISystemManager.GetSystemStorageInfo) ? Storage() : null);

    internal static readonly ISessionManager NoSessions = Fake<ISessionManager>.Of((m, _) => m.Name == "get_Sessions" ? Array.Empty<SessionInfo>() : null);

    public static async Task Run(Action<string, bool, string?> check)
    {
        var root = Directory.CreateTempSubdirectory("sci-services-").FullName;
        try
        {
            // Started first and checked last: its wait (StorageWait, 10 s) runs while the other checks do, which hold
            // pool threads at times, so its upper bound is loose.
            var timeout = Timeout(Path.Combine(root, "timeout"));
            await StateChecks(check, Path.Combine(root, "state"));
            await PluginListChecks(check, Path.Combine(root, "plugins"));
            await HealthChecks(check, Path.Combine(root, "health"));
            await DriveChecks(check, Path.Combine(root, "drive"));
            await ControllerChecks(check, Path.Combine(root, "api"));
            await StreamChecks(check, Path.Combine(root, "streams"));
            await MessageChecks(check, Path.Combine(root, "messages"));
            PlanTickChecks(check, Path.Combine(root, "plan-ticks"));
            RecordingChecks(check, Path.Combine(root, "recording"));
            await SharedDeviceChecks(check, Path.Combine(root, "shared-device"));
            ReadyTickChecks(check, Path.Combine(root, "ready-ticks"));
            await MaintenanceTickChecks(check, Path.Combine(root, "maintenance-ticks"));
            await RestartOnceChecks(check, Path.Combine(root, "restart-once"));
            await StoppingChecks(check, Path.Combine(root, "stopping"));
            await ShutdownChecks(check, Path.Combine(root, "shutdown"));
            var (timedOut, waited) = await timeout;
            check("health: a storage check that doesn't answer within StorageWait: the look says so, without disks, and waits no longer",
                timedOut.StorageTimedOut && timedOut.Disks.Count == 0 && timedOut.StorageError is null
                && waited >= HealthService.StorageWait - TimeSpan.FromMilliseconds(500) && waited < HealthService.StorageWait + TimeSpan.FromSeconds(8),
                $"timed out={timedOut.StorageTimedOut} disks={timedOut.Disks.Count} error={timedOut.StorageError} waited={waited.TotalSeconds:0.0} s");
            check("health: a log that doesn't answer in that time either: the same look says it wasn't read, with no other word on it",
                timedOut.LogTimedOut && !timedOut.LogSlow && timedOut.LogErrors.Count == 0 && timedOut.LogNewestUtc is null
                && timedOut.Findings.Single(f => f.Area == "Log") is { Level: Level.Warning, Key: null } said && said.Text.StartsWith("The server's log wasn't read", StringComparison.Ordinal),
                string.Join(" | ", timedOut.Findings.Select(f => f.Text)));
        }
        finally
        {
            Directory.Delete(root, true);
        }
    }

    // A maintenance.json edited by hand, with null where the code expects a value: Jellyfin would not start with the
    // service throwing (both startup filters need it). Viewers get the default message too: on the maintenance screen
    // (the public line) and in the gate's refusal.
    private static async Task StateChecks(Action<string, bool, string?> check, string root)
    {
        // An unreadable maintenance.json: maintenance mode starts off, and turning it on writes a readable one.
        TwoCopies.StateFile(root, "maintenance.json", "{not json");
        string? unreadable = null;
        try
        {
            var fresh = Maintenance(TwoCopies.PathsIn(root));
            var off = fresh.Line();
            await fresh.TurnOnAsync("admin", Guid.Empty, "Back soon", "now", null);
            var reread = Maintenance(TwoCopies.PathsIn(root)).Line();
            unreadable = !off.On && reread is { On: true, Message: "Back soon", Mode: "now", By: "admin" } ? null : $"{off.On} / {reread.On} {reread.Message} {reread.Mode} {reread.By}";
        }
        catch (Exception ex)
        {
            unreadable = ex.GetType().Name + ": " + ex.Message;
        }

        check("maint: an unreadable maintenance.json starts off; turned on, it is saved and read back", unreadable is null, unreadable);

        await UnsavedChecks(check, Path.Combine(root, "unsaved"));
        await SlowSaveChecks(check, Path.Combine(root, "slow-save"));
        await SlowFilesChecks(check, Path.Combine(root, "slow-files"));
        await OffWhileTellingCheck(check, Path.Combine(root, "off-while-telling"));
        await EndingCheck(check, Path.Combine(root, "ending"));

        TwoCopies.StateFile(root, "maintenance.json", "{\"on\":true,\"message\":null,\"mode\":null,\"by\":null,\"finishing\":null}");
        MaintenanceService? maintenance = null;
        MaintenanceLine? line = null;
        string? error = null;
        try
        {
            maintenance = Maintenance(TwoCopies.PathsIn(root));
            line = maintenance.Line();
        }
        catch (Exception ex)
        {
            error = ex.GetType().Name;
        }

        check("maint: a hand-edited maintenance.json with null members starts: on, \"now\", the default message, nobody finishing",
            line is { On: true, Mode: "now" } && line.Message == MaintenanceRules.DefaultMessage && line.Finishing.Count == 0, error ?? line?.Mode);
        if (maintenance is null)
        {
            return;
        }

        // A viewer's request through the gate alone.
        var requests = new ServiceCollection()
            .AddSingleton(Fake<IAuthorizationContext>.Of((_, _) => Task.FromResult(new AuthorizationInfo { IsAuthenticated = true, DeviceId = "viewer-tv" })))
            .BuildServiceProvider();
        var gate = new ApplicationBuilder(requests);
        var network = Fake<IServerConfigurationManager>.Of((m, _) => m.Name == "GetConfiguration" ? new NetworkConfiguration() : null);
        new MaintenanceStartupFilter(maintenance, network, NullLogger<MaintenanceStartupFilter>.Instance).Configure(_ => { })(gate);
        var viewer = new DefaultHttpContext { RequestServices = requests };
        viewer.Request.Path = "/UserViews";
        viewer.Request.Headers["X-Emby-Token"] = "viewer";
        var refusal = new MemoryStream();
        viewer.Response.Body = refusal;
        await gate.Build()(viewer);
        var screen = maintenance.PublicLine().Message;
        var refused = System.Text.Encoding.UTF8.GetString(refusal.ToArray());
        check("maint: ...and with no message stored, viewers get the default one: on the maintenance screen, and in a refusal",
            screen == MaintenanceRules.DefaultMessage && viewer.Response.StatusCode == StatusCodes.Status403Forbidden && refused == MaintenanceRules.DefaultMessage,
            $"screen: \"{screen}\", refusal: {viewer.Response.StatusCode} \"{refused}\"");
    }

    // Two viewers' sessions on one device (one went away without a word, or two apps with one id): each finishes its own item.
    private static async Task SharedDeviceChecks(Action<string, bool, string?> check, string root)
    {
        SessionInfo[] both = [Playing("one"), Playing("two")];
        foreach (var session in both)
        {
            (session.DeviceId, session.UserId) = ("shared", Guid.NewGuid());
        }

        var maintenance = Maintenance(TwoCopies.PathsIn(root), Fake<ISessionManager>.Of((m, _) => m.Name == "get_Sessions" ? both : null));
        await maintenance.TurnOnAsync("admin", Guid.Empty, "Back soon", "finish", null);
        var tick = Private(maintenance, "Tick");
        tick();
        var let = maintenance.Line().Finishing.Count;
        both[1].NowPlayingItem = new BaseItemDto { Id = Guid.NewGuid(), Name = "Next" };
        tick();
        check("maint: two viewers on one device id each finish their item; one that moves on is done, the other isn't",
            let == 2 && maintenance.Line().Finishing.Count == 1, $"{let} {string.Join(",", maintenance.Line().Finishing)}");
    }

    // The state can't be saved (here a folder stands where the file goes): maintenance mode still comes on and off, and it
    // and the health check say what a restart would undo, until a save works.
    private static async Task UnsavedChecks(Action<string, bool, string?> check, string root)
    {
        var paths = TwoCopies.PathsIn(root);
        TwoCopies.StateFile(root, "maintenance.json", "{\"on\":true,\"message\":\"Old\"}");
        var file = Path.Combine(Plugin.StateFolder(paths), "maintenance.json");
        var maintenance = Maintenance(paths);
        var asSaved = maintenance.Line().Unsaved;
        File.Delete(file);
        Directory.CreateDirectory(file);
        var changed = await maintenance.TurnOnAsync("admin", Guid.Empty, "New", "now", null);
        bool LetsViewer() => maintenance.Passes(new AuthorizationInfo { IsAuthenticated = true, Token = "viewer", DeviceId = "tv" }, "GET", "/UserViews", null);
        var refused = !LetsViewer();
        var off = await maintenance.TurnOffAsync("admin", Guid.Empty);
        check("maint: a viewer's request that Jellyfin was still looking up as it ended goes by", refused && LetsViewer(), null);
        var health = Health(paths, NoPlugins, NoStorage, maintenance: maintenance);
        var report = await health.CheckAsync(false);
        var alerted = health.Alerts?.Any(a => a.Problem && a.Text == off.Unsaved) == true;
        Directory.Delete(file);
        var tick = Private(maintenance, "Tick");
        tick(); // each try that fails is an error in the log: not again at once
        await Saved(maintenance);
        var waits = maintenance.Line().Unsaved is not null;
        SaveTried(maintenance, TimeSpan.FromMinutes(2));
        tick();
        await Saved(maintenance);
        check("maint: a change that couldn't be saved is saved a minute or so later, once it can be, with maintenance mode off too",
            waits && maintenance.Line().Unsaved is null && File.Exists(file) && !Maintenance(paths).IsOn, $"{waits} {maintenance.Line().Unsaved} {File.Exists(file)}");
        File.Delete(file);
        Directory.CreateDirectory(file);
        await maintenance.TurnOnAsync("admin", Guid.Empty, "Old", "now", null);
        Directory.Delete(file);
        var on = await maintenance.TurnOnAsync("admin", Guid.Empty, "New", "now", null);
        check("maint: a change that couldn't be saved says what a restart undoes, on the settings page and in the health alerts; once saved, nothing",
            asSaved is null && changed.Unsaved?.Contains("brings back its message", StringComparison.Ordinal) == true && off is { On: false } && off.Unsaved?.Contains("a restart turns it on again", StringComparison.Ordinal) == true
            && report.MaintenanceUnsaved == off.Unsaved && alerted && on is { On: true, Unsaved: null },
            $"{asSaved} / {changed.Unsaved} / {off.Unsaved} / {report.MaintenanceUnsaved} {alerted} / {on.Unsaved}");
    }

    // A save that takes its time (HeldSave). Requests are checked and refused meanwhile, and the change isn't told as one
    // that couldn't be saved until the save has ended.
    private static async Task SlowSaveChecks(Action<string, bool, string?> check, string root)
    {
        var paths = TwoCopies.PathsIn(root);
        var file = Path.Combine(Plugin.StateFolder(paths), "maintenance.json");
        Directory.CreateDirectory(file);
        using var held = new HeldSave();
        var told = new List<string>();
        var viewers = new[] { Playing("one"), Playing("two") };
        var sessions = Fake<ISessionManager>.Of((m, args) => m.Name switch
        {
            nameof(ISessionManager.SendMessageCommand) => Reach(told, (string)args![1]!, (CancellationToken)args[3]!),
            "get_Sessions" => viewers,
            _ => null
        });
        var maintenance = Maintenance(paths, sessions, seen: held.Seen);
        var on = Task.Run(() => maintenance.TurnOnAsync("admin", Guid.Empty, "Back soon", "now", null));
        await held.Writing.WaitAsync();
        var asked = Task.Run(() => (maintenance.IsOn, Let: maintenance.Passes(new AuthorizationInfo { IsAuthenticated = true, Token = "viewer", DeviceId = "tv" }, "GET", "/UserViews", null), maintenance.PublicLine().Message, maintenance.Line().Unsaved));
        var answered = await Soon(asked);
        string? late = null;
        HealthReport? saving = null;
        if (answered)
        {
            SaveTried(maintenance, TimeSpan.FromSeconds(20));
            late = maintenance.Line().Unsaved;
            saving = await Health(paths, NoPlugins, NoStorage, maintenance: maintenance).CheckAsync(false);
            await TwoCopies.Until(() => told.Count == 2);
        }

        var toldMeanwhile = string.Join(",", told);
        held.Ends.Set();
        var line = await on;
        var seen = await asked;
        check("maint: while a save is under way, requests are still checked and refused", answered && seen is { IsOn: true, Let: false, Message: "Back soon" }, $"{answered} {seen}");
        check("maint: a save under way isn't told as one that failed, and is told as under way once it takes long",
            seen.Unsaved is null && late?.Contains("is still being saved. Jellyfin waits for that as it stops, but a crash before then, or a container stopped with too little time, turns it off", StringComparison.Ordinal) == true && line.Unsaved?.Contains("couldn't be saved: a restart turns it off", StringComparison.Ordinal) == true,
            $"{seen.Unsaved} / {late} / {line.Unsaved}");

        check("maint: ...and the viewers, refused from then on, are told at once", toldMeanwhile == "one,two", toldMeanwhile);
        var failedKey = AlertKey(await Health(paths, NoPlugins, NoStorage, maintenance: maintenance).CheckAsync(false));
        check("maint: an alert of a save under way and one of a save that failed are two (the first dismissed, the second still shows)",
            AlertKey(saving) is { } savingKey && failedKey is not null && savingKey != failedKey, $"{AlertKey(saving)} {failedKey}");

        await LateSaveChecks(check, paths, maintenance, held, failedKey);

        // Changed while a save is under way: the state last asked for is the one the file ends with.
        await Task.WhenAll(Enumerable.Range(0, 20).Select(i => Task.Run(() => i % 2 == 0 ? maintenance.TurnOnAsync("admin", Guid.Empty, "Number " + i, "now", null) : maintenance.TurnOffAsync("admin", Guid.Empty))));
        var now = maintenance.Line();
        var again = Maintenance(paths).Line();
        check("maint: changed from several pages at once, the file holds the state it ended in", now.Unsaved is null && again.On == now.On && again.Message == now.Message, $"{now.On} {now.Message} / {again.On} {again.Message} / {now.Unsaved}");
    }

    private static string? AlertKey(HealthReport? report) => report?.Findings.SingleOrDefault(f => f.Key?.StartsWith("maintenance:", StringComparison.Ordinal) == true)?.Key;

    // The same, a save that has failed before.
    private static async Task LateSaveChecks(Action<string, bool, string?> check, IApplicationPaths paths, MaintenanceService maintenance, HeldSave held, string? failedKey)
    {
        var file = Path.Combine(Plugin.StateFolder(paths), "maintenance.json");
        // The try a minute later: one at a time, and the check goes on without waiting for one under way.
        held.Ends.Reset();
        SaveTried(maintenance, TimeSpan.FromMinutes(2));
        var tick = Private(maintenance, "Tick");
        var first = Task.Run(tick);
        await held.Writing.WaitAsync();
        SaveTried(maintenance, TimeSpan.FromMinutes(2));
        var second = Task.Run(tick);
        var passed = await Soon(second);
        held.Ends.Set();
        await Task.WhenAll(first, second, Saved(maintenance));
        check("maint: the check every 5 seconds doesn't wait for a save under way (a thread each time)", passed && held.Writing.CurrentCount == 0, $"{passed} {held.Writing.CurrentCount}");

        // Another change after a save that failed: it isn't told as failed before its own has ended.
        held.Ends.Reset();
        var changing = Task.Run(() => maintenance.TurnOnAsync("admin", Guid.Empty, "Another", "now", null));
        await held.Writing.WaitAsync();
        var fresh = maintenance.Line();
        held.Ends.Set();
        var unsavedAgain = await changing;
        var changedKey = AlertKey(await Health(paths, NoPlugins, NoStorage, maintenance: maintenance).CheckAsync(false));
        check("maint: each change that couldn't be saved has an alert of its own", changedKey is not null && changedKey != failedKey, $"{failedKey} {changedKey}");
        check("maint: a change after a save that failed is told as failed only once its own save has", fresh is { Message: "Another", Unsaved: null } && unsavedAgain is { Unsaved: not null, Saving: false }, $"{fresh.Unsaved} / {unsavedAgain.Unsaved}");

        // Jellyfin stops while a save is under way, then after one that failed: the file ends with the state.
        held.Ends.Reset();
        var last = Task.Run(() => maintenance.TurnOnAsync("admin", Guid.Empty, "Last", "now", null));
        await held.Writing.WaitAsync();
        var stopping = maintenance.StopAsync(CancellationToken.None);
        var waits = !stopping.IsCompleted;
        held.Ends.Set();
        await Task.WhenAll(last, stopping);
        Directory.Delete(file);
        await maintenance.StopAsync(CancellationToken.None);
        check("maint: Jellyfin's stop waits for a save under way, and tries one that failed once more", waits && File.Exists(file) && File.ReadAllText(file).Contains("\"Last\"", StringComparison.Ordinal), $"{waits} {File.Exists(file)}");
    }

    // Turned off while the viewers are being told that it came on.
    private static async Task OffWhileTellingCheck(Action<string, bool, string?> check, string root)
    {
        var told = new List<string>();
        var stopped = new List<string>();
        var viewers = new[] { Playing("one"), Playing("two") };
        MaintenanceService? maintenance = null;
        maintenance = Maintenance(TwoCopies.PathsIn(root), Fake<ISessionManager>.Of((m, args) =>
        {
            switch (m.Name)
            {
                case "get_Sessions": return viewers;
                case nameof(ISessionManager.SendPlaystateCommand): return Reach(stopped, (string)args![1]!, CancellationToken.None);
                case nameof(ISessionManager.SendMessageCommand):
                    maintenance!.TurnOffAsync("admin", Guid.Empty).GetAwaiter().GetResult();
                    return Reach(told, (string)args![1]!, CancellationToken.None);
                default: return null;
            }
        }));
        await maintenance.TurnOnAsync("admin", Guid.Empty, "Back soon", "now", null);
        check("maint: turned off while it is coming on, no more viewers are told, and none is stopped", !maintenance.IsOn && told.Count == 1 && stopped.Count == 0, $"{maintenance.IsOn} {string.Join(",", told)} / {string.Join(",", stopped)}");
    }

    // A viewer's playback that ends just as maintenance mode comes on: its item is there at the first look, then gone.
    private static async Task EndingCheck(Action<string, bool, string?> check, string root)
    {
        var ending = Playing("one", connected: false);
        var viewers = Enumerable.Repeat(ending, 20000).ToArray(); // as many looks as that each time it comes on
        var maintenance = Maintenance(TwoCopies.PathsIn(root), Fake<ISessionManager>.Of((m, _) => m.Name == "get_Sessions" ? viewers : null));
        using var begun = new ManualResetEventSlim();
        using var stop = new CancellationTokenSource();
        var flicker = Task.Run(() =>
        {
            var item = ending.NowPlayingItem;
            begun.Set();
            while (!stop.IsCancellationRequested)
            {
                ending.NowPlayingItem = null;
                ending.NowPlayingItem = item;
            }
        });
        begun.Wait();
        string? threw = null;
        var looks = 0;
        try
        {
            for (; looks < 3; looks++)
            {
                await maintenance.TurnOnAsync("admin", Guid.Empty, "Back soon", "finish", null);
                await maintenance.TurnOffAsync("admin", Guid.Empty);
            }
        }
        catch (NullReferenceException ex)
        {
            threw = ex.Message;
        }
        finally
        {
            stop.Cancel();
            await flicker;
        }

        check("maint: a playback that ends as maintenance mode comes on doesn't stop it halfway", threw is null, $"{looks} {threw}");
    }

    // The restarts' history and the tasks' failures, their files held up as in SlowSaveChecks: neither is waited for by
    // what only looks at them, or by the task that ends.
    private static async Task SlowFilesChecks(Action<string, bool, string?> check, string root)
    {
        var paths = TwoCopies.PathsIn(root);
        foreach (var file in new[] { "history.json", "failing-tasks.json" })
        {
            Directory.CreateDirectory(Path.Combine(Plugin.StateFolder(paths), file));
        }

        using var held = new HeldSave();

        var history = new RestartHistory(Plugin.StateFolder(paths), new Lines<RestartHistory>([], held.Seen));
        var adding = Task.Run(() => history.Add(new RestartEntry { StartedUtc = DateTime.UtcNow, ReadyUtc = DateTime.UtcNow, Kind = "first" }));
        await held.Writing.WaitAsync();
        var looked = Task.Run(() => history.Entries.Count);
        var seen = await Soon(looked);
        var finishing = history.FinishAsync();
        var waits = !finishing.IsCompleted;
        held.Ends.Set();
        await Task.WhenAll(adding, finishing);
        check("history: while its file is being written, the history can be read, and Jellyfin's stop waits for it", seen && await looked == 1 && waits, $"{seen} {waits}");

        held.Ends.Reset();
        EventHandler<TaskCompletionEventArgs>? completed = null;
        var result = new TaskResult { Status = TaskCompletionStatus.Failed, StartTimeUtc = DateTime.UtcNow, EndTimeUtc = DateTime.UtcNow };
        var scan = Fake<IScheduledTaskWorker>.Of((m, _) => m.Name switch { "get_Id" => "scan", "get_Name" => "Scan", "get_LastExecutionResult" => result, _ => null });
        var health = Health(paths, NoPlugins, NoStorage, seen: held.Seen, tasks: Fake<ITaskManager>.Of((m, args) =>
        {
            completed = m.Name == "add_TaskCompleted" ? (EventHandler<TaskCompletionEventArgs>)args![0]! : completed;
            return m.Name == "get_ScheduledTasks" ? new[] { scan } : null;
        }));
        await health.StartAsync(CancellationToken.None);
        var ending = Task.Run(() => completed!(null, new TaskCompletionEventArgs(scan, result)));
        await held.Writing.WaitAsync();
        var checking = Task.Run(() => health.CheckAsync(false));
        var both = Task.WhenAll(ending, checking);
        var ended = await Soon(both);
        held.Ends.Set();
        await both;
        await Saved(health, "_failingFile");

        // The task succeeds, and Jellyfin stops before that is saved.
        held.Ends.Reset();
        while (held.Writing.Wait(0))
        {
            // the saves before
        }

        result = new TaskResult { Status = TaskCompletionStatus.Completed, StartTimeUtc = DateTime.UtcNow, EndTimeUtc = DateTime.UtcNow };
        completed!(null, new TaskCompletionEventArgs(scan, result));
        await held.Writing.WaitAsync();
        var stopping = health.StopAsync(CancellationToken.None);
        var stopWaits = !stopping.IsCompleted;
        held.Ends.Set();
        await stopping;
        health.Dispose();
        check("health: Jellyfin's stop waits for the save of a task that fails no more", stopWaits, null);
        check("health: while the failing tasks' file is being written, a task ends and the health check goes on", ended && (await checking).FailedTasks.Count == 1, $"{ended}");
    }

    // Jellyfin's plugin list read while an install changes it (its plugin manager hands out its own plain list).
    private static async Task PluginListChecks(Action<string, bool, string?> check, string root)
    {
        var paths = TwoCopies.PathsIn(root);
        var changing = Fake<IPluginManager>.Of((m, _) => m.Name == "get_Plugins" ? new ChangingList() : null);
        string? snapshotError = null, healthError = null;
        List<Finding> found = [];
        try
        {
            Restart(paths, changing, false).Snapshot();
        }
        catch (Exception ex)
        {
            snapshotError = ex.Message;
        }

        try
        {
            found = (await Health(paths, changing, NoStorage).CheckAsync()).Findings;
        }
        catch (Exception ex)
        {
            healthError = ex.Message;
        }

        check("plugins: Jellyfin's plugin list changing as it is read doesn't fail the Restart dialog's snapshot or the health check",
            snapshotError is null && healthError is null, $"{snapshotError} | {healthError}");
        check("health: a plugin list that couldn't be read is said, not taken for no plugins", found.Any(f => f.Area == "Plugins" && f.Text.Contains("weren't checked", StringComparison.Ordinal)),
            string.Join(" | ", found.Select(f => f.Text)));

        // A start that didn't follow a clean stop reads the list too, to note the plugins that failed to load: not while
        // it can't be read (noted then, "none failed" would stay in the history for good), and once it can. The server is
        // ready all the same: Ping, the plan's checks and the start's ready time don't wait on the list.
        TwoCopies.StateFile(root, "history.json", "[]");
        var list = new ChangingList(Broken);
        var restart = Restart(paths, Fake<IPluginManager>.Of((m, _) => m.Name == "get_Plugins" ? list : null), true);
        var pingApi = new ServerControlController(restart, Maintenance(paths), Health(paths, NoPlugins, NoStorage))
        {
            ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() }
        };
        restart.Schedule(RestartPlan.Idle(DateTime.UtcNow, "admin")); // its first check marks the server idle since then
        await restart.StartAsync(CancellationToken.None);
        await TwoCopies.Until(() => list.Reads >= 3); // its first tick reads the list, three tries

        await Task.Delay(200); // and would note the start straight after
        var notedWhileChanging = restart.History.Entries.Count;
        var readyWhileChanging = restart.ReadyUtc;
        var pingWhileChanging = (pingApi.Ping() as OkObjectResult)?.Value?.ToString();
        var idleSince = restart.Plan?.IdleSinceUtc;
        restart.Cancel();
        check("restart: the server is ready while Jellyfin's plugin list changes as it is read: Ping says so, and an idle restart's checks run (they wait on the ready time)",
            readyWhileChanging is not null && pingWhileChanging?.Contains("ready = True", StringComparison.Ordinal) == true && idleSince is not null,
            $"ready={readyWhileChanging} ping={pingWhileChanging} idle since={idleSince}");
        list.Changing = false;
        await TwoCopies.Until(() => restart.History.Entries.Count > 0); // the next tick notes it

        await restart.StopAsync(CancellationToken.None);
        restart.Dispose();
        var noted = restart.History.Entries.SingleOrDefault();
        check("plugins: a start isn't noted while Jellyfin's plugin list changes as it is read (\"none failed\" would stay in the history), and is noted with the plugin that failed, and the ready time from before, once the list reads",
            notedWhileChanging == 0 && noted is { Kind: "unexpected" } && string.Join(",", noted.FailedPlugins) == "Broken 1.0.0.0" && noted.ReadyUtc == readyWhileChanging,
            $"while changing: noted={notedWhileChanging} ready={readyWhileChanging}; then {string.Join(" | ", restart.History.Entries.Select(e => $"{e.Kind} {string.Join(",", e.FailedPlugins)} ready={e.ReadyUtc:O}"))}");
    }

    // A drive or share that doesn't answer for longer than StorageWait, with Jellyfin's log on it too: the look gives up on
    // both then, not on one after the other, and the threads they hold are let go once the test is done.
    private static async Task<(HealthReport Report, TimeSpan Waited)> Timeout(string root)
    {
        // Not disposed: the storage check's thread may still be inside Wait when it is set.
        var answer = new ManualResetEventSlim();
        var hung = StorageAsked(() => answer.Wait(TimeSpan.FromSeconds(60)));
        var health = Health(LogAsked(root, () => answer.Wait(TimeSpan.FromSeconds(60))), NoPlugins, hung, drives: new DriveReads { Silence = HealthService.StorageWait });
        var started = Stopwatch.StartNew();
        try
        {
            var report = await health.CheckAsync();
            return (report, started.Elapsed);
        }
        finally
        {
            answer.Set();
        }
    }

    // Reads of a drive that doesn't answer (DriveReads), and the Server log page's on one.
    private static async Task DriveChecks(Action<string, bool, string?> check, string root)
    {
        using var answer = new ManualResetEventSlim();
        var silence = TimeSpan.FromMilliseconds(200);
        var drives = new DriveReads { Silence = silence };
        var begun = 0;
        int Hang(Action heard)
        {
            Interlocked.Increment(ref begun);
            answer.Wait(TimeSpan.FromSeconds(60));
            return 1;
        }

        // What the read gives, or null when the drive is silent.
        async Task<int?> AskAsync(DriveReads asked, string what, Func<Action, int> work, TimeSpan? limit = null)
        {
            try
            {
                return await asked.ReadAsync(what, work, limit);
            }
            catch (DriveSilentException)
            {
                return null;
            }
        }

        async Task<bool> SilentAsync(string what, Func<Action, int> work) => await AskAsync(drives, what, work) is null;

        // Asked again and again for 16 times the silence: begun at 0, then at about 1, 2, 4 and 8 times, or later.
        var started = Stopwatch.StartNew();
        var first = await SilentAsync("a", Hang);
        var gaveUpAfter = started.Elapsed;
        var asks = 1;
        var all = first;
        while (started.Elapsed < silence * 16)
        {
            all &= await SilentAsync("a", Hang);
            asks++;
            await Task.Delay(5);
        }

        check("drive: a read of one that says nothing is given up on once it has been silent long enough", first && gaveUpAfter >= silence - TimeSpan.FromMilliseconds(20), $"{first} after {gaveUpAfter.TotalMilliseconds:0} ms");
        check("drive: asked again and again while it is silent, few reads are begun, each after as long again", all && begun is >= 2 and <= 6 && asks > begun * 3, $"{begun} begun of {asks}");
        var other = await drives.ReadAsync("b", _ => 2, TimeSpan.FromSeconds(10)); // enough on a busy machine
        check("drive: another thing is read meanwhile", other == 2, null);

        var capped = new DriveReads { Silence = silence, Longest = silence };
        begun = 0;
        for (var asking = Stopwatch.StartNew(); asking.Elapsed < silence * 16; await Task.Delay(5))
        {
            await AskAsync(capped, "a", Hang);
        }

        check("drive: silent for long, it is still asked again each time the longest wait has passed", begun is >= 8 and <= 17, $"{begun} begun");

        // The share mounted anew: the reads from before never return, but one begun since does, and then each is read at once.
        var again = false;
        for (var i = 0; i < 2000 && !again; i++)
        {
            again = !await SilentAsync("a", _ => 1);
            await Task.Delay(5);
        }

        var atOnce = !await SilentAsync("a", _ => 1) && !await SilentAsync("a", _ => 1);
        check("drive: one that answers again while the old reads still wait is read again, then each time asked", again && atOnce && !answer.IsSet, $"{again} {atOnce}");

        // A failure is an answer too: a silence after it starts from nothing, whatever still waits from the one before.
        await SilentAsync("f", Hang);
        string? failure = null;
        try
        {
            await drives.ReadAsync<int>("f", _ => throw new IOException("unreadable"));
        }
        catch (IOException ex)
        {
            failure = ex.Message;
        }

        check("drive: a read that fails says why, not that the drive is silent", failure == "unreadable", failure);
        await Task.Delay(silence * 3);
        await SilentAsync("f", Hang);
        begun = 0;
        await SilentAsync("f", Hang);
        check("drive: silent anew after a read that failed, it is asked again as soon as the first time", begun == 1, $"{begun}");

        // One given up on after a later one was answered: the drive isn't silent, so the one after it isn't refused while another goes on.
        var early = SilentAsync("g", Hang);
        await Task.Delay(silence / 4);
        await drives.ReadAsync("g", _ => 1, TimeSpan.FromSeconds(10));
        var lost = await early;
        using var more = new ManualResetEventSlim();
        var longer = drives.ReadAsync("g", _ => more.Wait(TimeSpan.FromSeconds(60)), TimeSpan.FromMinutes(2));
        int? beside = await drives.ReadAsync("g", _ => 2, TimeSpan.FromSeconds(10));
        more.Set();
        check("drive: one that answered a later read isn't taken as silent for an earlier one", lost && beside == 2 && await longer, $"{lost} {beside}");

        // Unless the earlier one heard from the drive after that, and then no more.
        using var go = new ManualResetEventSlim();
        var heardLast = AskAsync(
            drives,
            "h",
            heard =>
            {
                go.Wait(TimeSpan.FromSeconds(60));
                heard();
                return Hang(heard);
            },
            TimeSpan.FromSeconds(2)); // enough on a busy machine
        await drives.ReadAsync("h", _ => 1, TimeSpan.FromSeconds(10));
        go.Set();
        lost = await heardLast is null;
        using var still = new ManualResetEventSlim();
        longer = drives.ReadAsync("h", _ => still.Wait(TimeSpan.FromSeconds(60)), TimeSpan.FromMinutes(2));
        beside = await AskAsync(drives, "h", _ => 2);
        still.Set();
        check("drive: silent since an earlier read last heard from it: one is begun, others wait for it", lost && beside is null && await longer, $"{lost} {beside}");

        var slow = await AskAsync(new DriveReads { Silence = TimeSpan.FromSeconds(1) }, "c", heard =>
        {
            for (var i = 0; i < 15; i++)
            {
                Thread.Sleep(100);
                heard();
            }

            return 3;
        });
        check("drive: one that is slow but goes on answering is read to the end", slow == 3, $"{slow}");

        // The Server log page's requests: 504 when the drive is silent, for the files and for a file.
        var silent = LogApi(LogAsked(root, () => answer.Wait(TimeSpan.FromSeconds(60))), new DriveReads { Silence = silence });
        var files = (await silent.Files()).Result as ObjectResult;
        var file = (await silent.Read("log_20261207.log", null, null, null, null, null, null, null)).Result as ObjectResult;
        check("log: a drive that doesn't answer: 504 for the files and for a file", files?.StatusCode == 504 && file?.StatusCode == 504, $"{files?.StatusCode} {file?.StatusCode}");
        answer.Set();

        // One that can't be read, or not listed (here a link to itself): said, as an empty folder would be nothing wrong.
        var denied = LogApi(LogAsked(root, () => throw new UnauthorizedAccessException("denied")));
        var deniedFiles = (await denied.Files()).Result as ObjectResult;
        var deniedFile = (await denied.Read("log_20261207.log", null, null, null, null, null, null, null)).Result as ObjectResult;
        var unlisted = TwoCopies.PathsIn(Path.Combine(root, "unlisted"));
        Directory.CreateDirectory(Path.GetDirectoryName(unlisted.LogDirectoryPath) ?? root);
        Directory.CreateSymbolicLink(unlisted.LogDirectoryPath, unlisted.LogDirectoryPath);
        var unlistedFiles = (await LogApi(unlisted).Files()).Result as ObjectResult;
        var unlistedFile = (await LogApi(unlisted).Read("log_20261207.log", null, null, null, null, null, null, null)).Result as ObjectResult;
        var noFolder = (await LogApi(TwoCopies.PathsIn(Path.Combine(root, "no-folder"))).Files()).Value;
        check("log: a folder or file that can't be read: 500, for the files too; one that isn't there has no files",
            deniedFiles?.StatusCode == 500 && deniedFile?.StatusCode == 500 && unlistedFiles?.StatusCode == 500 && unlistedFile?.StatusCode == 500 && noFolder is { Length: 0 },
            $"{deniedFiles?.StatusCode} {deniedFile?.StatusCode} {unlistedFiles?.StatusCode} {unlistedFile?.StatusCode} {noFolder?.Length}");
        List<string> told = new();
        var failing = true;
        var followedFailing = LogApi(LogAsked(Path.Combine(root, "told"), () => { if (failing) { throw new IOException("gone bad"); } }), logged: told);
        await followedFailing.Files();
        await followedFailing.Files();
        var toldOnce = told.Count;
        failing = false;
        await followedFailing.Files();
        failing = true;
        await followedFailing.Files();
        check("log: a log that can't be read is logged once, not at every follow, and again once it was read since", toldOnce == 1 && told.Count == 2, $"{toldOnce} {string.Join(" | ", told)}");

        // A file whose size can't be read is listed without it, and stays the newest by its name; or the one followed.
        var some = Directory.CreateDirectory(Path.Combine(root, "some")).FullName;
        File.WriteAllText(Path.Combine(some, "log_20261207.log"), "x");
        File.WriteAllText(Path.Combine(some, "log_20261206.log"), "xy");
        List<LogFileLine> Listed(string bad) => LogReader.Files(some, _ => true, () => { }, path => path.EndsWith(bad, StringComparison.Ordinal) ? throw new UnauthorizedAccessException("bad") : (new FileInfo(path).Length, new FileInfo(path).LastWriteTimeUtc)).ToList();
        var today = Listed("07.log");
        var newest = LogReader.Newest(today);
        File.Move(Path.Combine(some, "log_20261207.log"), Path.Combine(some, "own.log"));
        File.Move(Path.Combine(some, "log_20261206.log"), Path.Combine(some, "other.log"));
        var stays = LogReader.Newest(Listed("own.log"), "own.log");
        check("log: a file whose size can't be read is listed without it, and is still the newest, or the one followed",
            string.Join(",", today.Select(f => f.Name + "=" + f.Size).Order()) == "log_20261206.log=2,log_20261207.log=" && newest == "log_20261207.log" && stays == "own.log", $"{string.Join(",", today.Select(f => f.Name + f.Size))} {newest} {stays}");

        // Over the API too: the file put in its place answers Replaced to the mark of an entry of the one before.
        var folder = Directory.CreateDirectory(TwoCopies.PathsIn(root).LogDirectoryPath).FullName;
        var path = Path.Combine(folder, "log_20261207.log");
        var at = new DateTime(2026, 12, 7, 8, 0, 0, DateTimeKind.Utc);
        File.WriteAllText(path, Error(at, "INF", "one") + Error(at, "INF", "two"));
        var api = LogApi(TwoCopies.PathsIn(root));
        var page = (await api.Read("log_20261207.log", null, null, null, null, null, null, null)).Value;
        var same = (await api.Read("log_20261207.log", null, null, null, page?.Last, null, page?.LastMark, null)).Value;
        File.WriteAllText(path, string.Concat(Enumerable.Range(0, 9).Select(i => Error(at, "INF", "new" + i))));
        var replaced = (await api.Read("log_20261207.log", null, null, null, page?.Last, null, page?.LastMark, null)).Value;
        var gone = (await api.Read("log_20261206.log", null, null, null, 0, null, "m", null)).Value;
        check("log: following a file that is gone names the newest", gone is { Gone: true, Newest: "log_20261207.log" }, gone?.Newest);
        var odd = (await api.Read("a\0.log", null, null, null, null, null, null, null)).Result as BadRequestObjectResult;
        var longName = (await api.Read(new string('é', 200) + ".log", null, null, null, null, null, null, null)).Value;
        check("log: a name no file can have is refused, or not there", odd is not null && longName is { Gone: true }, $"{odd} {longName}");
        var away = (await LogApi(TwoCopies.PathsIn(Path.Combine(root, "no-folder"))).Read("log_20261207.log", null, null, null, null, null, null, null)).Result as ObjectResult;
        check("log: a file whose folder is away isn't said to be gone: 500", away?.StatusCode == 500, $"{away?.StatusCode}");
        var missing = (await api.Read("log_20261208.log", null, null, null, null, null, null, null)).Value;
        var path2 = (await api.Read("../config/system.xml", null, null, null, null, null, null, null)).Result;
        check("log: following says when another file was put in its place, a larger one too", same is { Replaced: false, Newest: "log_20261207.log" } && replaced is { Replaced: true } && replaced.Size > page?.Size, $"{same?.Replaced} {replaced?.Replaced}");
        check("log: a file that isn't there is said to be gone, and a path refused", missing is { Gone: true, Newest: "log_20261207.log" } && path2 is BadRequestObjectResult, $"{missing?.Newest} {path2}");
    }

    private static async Task HealthChecks(Action<string, bool, string?> check, string root)
    {
        // A drive or share that doesn't answer: two looks while the first check hangs share it, rather than each hold a
        // thread of its own for as long as it hangs.
        var calls = 0;
        using var answer = new ManualResetEventSlim();
        var hung = StorageAsked(() =>
        {
            Interlocked.Increment(ref calls);
            answer.Wait(TimeSpan.FromSeconds(30));
        });
        var health = Health(TwoCopies.PathsIn(root), NoPlugins, hung);
        var first = health.CheckAsync();
        var second = health.CheckAsync();
        answer.Set();
        var reports = await Task.WhenAll(first, second);
        check("health: a look while the storage check still runs waits on that one rather than start another",
            calls == 1 && reports.All(r => !r.StorageTimedOut), $"storage checks={calls}");

        // Jellyfin's storage call is one, silent until it has asked every disk, asleep perhaps: longer than a drive may be otherwise.
        var waking = StorageAsked(() => Thread.Sleep(600));
        var woken = await Health(TwoCopies.PathsIn(root), NoPlugins, waking, drives: new DriveReads { Silence = TimeSpan.FromMilliseconds(200) }).CheckAsync(false);
        check("health: a storage check that takes longer than a drive may be silent is waited for", !woken.StorageTimedOut, null);

        // A read of the log that hangs may do so for good (its share mounted anew meanwhile), so once its drive has been silent
        // for long enough, a look reads it itself.
        var reads = 0;
        using var logAnswer = new ManualResetEventSlim();
        var remounted = Health(LogAsked(root, () =>
        {
            if (Interlocked.Increment(ref reads) == 1)
            {
                logAnswer.Wait(TimeSpan.FromSeconds(30));
            }
        }), NoPlugins, NoStorage, drives: new DriveReads { Silence = TimeSpan.FromMilliseconds(500) });
        var gaveUp = await remounted.CheckAsync();
        var afterwards = await remounted.CheckAsync();
        check("health: a look after one whose read of the log hangs for good reads the log itself", gaveUp.LogTimedOut && !gaveUp.LogSlow && !afterwards.LogTimedOut && !logAnswer.IsSet,
            $"first timed out={gaveUp.LogTimedOut} slow={gaveUp.LogSlow}, then timed out={afterwards.LogTimedOut}");
        logAnswer.Set();

        // A read too late for its look that failed in the end isn't the next look's: that one reads the log itself.
        var failingReads = 0;
        var failsLate = Health(LogAsked(root, () =>
        {
            if (Interlocked.Increment(ref failingReads) == 1)
            {
                Thread.Sleep(300);
                throw new NotSupportedException("unreadable");
            }
        }), NoPlugins, NoStorage);
        failsLate.LogWait = TimeSpan.FromMilliseconds(100);
        var tooLate = await failsLate.CheckAsync();
        await Task.Delay(600);
        var anew = await failsLate.CheckAsync();
        check("health: a read of the log that failed after its look gave up isn't the next look's", tooLate.LogTimedOut && !anew.LogTimedOut && failingReads > 1, $"{tooLate.LogTimedOut} {anew.LogTimedOut} {failingReads}");

        // A log on a drive that is only slow: the look says it is still being read, and the next one has it, from the same read.
        var slowReads = 0;
        var slowRoot = Path.Combine(root, "slow-log");
        var slowLogs = Directory.CreateDirectory(TwoCopies.PathsIn(slowRoot).LogDirectoryPath).FullName;
        var written = DateTime.UtcNow.AddMinutes(-5);
        File.WriteAllText(Path.Combine(slowLogs, $"log_{DateTime.Now:yyyyMMdd}.log"), Error(written, "ERR", "on a slow drive"));
        var slow = Health(LogAsked(slowRoot, () =>
        {
            if (Interlocked.Increment(ref slowReads) == 1)
            {
                Thread.Sleep(400);
            }
        }), NoPlugins, NoStorage);
        slow.LogWait = TimeSpan.FromMilliseconds(100);
        var stillReading = (await Task.WhenAll(slow.CheckAsync(), slow.CheckAsync()))[1];
        await Task.Delay(1000); // both looks wait on one read
        var asksBefore = slowReads;
        var readMeanwhile = await slow.CheckAsync();
        check("health: a log on a slow drive: the look says it is still being read, and the next one has it, without reading it again",
            stillReading.LogTimedOut && stillReading.LogSlow && stillReading.Findings.Single(f => f.Area == "Log").Text.StartsWith("The server's log is still being read", StringComparison.Ordinal)
            && !readMeanwhile.LogTimedOut && readMeanwhile.LogReadUtc < readMeanwhile.CheckedUtc && readMeanwhile.LogErrors.Single().Message == "on a slow drive" && asksBefore == 2 && slowReads == asksBefore,
            $"first timed out={stillReading.LogTimedOut} slow={stillReading.LogSlow}; then timed out={readMeanwhile.LogTimedOut} errors={readMeanwhile.LogErrors.Count} reads={asksBefore}/{slowReads}");

        // One that joins that read while it still goes on has it for the earlier look too.
        var joinedReads = 0;
        var joined = Health(LogAsked(slowRoot, () =>
        {
            if (Interlocked.Increment(ref joinedReads) == 1)
            {
                Thread.Sleep(1000);
            }
        }), NoPlugins, NoStorage);
        joined.LogWait = TimeSpan.FromMilliseconds(100);
        var began = (await joined.CheckAsync()).CheckedUtc;
        joined.LogWait = TimeSpan.FromSeconds(30);
        var joining = await joined.CheckAsync();
        check("health: a look that joins an earlier look's read of the log says so", joining.LogErrors.Count == 1 && joining.LogReadUtc == began && joinedReads == 2, $"{joining.LogErrors.Count} {joining.LogReadUtc:O} {began:O} {joinedReads}");

        // The log read while the storage check runs: a slow drive or share doesn't add its wait to the log's. Each waits
        // here for the other to have begun, so in either order, one after the other, the
        // first one's wait runs out.
        using var logAsked = new ManualResetEventSlim();
        using var storageAsked = new ManualResetEventSlim();
        bool logSawStorage = false, storageSawLog = false;
        var askingPaths = LogAsked(root, () =>
        {
            if (!logAsked.IsSet)
            {
                logAsked.Set();
                logSawStorage = storageAsked.Wait(TimeSpan.FromSeconds(5));
            }
        });
        var waitsForLog = StorageAsked(() =>
        {
            storageAsked.Set();
            storageSawLog = logAsked.Wait(TimeSpan.FromSeconds(5));
        });
        var overlapped = await Health(askingPaths, NoPlugins, waitsForLog).CheckAsync();
        check("health: the log is read while the storage check runs (a slow drive adds nothing to the log's wait)", logSawStorage && storageSawLog && !overlapped.StorageTimedOut, $"the log saw the storage check begin: {logSawStorage}, the storage check saw the log: {storageSawLog}");

        // A plugin just updated: Jellyfin marks it in memory only, its manifest saying it is active.
        var updated = new LocalPlugin("/plugins/New_2.0.0.0", true, new PluginManifest { Id = Guid.NewGuid(), Name = "New", Version = "2.0.0.0", Status = PluginStatus.Active }) { RestartRequired = true };
        var withUpdate = await Health(TwoCopies.PathsIn(root), Fake<IPluginManager>.Of((m, _) => m.Name == "get_Plugins" ? new[] { updated } : null), NoStorage).CheckAsync(false);
        check("health: a plugin updated since Jellyfin started waits for a restart",
            withUpdate.Findings.Any(f => f.Area == "Plugins" && f.Text.StartsWith("New 2.0.0.0 waits for a restart", StringComparison.Ordinal)), string.Join(" | ", withUpdate.Findings.Select(f => f.Text)));

        // A day's log rolled over at 100 MB: the errors in its newest part, and in the part before (right after the roll,
        // the errors written just before it).
        var logs = Path.Combine(root, "log");
        Directory.CreateDirectory(logs);
        var now = DateTime.UtcNow;
        var day = TimeZoneInfo.ConvertTimeFromUtc(now, TimeZoneInfo.Local).ToString("yyyyMMdd", CultureInfo.InvariantCulture); // the files' date is the server's own
        File.WriteAllText(Path.Combine(logs, $"log_{day}.log"), Error(now.AddMinutes(-30), "ERR", "In the full part"));
        File.WriteAllText(Path.Combine(logs, $"log_{day}_001.log"), Error(now.AddMinutes(-2), "FTL", "Just before the roll"));
        File.WriteAllText(Path.Combine(logs, $"log_{day}_002.log"), Error(now.AddMinutes(-1), "ERR", "In the newest part"));
        var rolled = await Health(TwoCopies.PathsIn(root), NoPlugins, NoStorage).CheckAsync();
        var rolledErrors = string.Join(" | ", rolled.LogErrors.Select(g => g.Message));
        check("health: a day's log rolled over (log_yyyyMMdd_001.log): its newest part read", rolled.LogErrors.Any(g => g.Message == "In the newest part"), rolledErrors);
        check("health: right after a roll, the fatal error written just before it (in the part before the newest) is reported",
            rolled.LogErrors.Any(g => g.Fatal && g.Message == "Just before the roll") && rolled.Findings.Any(f => f.Area == "Log" && f.Level == Level.Error), rolledErrors);

        const string Json = "{\"@t\":\"2026-12-07T08:00:00Z\",\"@l\":\"Error\",\"@m\":\"Failed\"}\n";
        async Task<HealthReport> WithLog(string folder, string name, string? text, DateTime? written = null)
        {
            var at = Path.Combine(root, folder);
            Directory.CreateDirectory(Path.Combine(at, "log"));
            if (text is not null)
            {
                File.WriteAllText(Path.Combine(at, "log", name), text);
                File.SetLastWriteTimeUtc(Path.Combine(at, "log", name), written ?? now);
            }

            return await Health(TwoCopies.PathsIn(at), NoPlugins, NoStorage).CheckAsync();
        }

        // The page shows when the newest entry read was written, whatever was found: here in minutes before now.
        string Newest(HealthReport r) => r.LogNewestUtc is { } at ? Math.Round((now - at).TotalMinutes).ToString(CultureInfo.InvariantCulture) : "none";
        var none = await WithLog("log-none", string.Empty, null);
        var json = await WithLog("log-json", $"log_{day}.log", Json);
        var empty = await WithLog("log-empty", $"log_{day}.log", string.Empty);
        var unread = new[] { none, json, empty };
        check("health: no log, an empty one or one in another format: no newest entry, and no finding (a server that logs only errors)",
            unread.All(r => Newest(r) == "none" && r.LogErrors.Count == 0 && r.Findings.All(f => f.Area != "Log")), string.Join(" ", unread.Select(Newest)));
        // Logging moved elsewhere early yesterday: the day's log is there, with entries all older than 24 hours.
        var yesterday = TimeZoneInfo.ConvertTimeFromUtc(now.AddHours(-24), TimeZoneInfo.Local).ToString("yyyyMMdd", CultureInfo.InvariantCulture);
        var moved = await WithLog("log-moved", $"log_{yesterday}.log", Error(now.AddHours(-25), "ERR", "The last here"), now.AddHours(-25));
        check("health: a log that ended over 24 hours ago: its last entry's time, and no error", Newest(moved) == "1500" && moved.LogErrors.Count == 0, Newest(moved));
        var renamed = await WithLog("log-renamed", "jellyfin.log", Error(now.AddMinutes(-3), "ERR", "Under its own name"));
        check("health: a log under another name is read", Newest(renamed) == "3" && renamed.LogErrors.Count == 1, Newest(renamed));
        // The format changed during the day, in the same file: lines that aren't entries, or only look like one, come last.
        var changed = await WithLog("log-changed", $"log_{day}.log", Error(now.AddMinutes(-60), "ERR", "The last text") + "   at Some.Stack()\n[2001:db8::1] - no entry - [x] [y]\n" + Json +
            Error(now.AddMinutes(-9), "Information", "Longer level"));
        check("health: a log that goes on in another format: the newest entry is the last in Jellyfin's", Newest(changed) == "60" && changed.LogErrors.Count == 1, Newest(changed));

        // A log longer than what is read of it: its end is.
        var line = Error(now.AddHours(-2), "INF", new string('x', 1000));
        var filler = string.Concat(Enumerable.Repeat(line, (HealthService.LogTailBytes / line.Length) + 10));
        var cut = await WithLog("log-cut", $"log_{day}.log", Error(now.AddHours(-3), "ERR", "Left out") + filler + Error(now.AddMinutes(-5), "ERR", "At the end"));
        check("health: a long log: its end is read", Newest(cut) == "5" && cut.LogErrors.Select(g => g.Message).SequenceEqual(new[] { "At the end" }), Newest(cut) + " " + string.Join(",", cut.LogErrors.Select(g => g.Message)));
        // One another program holds shut (as no other reader is let in), beside one that is read.
        await WithLog("log-shut", $"log_{yesterday}.log", Error(now.AddHours(-20), "INF", "Yesterday"));
        HealthReport shut;
        using (new FileStream(Path.Combine(root, "log-shut", "log", $"log_{day}.log"), FileMode.Create, FileAccess.Write, FileShare.None))
        {
            shut = await Health(TwoCopies.PathsIn(Path.Combine(root, "log-shut")), NoPlugins, NoStorage).CheckAsync();
        }

        check("health: a log that can't be opened: the newest entry is the last of the one before", Newest(shut) == "1200", Newest(shut));

        // Rolled hourly by a logging.json of one's own: 24 files of 1 MB, of which the newest 16 MB are read.
        HealthReport hourly = new();
        for (var i = 23; i >= 0; i--)
        {
            hourly = await WithLog("log-hourly", $"jellyfin-{i:00}.log", Error(now.AddHours(-i), "ERR", i < 12 ? "Lately" : i > 20 ? "Long since" : "Between") + string.Concat(Enumerable.Repeat(line, 1000)), now.AddHours(-i));
        }

        var hourlyErrors = string.Join(",", hourly.LogErrors.Select(g => $"{g.Message} x{g.Count}"));
        check("health: of many logs, the newest are read, 16 MB in all", Newest(hourly) == "0" && hourlyErrors.StartsWith("Lately x12,Between x", StringComparison.Ordinal) && !hourlyErrors.Contains("Long since", StringComparison.Ordinal),
            Newest(hourly) + " " + hourlyErrors);

        // Rolled by the minute: many small files, all read.
        var minutes = Directory.CreateDirectory(Path.Combine(root, "log-minutes", "log")).FullName;
        for (var i = 0; i < 300; i++)
        {
            var file = Path.Combine(minutes, $"jellyfin-{i:00}.log");
            File.WriteAllText(file, Error(now.AddMinutes(-i), i == 299 ? "FTL" : "INF", "Minute"));
            File.SetLastWriteTimeUtc(file, now.AddMinutes(-i));
        }

        var byMinute = await Health(TwoCopies.PathsIn(Path.Combine(root, "log-minutes")), NoPlugins, NoStorage).CheckAsync();
        check("health: a log rolled by the minute: every file of the day is read", byMinute.LogFatal == 1, $"{byMinute.LogFatal}");

        // A noisy day: a fatal error in the morning, then more distinct errors than the page lists. The fatal error is
        // still said, and once: Jellyfin logged the same message as an error first.
        var noisy = new System.Text.StringBuilder()
            .Append(Error(now.AddHours(-10), "ERR", "Database is locked"))
            .Append(Error(now.AddHours(-10).AddMinutes(1), "FTL", "Database is locked"));
        for (var i = 0; i < 60; i++)
        {
            noisy.Append(Error(now.AddHours(-8).AddMinutes(i), "ERR", $"Failure in part {(char)('a' + (i / 26))}{(char)('a' + (i % 26))}"));
        }

        var noisyReport = await WithLog("noisy", $"log_{day}.log", noisy.ToString());
        check("health: a fatal error older than the errors the page lists is still said, and an error logged as fatal too counts once",
            noisyReport.LogErrors.Count == 50 && noisyReport.Findings.Any(f => f.Area == "Log" && f.Text == "Found a fatal error in the log's last 24 hours."),
            $"{noisyReport.LogErrors.Count} groups; " + string.Join(" | ", noisyReport.Findings.Where(f => f.Area == "Log").Select(f => f.Text)));

        // Jellyfin makes the image cache when it first resizes an image, and deletes it once it is empty: not missing
        // while the cache folder is there. A library's folder that isn't there is.
        var cacheRoot = Path.Combine(root, "cache");
        Directory.CreateDirectory(cacheRoot);
        FolderStorageInfo NotMeasured(string path) => new() { Path = path, ResolvedPath = path, FreeSpace = -1, UsedSpace = -1 };
        FolderStorageInfo At(string path) => new() { Path = path, ResolvedPath = path, FreeSpace = 100 * HealthRules.GB, UsedSpace = 100 * HealthRules.GB, DeviceId = "disk" };
        ISystemManager Folders(string cache)
        {
            var storage = Storage();
            storage.CacheFolder = At(cache);
            storage.ImageCacheFolder = NotMeasured(Path.Combine(cache, "images")); // not there: as Jellyfin measures it
            storage.Libraries = new[] { new LibraryStorageInfo { Id = Guid.NewGuid(), Name = "Shows", Folders = new[] { At(Path.Combine(root, "shows")) } } };
            return Fake<ISystemManager>.Of((m, _) => m.Name == nameof(ISystemManager.GetSystemStorageInfo) ? storage : null);
        }

        // A folder that is there, whose free space the system doesn't give (Jellyfin then sends -1): listed as such.
        var unmeasured = Storage();
        unmeasured.CacheFolder = NotMeasured(cacheRoot);
        var unmeasuredReport = await Health(TwoCopies.PathsIn(root), NoPlugins, Fake<ISystemManager>.Of((m, _) => m.Name == nameof(ISystemManager.GetSystemStorageInfo) ? unmeasured : null)).CheckAsync(false);
        check("health: a folder whose free space isn't known is listed as such, on no disk and not missing",
            unmeasuredReport.Unmeasured.Select(f => f.Label).SequenceEqual(["Cache"]) && unmeasuredReport.Disks.Count == 0 && unmeasuredReport.Missing.Count == 0, null);
        var notMade = await Health(TwoCopies.PathsIn(root), NoPlugins, Folders(cacheRoot)).CheckAsync(false);
        var missing = notMade.Missing.Select(f => f.Label);
        var cacheGone = (await Health(TwoCopies.PathsIn(root), NoPlugins, Folders(Path.Combine(root, "no-cache"))).CheckAsync(false)).Missing.Select(f => f.Label);
        check("health: the image cache not made yet, or emptied, isn't missing, nor its free space unknown, while the cache folder is there; a library's folder is",
            string.Join(",", missing) == "Shows" && notMade.Unmeasured.Count == 0 && string.Join(",", cacheGone) == "Cache,Image cache,Shows", string.Join(",", missing) + " / " + string.Join(",", cacheGone));

        // The health alerts' check, every few minutes: the quick parts, not the log (tens of MB). What it finds is what
        // /Status sends the dashboard's pages, and a look at the health page sets the same. Switched off: no check, and
        // /Status sends none.
        var withBroken = Fake<IPluginManager>.Of((m, _) => m.Name == "get_Plugins" ? new[] { Broken } : null);
        var logLooks = 0; // what the check every few minutes reads of the log shows here
        var watcher = Health(LogAsked(root, () => Interlocked.Increment(ref logLooks)), withBroken, NoStorage);
        var statusApi = new ServerControlController(Restart(TwoCopies.PathsIn(root), NoPlugins, false), Maintenance(TwoCopies.PathsIn(root)), watcher)
        {
            ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() }
        };
        check("alerts: none in /Status before the first check (a device would take an empty list as whole, and forget what it dismissed)",
            watcher.Alerts is null && statusApi.Status().Value is { Alerts: null }, null);
        var starting = Health(TwoCopies.PathsIn(root), withBroken, NoStorage, started: false);
        await starting.WatchAsync();
        check("alerts: no check before Jellyfin has finished starting (it adds its tasks and finds ffmpeg after its hosted services start)",
            starting.Alerts is null, string.Join(" | ", (starting.Alerts ?? new()).Select(a => a.Key)));
        await watcher.WatchAsync();
        var watched = string.Join(" | ", (watcher.Alerts ?? new()).Select(a => $"{a.Key} {a.Problem} {a.Text}"));
        check("alerts: the check every few minutes leaves the log alone, and keeps what it found, worst first, to tell",
            logLooks == 0 && watcher.Alerts?.Count == 2 && watcher.Alerts.All(a => a.Problem)
            && watcher.Alerts.Any(a => a.Key == "plugin:Broken:1.0.0.0:Malfunctioned" && a.Text.StartsWith("Broken 1.0.0.0 failed to load", StringComparison.Ordinal))
            && watcher.Alerts.Any(a => a.Key == "ffmpeg"), $"{watched} / {logLooks} looks at the log");
        var full = await watcher.CheckAsync();
        check("alerts: a look at the health page reads the log too, and sets the same alerts",
            logLooks > 0 && full.LogErrors.Any(g => g.Fatal) && string.Join(" | ", (watcher.Alerts ?? new()).Select(a => $"{a.Key} {a.Problem} {a.Text}")) == watched, string.Join(" | ", full.LogErrors.Select(g => g.Message)));
        check("alerts: /Status sends them", statusApi.Status().Value?.Alerts is { Count: 2 } sent && sent.SequenceEqual(watcher.Alerts!), null);
        // The storage check failing (Jellyfin's list of libraries can throw): said, and the rest of the check still tells.
        var failing = Health(TwoCopies.PathsIn(root), withBroken, Fake<ISystemManager>.Of((m, _) =>
            m.Name == nameof(ISystemManager.GetSystemStorageInfo) ? throw new InvalidOperationException("libraries changing") : null));
        var failedReport = await failing.CheckAsync(false);
        check("alerts: a storage check that fails is said, and the rest of the check still tells",
            failedReport.StorageError?.Contains("libraries changing", StringComparison.Ordinal) == true && failing.Alerts is { } told
            && told.Any(a => a.Key == "storage:failed") && told.Any(a => a.Key.StartsWith("plugin:Broken", StringComparison.Ordinal)),
            string.Join(" | ", (failing.Alerts ?? new()).Select(a => a.Key)) + " / " + failedReport.StorageError);
        // A task's runs are followed as they end, so one that succeeds and fails again between two checks is told again.
        TaskResult? lastRun = null;
        var denied = false; // its history file can't be opened
        var scan = Fake<IScheduledTaskWorker>.Of((m, _) => m.Name switch { "get_Id" => "scan", "get_Name" => "Scan", "get_LastExecutionResult" => denied ? throw new IOException("denied") : lastRun, _ => null });
        EventHandler<TaskCompletionEventArgs>? completed = null;
        EventHandler<GenericEventArgs<IScheduledTaskWorker>>? executing = null;
        HealthService Follow() => Health(TwoCopies.PathsIn(root), NoPlugins, NoStorage, tasks: Fake<ITaskManager>.Of((m, args) =>
        {
            switch (m.Name)
            {
                case "get_ScheduledTasks": return new[] { scan };
                case "add_TaskCompleted": completed += (EventHandler<TaskCompletionEventArgs>)args![0]!; break;
                case "remove_TaskCompleted": completed -= (EventHandler<TaskCompletionEventArgs>)args![0]!; break;
                case "add_TaskExecuting": executing += (EventHandler<GenericEventArgs<IScheduledTaskWorker>>)args![0]!; break;
                case "remove_TaskExecuting": executing -= (EventHandler<GenericEventArgs<IScheduledTaskWorker>>)args![0]!; break;
            }

            return null;
        }));
        var following = Follow();
        async Task GoneAsync() // stopped or not: what it was saving is saved
        {
            await Saved(following, "_failingFile");
            following.Dispose();
        }

        async Task StopAsync()
        {
            await following.StopAsync(CancellationToken.None);
            await GoneAsync();
        }

        void Run(TaskCompletionStatus status, DateTime? startedUtc = null)
        {
            executing?.Invoke(null, new GenericEventArgs<IScheduledTaskWorker>(scan)); // as Jellyfin does: with the last run's result still there
            lastRun = new TaskResult { Status = status, StartTimeUtc = startedUtc ?? DateTime.UtcNow, EndTimeUtc = (lastRun?.EndTimeUtc ?? now).AddMinutes(1) };
            completed?.Invoke(null, new TaskCompletionEventArgs(scan, lastRun));
        }

        async Task<string?> TaskAlertAsync()
        {
            await following.CheckAsync(false);
            return following.Alerts?.SingleOrDefault(a => a.Key.StartsWith("task:", StringComparison.Ordinal))?.Key;
        }

        await following.StartAsync(CancellationToken.None);
        Run(TaskCompletionStatus.Failed);
        var firstAlert = await TaskAlertAsync();
        Run(TaskCompletionStatus.Failed);
        var goingOn = await TaskAlertAsync();
        Run(TaskCompletionStatus.Completed);
        Run(TaskCompletionStatus.Failed);
        var afterSuccess = await TaskAlertAsync();
        var startedBefore = DateTime.UtcNow;
        await StopAsync();
        check("alerts: a task that succeeds and fails again between two checks is told again, one that goes on failing isn't",
            firstAlert is not null && goingOn == firstAlert && afterSuccess is not null && afterSuccess != firstAlert, $"{firstAlert} {goingOn} {afterSuccess}");
        check("alerts: the tasks' runs aren't followed once Jellyfin stops", completed is null && executing is null, null);
        // Jellyfin restarts, keeping only the last run: the next failure is the one already told, until the task succeeds.
        Run(TaskCompletionStatus.Failed, startedBefore); // one more, under way as Jellyfin stopped, so the last run isn't the one that began it
        following = Follow();
        var afterRestart = await TaskAlertAsync();
        await following.StartAsync(CancellationToken.None);
        Run(TaskCompletionStatus.Completed);
        await StopAsync();
        Run(TaskCompletionStatus.Failed);
        following = Follow();
        var failedSince = await TaskAlertAsync();
        await GoneAsync();
        check("alerts: a task that goes on failing through a restart of Jellyfin isn't told again, one that succeeded before it is",
            afterRestart == afterSuccess && failedSince is not null && failedSince != afterSuccess, $"{afterSuccess} {afterRestart} {failedSince}");
        // The plugin off for a while (its services gone, Jellyfin going on). No run meanwhile: the same failures. A run
        // meanwhile, begun after the plugin stopped following: what came before it isn't known, so the failure is told, also
        // when the task runs again before the first check.
        following = Follow();
        await following.StartAsync(CancellationToken.None);
        await StopAsync();
        following = Follow();
        await following.StartAsync(CancellationToken.None);
        var noRun = await TaskAlertAsync();
        await StopAsync();
        Run(TaskCompletionStatus.Completed);
        Run(TaskCompletionStatus.Failed);
        following = Follow();
        var afterOff = await TaskAlertAsync();
        await following.StartAsync(CancellationToken.None);
        await StopAsync();
        Run(TaskCompletionStatus.Completed);
        Run(TaskCompletionStatus.Failed);
        following = Follow();
        await following.StartAsync(CancellationToken.None);
        Run(TaskCompletionStatus.Failed);
        var ranFirst = await TaskAlertAsync();
        await StopAsync();
        check("alerts: a task that failed while the plugin was off is told, one that didn't run meanwhile isn't told again",
            noRun == failedSince && afterOff is not null && afterOff != noRun && ranFirst is not null && ranFirst != afterOff, $"{failedSince} {noRun} {afterOff} {ranFirst}");
        // On for a moment only, no check run: the times are kept for the next start to compare.
        following = Follow();
        await following.StartAsync(CancellationToken.None);
        await StopAsync();
        Run(TaskCompletionStatus.Completed);
        Run(TaskCompletionStatus.Failed);
        following = Follow();
        await following.StartAsync(CancellationToken.None);
        await StopAsync();
        following = Follow();
        var afterMoment = await TaskAlertAsync();
        await GoneAsync();
        check("alerts: ...also when the plugin came back for a moment only, without a check", afterMoment is not null && afterMoment != ranFirst, $"{ranFirst} {afterMoment}");
        // Jellyfin can't read a task's last result (its getter throws all but a JsonException): the task it is about to run does.
        following = Follow();
        await following.StartAsync(CancellationToken.None);
        var unreadable = Fake<IScheduledTaskWorker>.Of((m, _) => m.Name == "get_LastExecutionResult" ? throw new IOException("denied") : "unreadable");
        string? stoppedBy = null;
        try
        {
            executing!(null, new GenericEventArgs<IScheduledTaskWorker>(unreadable));
        }
        catch (Exception ex)
        {
            stoppedBy = ex.Message;
        }

        await StopAsync();
        check("alerts: following the tasks' runs never stops one", stoppedBy is null, stoppedBy);
        var others = Health(TwoCopies.PathsIn(root), withBroken, NoStorage, tasks: Fake<ITaskManager>.Of((m, _) => m.Name == "get_ScheduledTasks" ? new[] { unreadable, scan } : null));
        string checkedOthers;
        var saysUnread = false;
        try
        {
            saysUnread = (await others.CheckAsync(false)).UnreadTasks.Count == 1;
            checkedOthers = string.Join(" | ", (others.Alerts ?? new()).Select(a => a.Key));
        }
        catch (IOException ex)
        {
            checkedOthers = ex.Message;
        }

        others.Dispose();
        check("alerts: a task whose last result can't be read is said, the rest checked", saysUnread && checkedOthers.Contains("task:Scan:", StringComparison.Ordinal) && checkedOthers.Contains("plugin:Broken", StringComparison.Ordinal), checkedOthers);
        // Jellyfin restarts, and a failing task's last result can't be read any more: its alert is the same one.
        following = Follow();
        var readable = await TaskAlertAsync();
        await GoneAsync();
        denied = true;
        following = Follow();
        var notReadable = await TaskAlertAsync();
        await GoneAsync();
        denied = false;
        check("alerts: a failing task whose last result can't be read after a restart keeps its alert", readable is not null && notReadable == readable, $"{readable} {notReadable}");
        // ...nor can it later (Jellyfin takes a history file cut short for no last run), and it fails again: whether it
        // succeeded meanwhile, with the plugin off, isn't known, so it is told once more.
        following = Follow();
        await following.StartAsync(CancellationToken.None);
        lastRun = null;
        await TaskAlertAsync();
        Run(TaskCompletionStatus.Failed);
        var again = await TaskAlertAsync();
        await StopAsync();
        check("alerts: ...and is told once more when it fails again", again is not null && again != readable, $"{readable} {again}");
        // The state file can't be written as a task begins to fail (a full disk, here a folder in its place): the next check does.
        var failingFile = Path.Combine(Plugin.StateFolder(TwoCopies.PathsIn(root)), "failing-tasks.json");
        File.Delete(failingFile);
        Directory.CreateDirectory(failingFile);
        following = Follow();
        var unsaved = await TaskAlertAsync();
        Directory.Delete(failingFile);
        await TaskAlertAsync();
        startedBefore = DateTime.UtcNow;
        await StopAsync();
        Run(TaskCompletionStatus.Failed, startedBefore);
        following = Follow();
        var savedLater = await TaskAlertAsync();
        await GoneAsync();
        check("alerts: when a task's failures couldn't be saved, the next check saves them", unsaved is not null && savedLater == unsaved, $"{unsaved} {savedLater}");
        // The storage asked for once a check: counted, whether the check every few minutes ran shows.
        var storageLooks = 0;
        var countingStorage = StorageAsked(() => Interlocked.Increment(ref storageLooks));
        var unwatched = Health(TwoCopies.PathsIn(root), withBroken, countingStorage);
        Plugin.Config.HealthAlerts = false;
        try
        {
            await unwatched.WatchAsync();
            await watcher.WatchAsync();
            check("alerts: switched off: no check every few minutes, none in /Status, and none kept to send once on again",
                storageLooks == 0 && unwatched.Alerts is null && statusApi.Status().Value is { Alerts: null } && watcher.Alerts is null,
                $"{storageLooks} storage checks; " + string.Join(" | ", (watcher.Alerts ?? new()).Select(a => a.Key)));
            await unwatched.CheckAsync(false);
            check("alerts: switched off: a look at the health page checks, and keeps none", storageLooks == 1 && unwatched.Alerts is null,
                $"{storageLooks} storage checks; " + string.Join(" | ", (unwatched.Alerts ?? new()).Select(a => a.Key)));
        }
        finally
        {
            Plugin.Config.HealthAlerts = true;
        }

        // The Server log page takes the first file of the list as the newest, and the server picks its own newest by the
        // write time, then the name: files with one write time (a copy, a restore) listed in that order too. Made in an
        // order that is neither the names' nor its reverse, so a folder that lists files as made doesn't pass by luck.
        var sameTime = Path.Combine(root, "same");
        Directory.CreateDirectory(Path.Combine(sameTime, "log"));
        foreach (var name in new[] { $"log_{day}_001.log", $"log_{day}.log", $"log_{day}_002.log" })
        {
            var file = Path.Combine(sameTime, "log", name);
            File.WriteAllText(file, Error(now, "INF", "Copied"));
            File.SetLastWriteTimeUtc(file, now);
        }

        var logApi = LogApi(TwoCopies.PathsIn(sameTime));
        var listed = (await logApi.Files()).Value ?? Array.Empty<LogFileLine>();
        var listedNames = string.Join(",", listed.Select(f => f.Name));
        check("log: files with one write time listed by name, newest part first: the page's newest is the server's",
            listedNames == $"log_{day}_002.log,log_{day}_001.log,log_{day}.log" && listed[0].Name == LogReader.Newest(listed), listedNames);

        // A follow names the newest server log, so a page following an older one moves on to it; a conversion's log
        // written since doesn't count, and a read that isn't a follow names none. With no file asked, the same newest.
        var ffmpeg = Path.Combine(sameTime, "log", "FFmpeg.Transcode-2026-12-12_00-00-00_x.log");
        File.WriteAllText(ffmpeg, "ffmpeg version 7.1\n");
        File.SetLastWriteTimeUtc(ffmpeg, now.AddMinutes(1));
        // Nor does a Live TV recording's ffmpeg log or an app's uploaded log (Jellyfin 12.4: src/Jellyfin.LiveTv/IO/
        // EncodedRecorder.cs:99, MediaBrowser.Controller/ClientEvent/ClientEventLogger.cs:27), written since too.
        foreach (var other in new[] { "record-transcode-0c6d1b9a-2f3e-4d5c-8b7a-1e2f3a4b5c6d.txt", "upload_Jellyfin Web_10.11.0_20261212000100_0123456789abcdef0123456789abcdef.log" })
        {
            var file = Path.Combine(sameTime, "log", other);
            File.WriteAllText(file, "{}\n");
            File.SetLastWriteTimeUtc(file, now.AddMinutes(2));
        }

        var followed = (await logApi.Read($"log_{day}.log", null, null, null, 0, null, null, null)).Value;
        var read = (await logApi.Read($"log_{day}.log", null, null, null, null, null, null, null)).Value;
        var newest = (await logApi.Read(null, null, null, null, null, null, null, null)).Value;
        check("log: a follow names the newest server log, a conversion's, a recording's or an app's newer log not counted; a plain read names none; no file reads the newest",
            followed?.Newest == $"log_{day}_002.log" && read is { Newest: null } && newest?.File == $"log_{day}_002.log",
            $"{followed?.Newest} / {read?.Newest} / {newest?.File}");
    }

    // The controllers as an API key calls them (Jellyfin names it ""), from a page that went away at once (the request's
    // token cancelled), with two viewers playing whom "now" tells and stops.
    private static async Task ControllerChecks(Action<string, bool, string?> check, string root)
    {
        var paths = TwoCopies.PathsIn(root);
        var activity = new List<string>();
        var told = new List<string>();
        var stopped = new List<string>();
        // Between them, one whose connection is disposed of just then: Jellyfin's controller throws, so its session does.
        var leaving = Playing("leaving");
        leaving.SessionControllers = [Fake<ISessionController>.Of((_, _) => throw new ObjectDisposedException("WebSocketController"))];
        var viewers = new[] { Playing("one"), leaving, Playing("two") };
        var sessions = Fake<ISessionManager>.Of((m, args) => m.Name switch
        {
            "get_Sessions" => viewers,
            nameof(ISessionManager.SendMessageCommand) => Reach(told, (string)args![1]!, (CancellationToken)args[3]!),
            nameof(ISessionManager.SendPlaystateCommand) => Reach(stopped, (string)args![1]!, (CancellationToken)args[3]!),
            _ => null
        });
        var activityLog = Fake<IActivityManager>.Of((m, args) =>
        {
            if (m.Name == nameof(IActivityManager.CreateAsync))
            {
                activity.Add(((ActivityLog)args![0]!).Name);
            }

            return null;
        });
        var logged = new List<string>();
        var maintenance = Maintenance(paths, sessions, activityLog, logged);
        var auth = Fake<IAuthorizationContext>.Of((_, _) => Task.FromResult(new AuthorizationInfo { IsAuthenticated = true, IsApiKey = true }));
        var apiKey = new ClaimsPrincipal(new ClaimsIdentity(new[] { new Claim(ClaimTypes.Name, string.Empty) }, "Custom"));
        using var gone = new CancellationTokenSource();
        gone.Cancel();
        ControllerContext Context() => new() { HttpContext = new DefaultHttpContext { User = apiKey, RequestAborted = gone.Token } };

        var maintenanceApi = new MaintenanceController(maintenance, auth) { ControllerContext = Context() };
        await maintenanceApi.TurnOn(new MaintenanceRequest { Mode = "now", Message = "Back soon" });
        var restarted = Maintenance(paths, logged: logged); // Jellyfin started again while it is on: who turned it on, from the file
        await restarted.StartAsync(CancellationToken.None);
        await restarted.StopAsync(CancellationToken.None);
        restarted.Dispose();
        await maintenanceApi.TurnOff();
        check("api: an API key turning maintenance mode on and off is \"an administrator\" in the activity log, not \"by \"",
            string.Join(" | ", activity) == "Maintenance mode on, by an administrator: only administrators can use Jellyfin | Maintenance mode off, by an administrator", string.Join(" | ", activity));
        var byWhom = logged.Where(l => l.Contains("maintenance mode on", StringComparison.Ordinal) || l.Contains("maintenance mode is on", StringComparison.Ordinal)).ToList();
        check("api: ...and \"by an administrator\" in the server's log, as it comes on and after a restart, not \"by (null)\"",
            byWhom.Count == 2 && byWhom.All(l => l.Contains(", by an administrator", StringComparison.Ordinal)), string.Join(" | ", byWhom));
        check("maint: \"now\" from a page that went away at once still tells and stops both viewers (not with the request's token)",
            string.Join(",", told) == "one,two" && string.Join(",", stopped) == "one,two", $"told={string.Join(",", told)} stopped={string.Join(",", stopped)}");

        // Disposed of once listed: the caller goes on with the others.
        bool? reached;
        try
        {
            reached = await SessionMessages.SendAsync(sessions, leaving, "Maintenance", "Back soon", 1000, NullLogger.Instance);
        }
        catch (ObjectDisposedException)
        {
            reached = null;
        }

        check("sessions: a message to a device whose connection is just being disposed of counts as not shown, and stops nothing", reached == false, reached?.ToString() ?? "threw");

        // The Sessions page's Message everyone and Stop…, sent as a page that went away at once would: not with its token.
        told.Clear();
        stopped.Clear();
        var sessionsApi = new SessionsHealthController(Sessions(sessions), Health(paths, NoPlugins, NoStorage)) { ControllerContext = Context() };
        var sent = await sessionsApi.Message(new MessageRequest { Text = "Back soon" }) as OkObjectResult;
        var listed = (await sessionsApi.Sessions()).Value;
        check("sessions: the page lists the others while one's connection is being disposed of", listed?.Sessions.Count == 2, listed?.Sessions.Count.ToString(CultureInfo.InvariantCulture));

        // Disposed of between being found active and being read: listed, as one that takes no commands.
        var going = Playing("going");
        going.Capabilities = new ClientCapabilities { SupportsMediaControl = true };
        going.SessionControllers = [Fake<ISessionController>.Of((m, _) => m.Name == "get_IsSessionActive" ? true : throw new ObjectDisposedException("WebSocketController"))];
        var staying = Playing("staying");
        staying.Capabilities = going.Capabilities;
        staying.SessionControllers = [Fake<ISessionController>.Of((_, _) => true)];
        string takes;
        try
        {
            var lines = (await Sessions(Fake<ISessionManager>.Of((m, _) => m.Name == "get_Sessions" ? new[] { going, staying } : null)).SnapshotAsync()).Sessions;
            takes = string.Join(",", lines.Select(l => l.Id + " " + l.CanControl));
        }
        catch (ObjectDisposedException)
        {
            takes = "threw";
        }

        check("sessions: ...or while one that takes commands is disposed of as it is read", takes == "going False,staying True", takes);
        string stop;
        try
        {
            stop = (await sessionsApi.Stop("two", new StopRequest { Message = "Stopping for a restart" })).GetType().Name;
        }
        catch (OperationCanceledException ex)
        {
            stop = ex.GetType().Name;
        }

        check("sessions: Message everyone and Stop… from a page that went away at once still reach the viewers (not with the request's token)",
            sent?.Value?.ToString() == "{ Sent = 2 }" && stop == nameof(NoContentResult) && string.Join(",", told) == "one,two,two" && string.Join(",", stopped) == "two",
            $"sent={sent?.Value} stop={stop} told={string.Join(",", told)} stopped={string.Join(",", stopped)}");

        var restart = Restart(paths, NoPlugins, false);
        var serverApi = new ServerControlController(restart, maintenance, Health(paths, NoPlugins, NoStorage)) { ControllerContext = Context() };
        var planned = serverApi.Restart(new RestartRequest { Mode = "idle" }) as OkObjectResult;
        check("api: an API key's restart plan names nobody (not \"\")", planned?.Value is PlanLine { By: null }, (planned?.Value as PlanLine)?.By ?? "no plan");
        // Two administrators: the page of one still shows the plan the other has replaced.
        var api = (string? plan) => (serverApi.CancelRestart(plan) as StatusCodeResult)?.StatusCode;
        var shown = (planned?.Value as PlanLine)?.Id;
        var other = ((serverApi.Restart(new RestartRequest { Mode = "countdown", Minutes = 10 }) as OkObjectResult)?.Value as PlanLine)?.Id;
        var (stale, stays) = (api(shown), restart.Plan?.Id == other);
        var (own, left, none) = (api(other), restart.Plan is null, api(null));
        check("api: cancelling a plan by its id leaves another that took its place, and cancels that by its own; none to cancel is done already", !string.IsNullOrEmpty(shown) && stale == 204 && stays && own == 204 && left && none == 204,
            $"{shown}: {stale}, stays: {stays}; {other}: {own}, gone: {left}; none: {none}");
        // A page from before Jellyfin restarted asks for a restart: of the start it was shown, not of this one.
        var refused = new[] { "now", "idle" }.Select(m => (serverApi.Restart(new RestartRequest { Mode = m, BootId = "another start" }) as ObjectResult) is { StatusCode: 412, Value: { } named } ? named.ToString() : "no 412").ToList();
        check("api: a restart asked of another start than this one isn't made or planned (412), and is told which this one is", refused.All(c => c == $"{{ BootId = {restart.BootId}, Plan =  }}") && restart.Plan is null, string.Join(", ", refused));
        check("api: ...and one asked of this start is", serverApi.Restart(new RestartRequest { Mode = "idle", BootId = restart.BootId }) is OkObjectResult && restart.Plan is not null, null);
        serverApi.Restart(new RestartRequest { Mode = "idle" });
        check("api: cancelled without an id, whichever plan there is", api(null) == 204 && restart.Plan is null, restart.Plan?.Id);
        // Another administrator's plan, made since the page was drawn: not replaced before the page has shown it.
        var plan = (string? replaces) => serverApi.Restart(new RestartRequest { Mode = "idle", Replaces = replaces });
        var onlyPlan = ((plan(string.Empty) as OkObjectResult)?.Value as PlanLine)?.Id;
        var unseen = (plan(string.Empty) as ObjectResult)?.StatusCode;
        var another = plan("another") is ObjectResult { StatusCode: 412, Value: { } there } && there.ToString() == $"{{ BootId = {restart.BootId}, Plan = {onlyPlan} }}" ? 412 : 0; // names both
        var unchanged = restart.Plan?.Id == onlyPlan;
        var inPlace = ((plan(onlyPlan) as OkObjectResult)?.Value as PlanLine)?.Id;
        restart.Cancel();
        check("api: a restart is scheduled in place of the plan the asker was shown alone (412), or where there is none any more",
            onlyPlan is not null && unseen == 412 && another == 412 && unchanged && inPlace is not null && inPlace != onlyPlan && plan(onlyPlan) is OkObjectResult, $"{unseen} {another} {unchanged} {inPlace}");
        serverApi.Request.QueryString = new QueryString("?plan=");
        var unnamed = (api(null), restart.Plan is not null);
        serverApi.Request.QueryString = QueryString.Empty;
        check("api: a cancel that names no plan (an empty id) cancels none", unnamed == (204, true), unnamed.ToString());
        restart.Cancel();
        // The page script of 0.6.0.0, which goes on in a tab left open: it dismisses with missed=true, which names no plan.
        serverApi.Restart(new RestartRequest { Mode = "idle" });
        var (dismissing, planStays) = ((serverApi.CancelRestart(missed: true) as StatusCodeResult)?.StatusCode, restart.Plan is not null);
        var missed = RestartPlan.At(DateTime.UtcNow.AddHours(-20), DateTime.UtcNow.AddHours(-15), string.Empty, null);
        missed.Next(DateTime.UtcNow, false, false);
        restart.Schedule(missed);
        check("api: 0.6.0.0's Dismiss cancels a missed plan alone",
            dismissing == 204 && planStays && serverApi.CancelRestart(missed: true) is NoContentResult && missed.Missed && restart.Plan is null, $"{dismissing}, stays: {planStays}, missed one: {restart.Plan?.Id}");
        var due = ((serverApi.Restart(new RestartRequest { Mode = "idle" }) as OkObjectResult)?.Value as PlanLine)?.Id;
        restart.RestartSoon(null, "idle"); // as the plan's own, once it is due
        check("api: a plan whose restart is under way isn't said to be cancelled (409)", serverApi.CancelRestart(due) is ConflictObjectResult && serverApi.CancelRestart() is ConflictObjectResult, null);
    }

    // Four streams as Jellyfin 12.4 reports them (TranscodeManager.cs:347-363): a video converted, a video with only its
    // audio converted, a song converted and a song repackaged. Read as the page gets them, in JSON.
    private static async Task StreamChecks(Action<string, bool, string?> check, string root)
    {
        var streams = new[]
        {
            Converting("video", new TranscodingInfo { IsVideoDirect = false, IsAudioDirect = false, VideoCodec = "h264", AudioCodec = "aac", Bitrate = 8_000_000 }),
            Converting("audio", new TranscodingInfo { IsVideoDirect = true, IsAudioDirect = false, VideoCodec = "h264", AudioCodec = "aac", Bitrate = 6_000_000 }),
            Converting("song", new TranscodingInfo { IsVideoDirect = false, IsAudioDirect = false, AudioCodec = "aac", Bitrate = 256_000 }),
            Converting("copied", new TranscodingInfo { IsVideoDirect = false, IsAudioDirect = true, AudioCodec = "aac", Bitrate = 320_000 })
        };
        var sessions = Fake<ISessionManager>.Of((m, _) => m.Name == "get_Sessions" ? streams : null);
        using var counts = JsonDocument.Parse(JsonSerializer.Serialize(await Sessions(sessions).SnapshotAsync()));
        int Count(string name) => counts.RootElement.TryGetProperty(name, out var value) ? (int)value.GetInt64() : -1;
        var seen = $"Transcoding={Count("Transcoding")} TranscodeBitrate={Count("TranscodeBitrate")} AudioTranscoding={Count("AudioTranscoding")}";
        check("sessions: only the video converted counts as converting, and its bitrate alone; the two streams converting only their audio apart",
            Count("Transcoding") == 1 && Count("TranscodeBitrate") == 8_000_000 && Count("AudioTranscoding") == 2, seen);

        // A playing file's streams (its codecs, the page's "from"): those of the version playing, which Jellyfin keeps on
        // the session, with no database query at each look; without them, the item's own (a query).
        var asked = 0;
        var mediaSources = BaseItem.MediaSourceManager;
        BaseItem.MediaSourceManager = Fake<IMediaSourceManager>.Of((m, _) =>
        {
            if (m.Name != nameof(IMediaSourceManager.GetMediaStreams))
            {
                return null;
            }

            Interlocked.Increment(ref asked);
            return new List<MediaStream> { new() { Type = MediaStreamType.Video, Codec = "hevc", Width = 3840, Height = 2160 } };
        });
        try
        {
            var film = Playing("film");
            film.FullNowPlayingItem = new Movie { Id = film.NowPlayingItem.Id, Name = "Film" };
            film.NowPlayingItem.MediaStreams = new[] { new MediaStream { Type = MediaStreamType.Video, Codec = "h264", Width = 1920, Height = 1080 } };
            var watching = Sessions(Fake<ISessionManager>.Of((m, _) => m.Name == "get_Sessions" ? new[] { film } : null));
            var looks = new[] { await watching.SnapshotAsync(), await watching.SnapshotAsync() };
            check("sessions: a playing file's streams are the playing version's, kept on the session: no query at each look",
                asked == 0 && looks.All(l => l.Sessions.Single().Playing is { FromVideoCodec: "h264", FromWidth: 1920 }), $"asked {asked} times, from {looks[0].Sessions.Single().Playing?.FromVideoCodec}");
            film.NowPlayingItem.MediaStreams = Array.Empty<MediaStream>();
            var unprobed = await watching.SnapshotAsync();
            film.NowPlayingItem.MediaStreams = null;
            var noSource = await watching.SnapshotAsync();
            check("sessions: without them (none in the source, a channel's say, or no media source), the item's own",
                asked == 2 && new[] { unprobed, noSource }.All(l => l.Sessions.Single().Playing is { FromVideoCodec: "hevc", FromWidth: 3840 }), $"asked {asked} times");
            // The audio track chosen (a commentary, say), not the default one.
            film.NowPlayingItem.MediaStreams = new[]
            {
                new MediaStream { Type = MediaStreamType.Audio, Index = 1, Codec = "truehd", Channels = 8, IsDefault = true },
                new MediaStream { Type = MediaStreamType.Audio, Index = 2, Codec = "aac", Channels = 2 }
            };
            film.PlayState = new PlayerStateInfo { AudioStreamIndex = 2 };
            var commentary = (await watching.SnapshotAsync()).Sessions.Single().Playing;
            film.PlayState = new PlayerStateInfo();
            var unsaid = (await watching.SnapshotAsync()).Sessions.Single().Playing;
            check("sessions: the audio track chosen, else the default one", commentary is { FromAudioCodec: "aac", FromAudioChannels: 2 } && unsaid is { FromAudioCodec: "truehd" },
                $"{commentary?.FromAudioCodec} / {unsaid?.FromAudioCodec}");
        }
        finally
        {
            BaseItem.MediaSourceManager = mediaSources;
        }

        var marked = string.Join(",", Restart(TwoCopies.PathsIn(root), NoPlugins, false, sessions).Snapshot().Streams.Select(x => x.Transcoding ? "converting" : "not"));
        check("restart: the card marks the three conversions, not the song repackaged (it has no video to convert)", marked == "converting,converting,converting,not", marked);
    }

    // Every message the plugin sends a session (Sessions' Message everyone and Stop…, maintenance mode, a restart's
    // warning): its header, text and time on screen, from no controlling session; a session that fails to take it
    // doesn't keep it from the others, nor a Stop from stopping.
    private static async Task MessageChecks(Action<string, bool, string?> check, string root)
    {
        var paths = TwoCopies.PathsIn(root);
        var sent = new List<string>();
        var stopped = new List<string>();
        var viewers = new[] { Playing("one"), Playing("two"), Playing("three", connected: false) };
        var sessions = Fake<ISessionManager>.Of((m, args) =>
        {
            switch (m.Name)
            {
                case "get_Sessions":
                    return viewers;
                case nameof(ISessionManager.SendMessageCommand):
                    if ((string)args![1]! == "one")
                    {
                        return Task.FromException(new InvalidOperationException("gone"));
                    }

                    var c = (MessageCommand)args[2]!;
                    return Reach(sent, $"{c.Header}|{c.Text}|{c.TimeoutMs}|{args[0] ?? "none"}", (CancellationToken)args[3]!);
                case nameof(ISessionManager.SendPlaystateCommand):
                    return Reach(stopped, (string)args![1]!, (CancellationToken)args[3]!);
                default:
                    return null;
            }
        });
        string Sent()
        {
            lock (sent)
            {
                var all = string.Join(" / ", sent);
                sent.Clear();
                return all;
            }
        }

        var service = Sessions(sessions);
        var everyone = await service.MessageAsync("Hello", null);
        var all = Sent();
        var stoppedOne = await service.StopAsync("one", "Bye");
        var stoppedTwo = await service.StopAsync("two", "Bye");
        var stops = Sent();
        var stoppedThree = await service.StopAsync("three", null);
        check("messages: Stop… on a session with no connection open to take it: nothing sent, and said to have failed", !stoppedThree && !stopped.Contains("three"), $"{stoppedThree}");
        check("messages: Message everyone (one session failing, one with no connection open to take it: neither counted) and Stop… with a message",
            everyone == 1 && all == "Message from the administrator|Hello|20000|none" && stoppedOne && stoppedTwo
            && stops == "Playback stopped|Bye|20000|none" && string.Join(",", stopped) == "one,two",
            $"{everyone}: {all} / {stoppedOne},{stoppedTwo}: {stops} / stopped {string.Join(",", stopped)}");

        var maintenance = Maintenance(paths, sessions);
        var auth = Fake<IAuthorizationContext>.Of((_, _) => Task.FromResult(new AuthorizationInfo { IsAuthenticated = true, IsApiKey = true }));
        var maintenanceApi = new MaintenanceController(maintenance, auth) { ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() } };
        await maintenanceApi.TurnOn(new MaintenanceRequest { Mode = "now", Message = "Back soon" });
        var told = Sent();
        await maintenanceApi.TurnOff();
        maintenance.Dispose();
        check("messages: maintenance mode \"now\" tells the viewer it reaches", told == "Maintenance|Back soon|20000|none", told);

        var restart = Restart(paths, NoPlugins, true, sessions);
        restart.Schedule(RestartPlan.Countdown(DateTime.UtcNow, 10, string.Empty, "admin")); // it warns at its first check
        Private(restart, "OnTick")();
        var warned = Sent();
        restart.Cancel();
        check("messages: a restart's warning", warned == "Restart|Jellyfin restarts in 10 minutes.|15000|none", warned);
    }

    // The restart plan's and maintenance mode's checks decide and act in one turn of their lock: a Cancel, a new plan or a
    // TurnOn that lands between the two finds the decision gone. Their timers' ticks are called by hand, by reflection
    // (here and in the two after).
    // A plan that waits for nobody to watch, replaced, then one cancelled, while the check reads who is playing: it looked at
    // the plan before, and (in the old code) decided on it after.
    private static void PlanTickChecks(Action<string, bool, string?> check, string root)
    {
        Action? whileReading = null;
        var sessions = Fake<ISessionManager>.Of((m, _) =>
        {
            if (m.Name != "get_Sessions")
            {
                return null;
            }

            Interlocked.Exchange(ref whileReading, null)?.Invoke();
            return Array.Empty<SessionInfo>();
        });
        var restart = Restart(TwoCopies.PathsIn(root), NoPlugins, true, sessions);
        var restartTick = Private(restart, "OnTick");

        // Checks have found nobody for a minute, over IdleFor: the next one restarts.
        RestartPlan IdleAMinute()
        {
            var now = DateTime.UtcNow;
            var plan = RestartPlan.Idle(now.AddMinutes(-1), "admin");
            for (var ago = 60; ago > 0; ago -= 5)
            {
                plan.Next(now.AddSeconds(-ago), false, false);
            }

            return plan;
        }

        var another = RestartPlan.Countdown(DateTime.UtcNow, 10, string.Empty, "another admin");
        restart.Schedule(IdleAMinute());
        whileReading = () => restart.Schedule(another);
        restartTick();
        var replacedBy = restart.Plan;
        restart.Schedule(IdleAMinute());
        whileReading = () => restart.Cancel();
        restartTick();
        check("restart: a plan replaced, or cancelled, while a check runs: no restart from the plan that is gone",
            ReferenceEquals(replacedBy, another) && restart.Plan is null && restart.Schedule(another), $"replaced by: {replacedBy?.Mode.ToString() ?? "none"}, plan after a cancel: {restart.Plan?.Mode.ToString() ?? "none"}");

        // The computer asleep, or the read slow, as a check reads who is playing: what it read may be long past.
        var idle = IdleAMinute();
        var idleBefore = idle.IdleSinceUtc;
        restart.CheckWithin = TimeSpan.FromMilliseconds(20);
        restart.Schedule(idle);
        whileReading = () => Thread.Sleep(50);
        restartTick();
        check("restart: when nobody is watching: after a check that took long to read who is, the 30 seconds start again",
            idleBefore is not null && ReferenceEquals(restart.Plan, idle) && idle.IdleSinceUtc is null, $"plan: {restart.Plan?.Mode.ToString() ?? "none"}, nobody since {idle.IdleSinceUtc:O}");

        // One at a time waits for nobody, and reads nobody: a check that did, and slept meanwhile, would go by a time long past.
        var readBefore = false;
        restart.Schedule(RestartPlan.At(DateTime.UtcNow, DateTime.UtcNow.AddHours(1), string.Empty, "admin"));
        whileReading = () => readBefore = true;
        restartTick();
        whileReading = null;
        check("restart: a check of a plan with a time doesn't read who is playing first", !readBefore, null);

        // One whose time passed while the server slept: nobody was warned of a restart now.
        var slept = Restart(TwoCopies.PathsIn(root), NoPlugins, true);
        string Told() => JsonSerializer.Serialize(slept.Snapshot().Plan);
        void Miss()
        {
            slept.Schedule(RestartPlan.At(DateTime.UtcNow.AddHours(-20), DateTime.UtcNow.AddHours(-15), string.Empty, "admin"));
            Private(slept, "OnTick")();
        }

        Miss();
        var missed = Told();
        var missedPlan = slept.Plan?.Id;
        slept.Schedule(RestartPlan.At(DateTime.UtcNow, DateTime.UtcNow.AddHours(1), string.Empty, "admin"));
        var replaced = Told();
        var kept = !slept.Cancel(missedPlan) && slept.Plan is not null && !missed.Contains(slept.Plan.Id, StringComparison.Ordinal);
        check("restart: a plan whose time passed hours ago is told as missed, until another takes its place, which dismissing leaves",
            missed.Contains("\"Missed\":true", StringComparison.Ordinal) && replaced.Contains("\"Missed\":false", StringComparison.Ordinal) && kept, $"{missed} / {replaced} / kept: {kept}");
        Miss();
        var inItsPlace = slept.Schedule(RestartPlan.At(DateTime.UtcNow, DateTime.UtcNow.AddHours(1), string.Empty, "admin"), string.Empty);
        check("restart: a missed plan the asker wasn't shown holds up no new one", inItsPlace && slept.Plan is { Missed: false }, null);
        Miss();
        var dismissed = slept.Cancel(slept.Plan?.Id) && slept.Plan is null;
        Miss();
        var again = slept.RestartSoon("admin", "now"); // refused, had the plan's been taken
        check("restart: a missed plan restarts nothing: it can be dismissed, and a restart now goes ahead", dismissed && again && slept.Plan is null,
            $"dismissed: {dismissed}, a restart now taken after it: {again}, plan then: {Told()}");
    }

    // A Live TV recording under way, of Jellyfin's own: neither a stream nor a task, and a restart would cut it off. Another
    // recorder's goes on without Jellyfin.
    private static void RecordingChecks(Action<string, bool, string?> check, string root)
    {
        // "Cut off": in progress when Jellyfin crashed, which it saves, and not taken up again since.
        TimerInfo[] timers = [new() { Id = "1", Name = "The News", Status = RecordingStatus.InProgress }, new() { Id = "2", Name = "Tomorrow", Status = RecordingStatus.New }, new() { Id = "3", Name = "Cut off", Status = RecordingStatus.InProgress }];
        var recording = new HashSet<string> { "1" };
        var recordings = Fake<IRecordingsManager>.Of((m, a) => m.Name == nameof(IRecordingsManager.GetActiveRecordingPath) && recording.Contains((string)a![0]!) ? "/news.ts" : null);
        ILiveTvService Recorder(string name, params TimerInfo[] its) => Fake<ILiveTvService>.Of((m, _) => m.Name switch
        {
            "get_Name" => name,
            nameof(ILiveTvService.GetTimersAsync) => Task.FromResult<IEnumerable<TimerInfo>>(its),
            _ => null
        });
        var restart = Restart(TwoCopies.PathsIn(root), NoPlugins, true, liveTv: [Recorder("Another", new TimerInfo { Name = "Elsewhere", Status = RecordingStatus.InProgress }), Recorder("Emby", timers)], recordings: recordings);
        var tick = Private(restart, "OnTick");
        void Look()
        {
            typeof(RestartService).GetField("_lastPlanCheck", BindingFlags.Instance | BindingFlags.NonPublic)!.SetValue(restart, DateTime.MinValue);
            tick();
        }

        restart.Schedule(RestartPlan.Idle(DateTime.UtcNow, "admin"));
        Look();
        var waits = restart.Plan?.IdleSinceUtc is null;
        var told = string.Join(",", restart.Snapshot().Tasks.Select(t => t.Name));
        recording.Clear();
        Look();
        check("restart: when nobody is watching waits for Jellyfin's own recording under way, and the dialog names it",
            waits && told == "Recording The News" && restart.Plan?.IdleSinceUtc is not null && restart.Snapshot().Tasks.Count == 0, $"{waits} {told} {restart.Plan?.IdleSinceUtc}");
    }

    // Two checks at once as the server becomes ready (a first one slow on its disk runs past the next): the second runs
    // whole while the first asks whether Jellyfin has started. The start is noted once: a restart, not a crash too (the
    // second to take the stop record would find it gone).
    private static void ReadyTickChecks(Action<string, bool, string?> check, string root)
    {
        TwoCopies.StateFile(root, "history.json", "[]");
        Action? whileAsked = null;
        var host = Fake<IServerApplicationHost>.Of((m, _) =>
        {
            if (m.Name != "get_CoreStartupHasCompleted")
            {
                return null;
            }

            Interlocked.Exchange(ref whileAsked, null)?.Invoke();
            return true;
        });
        var starting = Restart(TwoCopies.PathsIn(root), NoPlugins, host);
        starting.History.WriteStopping(new StopRecord { AtUtc = DateTime.UtcNow, Kind = "restart", By = "admin", How = "now" });
        var startingTick = Private(starting, "OnTick");
        whileAsked = startingTick;
        startingTick();
        var noted = string.Join(",", starting.History.Entries.Select(e => e.Kind));
        check("restart: two checks at once as the server becomes ready note the start once, a restart", noted == "restart", noted);

        // A stop from days ago (the server was off, or ran without the plugin since: nothing tells which) is told as it was;
        // the page says what that can mean.
        var back = Restart(TwoCopies.PathsIn(root), NoPlugins, true);
        back.History.WriteStopping(new StopRecord { AtUtc = DateTime.UtcNow.AddDays(-3), Kind = "restart", By = "admin", How = "now" });
        Private(back, "OnTick")();
        var last = back.History.Entries[^1];
        check("restart: a stop from days before keeps when it was, who asked and how",
            last is { Kind: "restart", StoppedUtc: not null, By: "admin", How: "now", Seconds: > 200000 }, $"{last.Kind} {last.StoppedUtc} by {last.By}");
    }

    // Maintenance mode past its end time, then turned on again with no end time, while its check runs over and over: right
    // after, it is on. A check that found the old end time passed has turned it off before (and the TurnOn turned it on
    // again), or finds nothing to do after. Each round writes the state file twice or more, flushed to disk: 1000 rounds
    // (the code before d972e23 was turned off in round 29, 29 and 17 of three runs).
    private static async Task MaintenanceTickChecks(Action<string, bool, string?> check, string root)
    {
        var maintenance = Maintenance(TwoCopies.PathsIn(root));
        var maintenanceTick = Private(maintenance, "Tick");
        var checking = true;
        var ticking = Task.Run(() =>
        {
            while (Volatile.Read(ref checking))
            {
                maintenanceTick();
            }
        });
        var turnedOff = 0;
        for (var round = 1; round <= 1000 && turnedOff == 0; round++)
        {
            await maintenance.TurnOnAsync("admin", Guid.Empty, "Back soon", "now", DateTime.UtcNow.AddMinutes(-1));
            await maintenance.TurnOnAsync("admin", Guid.Empty, "Back soon", "now", null);
            if (!maintenance.Line().On)
            {
                turnedOff = round;
            }
        }

        Volatile.Write(ref checking, false);
        await ticking;
        check("maint: turned on again with no end time while a check finds the old end time passed, it stays on", turnedOff == 0, $"turned off in round {turnedOff}");
        await maintenance.TurnOffAsync("admin", Guid.Empty);
    }

    // Once a restart is taken (the dialog's Now), a second ask and a plan due at the next check restart nothing more,
    // and a plan asked for after it is refused.
    private static async Task RestartOnceChecks(Action<string, bool, string?> check, string root)
    {
        var (system, restarts) = CountingRestarts();
        var (sessions, warned) = OneViewer();
        var restart = Restart(TwoCopies.PathsIn(root), NoPlugins, true, sessions, system);
        restart.RestartSoon("admin", "now");
        restart.RestartSoon("another admin", "now");
        restart.Schedule(RestartPlan.Countdown(DateTime.UtcNow.AddMinutes(-2), 1, string.Empty, "admin")); // due a minute ago
        Private(restart, "OnTick")();
        await TwoCopies.Until(() => restarts() > 0);
        await Task.Delay(700); // a second restart would follow the first within its 500 ms
        check("restart: once one is taken, a second ask and a plan due at the next check restart nothing more", restarts() == 1, $"{restarts()} restarts");

        restart.Schedule(RestartPlan.Countdown(DateTime.UtcNow, 10, string.Empty, "admin")); // it would warn at its first check
        Private(restart, "OnTick")();
        var api = new ServerControlController(restart, Maintenance(TwoCopies.PathsIn(root)), Health(TwoCopies.PathsIn(root), NoPlugins, NoStorage)) { ControllerContext = new() { HttpContext = new DefaultHttpContext() } };
        var answer = api.Restart(new RestartRequest { Mode = "countdown", Minutes = 10 }) as ObjectResult;
        check("restart: ...and a plan asked for after it is refused: none in place, no warning of a restart while the server restarts, 409 from the API",
            restart.Plan is null && warned().Length == 0 && answer?.StatusCode == StatusCodes.Status409Conflict,
            $"plan: {restart.Plan?.Mode.ToString() ?? "none"}, warned: {warned()}, answer: {answer?.StatusCode}");
    }

    // Jellyfin stopping another way (its own Restart or Shutdown, an update, docker stop): a check between the stop's
    // start and the end of the timer takes no restart that is due, and warns nobody of one to come; a plan asked for
    // then is refused, and so is a restart now.
    private static async Task StoppingChecks(Action<string, bool, string?> check, string root)
    {
        var (system, restarts) = CountingRestarts();
        var (sessions, warned) = OneViewer();
        var due = Restart(TwoCopies.PathsIn(Path.Combine(root, "due")), NoPlugins, true, sessions, system);
        due.Schedule(RestartPlan.Countdown(DateTime.UtcNow.AddMinutes(-2), 1, string.Empty, "admin")); // due a minute ago
        var coming = Restart(TwoCopies.PathsIn(Path.Combine(root, "coming")), NoPlugins, true, sessions, system);
        coming.Schedule(RestartPlan.Countdown(DateTime.UtcNow, 10, string.Empty, "admin")); // it warns at its first check
        foreach (var stopping in new[] { due, coming })
        {
            Private(stopping, "OnStopping")();
            Private(stopping, "OnTick")();
        }

        coming.Schedule(RestartPlan.Countdown(DateTime.UtcNow, 10, string.Empty, "admin"));
        Private(coming, "OnTick")();
        await Task.Delay(700); // a restart follows its check within 500 ms
        check("restart: once Jellyfin stops another way, a check takes no restart that is due and warns nobody, and a plan asked for then is refused",
            restarts() == 0 && warned().Length == 0 && due.Plan is null && coming.Plan is null, $"{restarts()} restarts, warned: {warned()}");

        // The dialog's Now, or the settings page's Restart: answered as a plan is then, not 204 for a restart that
        // doesn't come.
        var api = new ServerControlController(due, Maintenance(TwoCopies.PathsIn(root)), Health(TwoCopies.PathsIn(root), NoPlugins, NoStorage)) { ControllerContext = new() { HttpContext = new DefaultHttpContext() } };
        var now = api.Restart(new RestartRequest { Mode = "now" });
        await Task.Delay(700); // a restart follows its ask within 500 ms
        check("restart: ...and a restart now asked for then restarts nothing: 409 from the API, saying why",
            now is ObjectResult { StatusCode: StatusCodes.Status409Conflict, Value: "Jellyfin is restarting or shutting down." } && restarts() == 0,
            $"answer: {now.GetType().Name}, {restarts()} restarts");

        // A shutdown asked just after a restart now was taken: Jellyfin starts stopping within the restart's 500 ms,
        // and the restart doesn't follow (its Restart would make the shutdown a restart).
        var (later, laterRestarts) = CountingRestarts();
        var taken = Restart(TwoCopies.PathsIn(Path.Combine(root, "taken")), NoPlugins, true, null, later);
        var took = taken.RestartSoon("admin", "now");
        Private(taken, "OnStopping")();
        await Task.Delay(700);
        check("restart: Jellyfin stopping another way just after a restart now was taken: the restart doesn't follow, the shutdown stays one",
            took && laterRestarts() == 0, $"took: {took}, {laterRestarts()} restarts");

        // ...and its history names nobody: the stop was Jellyfin's, not the one asked for here
        // (sci-bug-restart-skip-asked).
        var skipped = taken.History.TakeStopping();
        check("restart: ...and the stop is written as Jellyfin's own, with no asker",
            skipped is { Kind: "shutdown", By: null, How: null }, $"{skipped?.Kind} by {skipped?.By} ({skipped?.How})");

        // A restart now that went ahead names who asked.
        var (sent, sentRestarts) = CountingRestarts();
        var asked = Restart(TwoCopies.PathsIn(Path.Combine(root, "sent")), NoPlugins, true, null, sent);
        asked.RestartSoon("admin", "now");
        await TwoCopies.Until(() => sentRestarts() > 0);
        Private(asked, "OnStopping")();
        var named = asked.History.TakeStopping();
        check("restart: a restart now that went ahead: its stop names who asked, and how",
            sentRestarts() == 1 && named is { By: "admin", How: "now" }, $"{sentRestarts()} restarts, by {named?.By} ({named?.How})");
    }

    // The Shut down dialog's endpoint: SCI's own shutdown takes the same first-come turn as a restart, names who asked,
    // and stands aside when Jellyfin is already stopping another way.
    private static async Task ShutdownChecks(Action<string, bool, string?> check, string root)
    {
        ServerControlController Api(RestartService restart, string name) => new(restart, Maintenance(TwoCopies.PathsIn(root)), Health(TwoCopies.PathsIn(root), NoPlugins, NoStorage))
        {
            ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext { User = new ClaimsPrincipal(new ClaimsIdentity(new[] { new Claim(ClaimTypes.Name, name) }, "test")) } }
        };

        var (system, calls) = CountingStops();
        var shut = Restart(TwoCopies.PathsIn(Path.Combine(root, "asked")), NoPlugins, true, null, system);
        var another = Api(shut, "admin").Shutdown("another start");
        check("shutdown: asked of another start (the form from before a restart): 412, and nothing is done", another is ObjectResult { StatusCode: StatusCodes.Status412PreconditionFailed, Value: { } running } && running.ToString() == $"{{ BootId = {shut.BootId}, Plan =  }}", another.GetType().Name);
        var answer = Api(shut, "admin").Shutdown(shut.BootId);
        var unnamed = Api(Restart(TwoCopies.PathsIn(Path.Combine(root, "unnamed")), NoPlugins, true, null, CountingStops().Item1), "admin").Shutdown();
        check("shutdown: asked of no start in particular (a page that knows none, or 0.6.0.0's): taken", unnamed is NoContentResult, unnamed.GetType().Name);
        var restartAfter = shut.RestartSoon("admin", "now");
        var planAfter = shut.Schedule(RestartPlan.Idle(DateTime.UtcNow, "admin"));
        await TwoCopies.Until(() => calls().Length > 0);
        Private(shut, "OnStopping")();
        var named = shut.History.TakeStopping();
        check("shutdown: the endpoint shuts Jellyfin down once (no restart), and its stop names who asked",
            answer is NoContentResult && calls() == "Shutdown" && named is { By: "admin", How: "now" }, $"{answer.GetType().Name}, calls: {calls()}, by {named?.By} ({named?.How})");
        check("shutdown: ...after it, a restart now and a plan are refused", !restartAfter && !planAfter && shut.Plan is null, $"restart: {restartAfter}, plan: {planAfter}");

        var (restarted, restartCalls) = CountingStops();
        var first = Restart(TwoCopies.PathsIn(Path.Combine(root, "first")), NoPlugins, true, null, restarted);
        first.RestartSoon("admin", "now");
        var refused = Api(first, "admin").Shutdown();
        await TwoCopies.Until(() => restartCalls().Length > 0);
        await Task.Delay(200); // a shutdown would follow the restart as closely as it was asked
        check("shutdown: asked after a restart was taken: 409, saying why, and only the restart happens",
            refused is ObjectResult { StatusCode: StatusCodes.Status409Conflict, Value: "Jellyfin is restarting or shutting down." } && restartCalls() == "Restart",
            $"{refused.GetType().Name}, calls: {restartCalls()}");

        var (late, lateCalls) = CountingStops();
        var stopping = Restart(TwoCopies.PathsIn(Path.Combine(root, "stopping")), NoPlugins, true, null, late);
        var took = stopping.ShutdownSoon("admin");
        Private(stopping, "OnStopping")(); // Jellyfin's own restart (or update, or docker stop) within the 500 ms
        await Task.Delay(700);
        var theirs = stopping.History.TakeStopping();
        var gone = Restart(TwoCopies.PathsIn(Path.Combine(root, "gone")), NoPlugins, true, null, late);
        Private(gone, "OnStopping")();
        var afterStop = Api(gone, "admin").Shutdown();
        await Task.Delay(700);
        check("shutdown: Jellyfin stopping another way just after it was taken: no Shutdown call (it would make a restart a shutdown), and the stop names nobody",
            took && lateCalls() == string.Empty && theirs is { By: null, How: null }, $"took: {took}, calls: {lateCalls()}, by {theirs?.By} ({theirs?.How})");
        // A backup restore sets ShouldRestart at once and stops the host 500 ms later (BackupService.cs v12.4:75-84):
        // a Shutdown meanwhile would set it back to false, and the backup would not be restored (Program.cs:205-208).
        var (restoring, restoringCalls) = CountingStops();
        var restore = Restart(TwoCopies.PathsIn(Path.Combine(root, "restore")), NoPlugins,
            Fake<IServerApplicationHost>.Of((m, _) => m.Name == "get_ShouldRestart" ? true : null), null, restoring);
        var restoreTook = restore.ShutdownSoon("admin");
        await Task.Delay(700);
        check("shutdown: Jellyfin already set to restart (a backup restore, stopping 500 ms later): no Shutdown call, which would undo it",
            restoreTook && restoringCalls() == string.Empty, $"took: {restoreTook}, calls: {restoringCalls()}");
        check("shutdown: asked once Jellyfin is stopping: 409, saying why, and no Shutdown call",
            afterStop is ObjectResult { StatusCode: StatusCodes.Status409Conflict, Value: "Jellyfin is restarting or shutting down." } && lateCalls() == string.Empty,
            $"{afterStop.GetType().Name}, calls: {lateCalls()}");
    }

    // Jellyfin's system manager, noting its Restart and Shutdown calls in order.
    private static (ISystemManager System, Func<string> Calls) CountingStops()
    {
        var calls = new List<string>();
        var system = Fake<ISystemManager>.Of((m, _) =>
        {
            if (m.Name is nameof(ISystemManager.Restart) or nameof(ISystemManager.Shutdown))
            {
                lock (calls)
                {
                    calls.Add(m.Name);
                }
            }

            return null;
        });
        return (system, () =>
        {
            lock (calls)
            {
                return string.Join(",", calls);
            }
        });
    }

    // Jellyfin's system manager, counting its restarts.
    private static (ISystemManager System, Func<int> Restarts) CountingRestarts()
    {
        var (system, calls) = CountingStops();
        return (system, () => calls().Split(',', StringSplitOptions.RemoveEmptyEntries).Count(c => c == nameof(ISystemManager.Restart)));
    }

    // Jellyfin's session manager with one viewer playing, and the messages sent to it (it answers at once, so within the tick).
    private static (ISessionManager Sessions, Func<string> Warned) OneViewer()
    {
        var warned = new List<string>();
        var viewers = new[] { Playing("one") };
        var sessions = Fake<ISessionManager>.Of((m, args) => m.Name switch
        {
            "get_Sessions" => viewers,
            nameof(ISessionManager.SendMessageCommand) => Reach(warned, ((MessageCommand)args![2]!).Text, (CancellationToken)args[3]!),
            _ => null
        });
        return (sessions, () =>
        {
            lock (warned)
            {
                return string.Join(" | ", warned);
            }
        });
    }

    // A private method of the plugin's, as its timer calls it.
    private static Action Private(object service, string name) =>
        service.GetType().GetMethod(name, BindingFlags.Instance | BindingFlags.NonPublic)!.CreateDelegate<Action>(service);

    // As if maintenance mode's save under way had begun, or its last one failed, that long ago.
    private static void SaveTried(MaintenanceService maintenance, TimeSpan ago)
    {
        var file = typeof(MaintenanceService).GetField("_file", BindingFlags.Instance | BindingFlags.NonPublic)!.GetValue(maintenance)!;
        foreach (var name in new[] { "_sinceUtc", "_failedUtc" })
        {
            var field = file.GetType().GetField(name, BindingFlags.Instance | BindingFlags.NonPublic)!;
            field.SetValue(file, field.GetValue(file) is null ? null : DateTime.UtcNow - ago);
        }
    }

    // Holds a save up, one that fails (a folder stands where its file goes), in the line it logs, which it writes before it ends:
    // a drive can't be held up from a test.
    private sealed class HeldSave : IDisposable
    {
        public SemaphoreSlim Writing { get; } = new(0);

        public ManualResetEventSlim Ends { get; } = new();

        public void Seen(string line)
        {
            if (line.Contains("couldn't save", StringComparison.Ordinal))
            {
                Writing.Release();
                Ends.Wait();
            }
        }

        public void Dispose()
        {
            Writing.Dispose();
            Ends.Dispose();
        }
    }

    // Once the save under way of a service's state file, if any, has ended.
    private static Task Saved(object service, string field = "_file")
    {
        var file = service.GetType().GetField(field, BindingFlags.Instance | BindingFlags.NonPublic)!.GetValue(service)!;
        return (Task)file.GetType().GetField("_saving", BindingFlags.Instance | BindingFlags.NonPublic)!.GetValue(file)!;
    }

    private static async Task<bool> Soon(Task task) => await Task.WhenAny(task, Task.Delay(5000)) == task;

    private static SessionInfo Converting(string id, TranscodingInfo info)
    {
        var session = Playing(id);
        session.PlayState = new PlayerStateInfo { PlayMethod = PlayMethod.Transcode };
        session.TranscodingInfo = info;
        return session;
    }

    // What a viewer was sent (its session's id, or the message's text), noted unless the token was already cancelled.
    private static Task Reach(List<string> reached, string sent, CancellationToken ct)
    {
        if (ct.IsCancellationRequested)
        {
            return Task.FromCanceled(ct); // as Jellyfin's session manager would: cancelled, so not sent
        }

        lock (reached)
        {
            reached.Add(sent);
        }

        return Task.CompletedTask;
    }

    // A viewer playing, its connection open (or, as an app that only asks over HTTP has none, not).
    internal static SessionInfo Playing(string id, bool connected = true) => new(Fake<ISessionManager>.Of((_, _) => null), NullLogger.Instance)
    {
        SessionControllers = connected ? new[] { Fake<ISessionController>.Of((m, _) => m.Name == "get_IsSessionActive" ? true : null) } : Array.Empty<ISessionController>(),
        Id = id,
        DeviceId = id + "-tv",
        DeviceName = "TV " + id,
        UserName = "viewer",
        NowPlayingItem = new BaseItemDto { Id = Guid.NewGuid(), Name = "Film" }
    };

    private static SessionsService Sessions(ISessionManager sessions) =>
        new(sessions, Fake<IMediaEncoder>.Of((_, _) => null), Fake<INetworkManager>.Of((_, _) => null), NullLogger<SessionsService>.Instance);

    // Its log lines go to `logged`, and each to `seen` as it is logged, when given.
    private static MaintenanceService Maintenance(IApplicationPaths paths, ISessionManager? sessions = null, IActivityManager? activity = null, List<string>? logged = null, Action<string>? seen = null) =>
        new(sessions ?? NoSessions, Fake<IUserManager>.Of((_, _) => null), activity ?? Fake<IActivityManager>.Of((_, _) => null), paths,
            logged is null && seen is null ? NullLogger<MaintenanceService>.Instance : new Lines<MaintenanceService>(logged ?? [], seen));

    // A server that has started, or is still starting, as `started` says.
    internal static RestartService Restart(IApplicationPaths paths, IPluginManager plugins, bool started, ISessionManager? sessions = null, ISystemManager? system = null, ILiveTvService[]? liveTv = null, IRecordingsManager? recordings = null) =>
        Restart(paths, plugins, Fake<IServerApplicationHost>.Of((m, _) => m.Name == "get_CoreStartupHasCompleted" ? started : null), sessions, system, liveTv, recordings);

    private static RestartService Restart(IApplicationPaths paths, IPluginManager plugins, IServerApplicationHost host, ISessionManager? sessions = null, ISystemManager? system = null, ILiveTvService[]? liveTv = null, IRecordingsManager? recordings = null) => new(
        system ?? Fake<ISystemManager>.Of((_, _) => null),
        host,
        sessions ?? NoSessions,
        Fake<ITaskManager>.Of((m, _) => m.Name == "get_ScheduledTasks" ? Array.Empty<IScheduledTaskWorker>() : null),
        plugins,
        paths,
        Fake<IHostApplicationLifetime>.Of((_, _) => null),
        liveTv ?? [],
        recordings ?? Fake<IRecordingsManager>.Of((_, _) => null),
        NullLogger<RestartService>.Instance);

    // Jellyfin started (core startup completed) unless said otherwise.
    private static HealthService Health(IApplicationPaths paths, IPluginManager plugins, ISystemManager system, bool started = true, MaintenanceService? maintenance = null, ITaskManager? tasks = null, DriveReads? drives = null, Action<string>? seen = null) => new(
        system,
        Fake<IServerApplicationHost>.Of((m, _) => m.Name == "get_CoreStartupHasCompleted" ? started : null),
        plugins,
        tasks ?? Fake<ITaskManager>.Of((m, _) => m.Name == "get_ScheduledTasks" ? Array.Empty<IScheduledTaskWorker>() : null),
        Fake<IMediaEncoder>.Of((_, _) => null),
        Fake<IServerConfigurationManager>.Of((m, _) => m.Name == "GetConfiguration" ? new EncodingOptions() : null),
        paths,
        Restart(paths, plugins, false),
        maintenance ?? Maintenance(paths),
        drives ?? new DriveReads(),
        seen is null ? NullLogger<HealthService>.Instance : new Lines<HealthService>([], seen));

    // Its log lines go to `logged` when given.
    private static LogController LogApi(IApplicationPaths paths, DriveReads? drives = null, List<string>? logged = null)
        => new(paths, drives ?? new DriveReads(), logged is null ? NullLogger<LogController>.Instance : new Lines<LogController>(logged)) { ControllerContext = new ControllerContext { HttpContext = new DefaultHttpContext() } };

    // The paths in root; `asked` runs each time the log's folder is asked for (only reading the log does).
    private static IApplicationPaths LogAsked(string root, Action asked)
    {
        var paths = TwoCopies.PathsIn(root);
        return Fake<IApplicationPaths>.Of((m, a) =>
        {
            if (m.Name == "get_LogDirectoryPath")
            {
                asked();
            }

            return m.Invoke(paths, a);
        });
    }

    // No folders; `asked` runs as the storage is asked for.
    private static ISystemManager StorageAsked(Action asked) => Fake<ISystemManager>.Of((m, _) =>
    {
        if (m.Name != nameof(ISystemManager.GetSystemStorageInfo))
        {
            return null;
        }

        asked();
        return Storage();
    });

    // An entry as Jellyfin writes it to its log.
    private static string Error(DateTime at, string level, string message) => $"[{at.ToString("yyyy-MM-dd HH:mm:ss.fff", CultureInfo.InvariantCulture)} +00:00] [{level}] [12] Some.Source: {message}\n";

    // No folders: the health check's storage part has nothing to measure.
    private static SystemStorageInfo Storage() => new()
    {
        ProgramDataFolder = null!,
        WebFolder = null!,
        ImageCacheFolder = null!,
        CacheFolder = null!,
        LogFolder = null!,
        InternalMetadataFolder = null!,
        TranscodingTempFolder = null!,
        Libraries = Array.Empty<LibraryStorageInfo>()
    };
}

// Jellyfin's plugin list as an install changes it while it is read: while Changing, reading it throws, as List<T>'s
// enumerator does; then it reads as the plugins given. Reads counts the times it was read.
sealed class ChangingList(params LocalPlugin[] plugins) : IReadOnlyList<LocalPlugin>
{
    private int _reads;

    public volatile bool Changing = true;

    public int Reads => Volatile.Read(ref _reads);

    public int Count => plugins.Length;

    public LocalPlugin this[int index] => Changing ? throw Changed() : plugins[index];

    public IEnumerator<LocalPlugin> GetEnumerator()
    {
        Interlocked.Increment(ref _reads);
        return Changing ? throw Changed() : ((IEnumerable<LocalPlugin>)plugins).GetEnumerator();
    }

    IEnumerator IEnumerable.GetEnumerator() => GetEnumerator();

    private static InvalidOperationException Changed() => new("Collection was modified; enumeration operation may not execute.");
}
