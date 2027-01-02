// ---------------- Use the fixes (PluginConfiguration.UseFixes): every fix off at once, and back on as it was. What each
// server-side fix does meanwhile is with its own tests, in Program.cs.
using Jellyfin.Plugin.WebClientFixes;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Configuration;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using Microsoft.Extensions.Logging.Abstractions;

static class AllOffTests
{
    private static readonly Version Before = new(12, 4, 0), After = new(12, 5, 0), Later = new(12, 6, 0);

    private static readonly Reporter Admin = new("admin", true);

    public static void Run(Action<string, bool, string?> check, string dir)
    {
        var now = new DateTime(2027, 5, 1, 10, 0, 0, DateTimeKind.Utc);
        FixRetirement Open(string name) => new(Path.Combine(dir, "alloff-" + name, "retirement.json"), NullLogger.Instance, () => now);
        FixState Of(FixRetirement r, string id) => r.Snapshot()[id];

        What(check, Open("what"));
        Waits(check, Open, Of, days => now = now.AddDays(days), () => now);
        Edges(check, Open, Of, days => now = now.AddDays(days), () => now);
    }

    private static void What(Action<string, bool, string?> check, FixRetirement retirement)
    {
        var config = new PluginConfiguration { FixPauseKey = false };
        retirement.OnStartup(Before, config);
        retirement.OnStartup(After, config);
        var (modes, runs) = (retirement.Modes(config), Runs(config, retirement));
        config.UseFixes = false;
        retirement.SwitchesChanged(config);
        check("all off: the page gets no fix, before retirement exists too", !retirement.Modes(config).Any && config.EnabledFixes().Count == 0, null);
        foreach (var r in new[] { retirement, null })
        {
            var on = Runs(config, r);
            check($"all off: on the server only the fixes that protect files run ({(r is null ? "before" : "with")} retirement)", on == "delete-folder,transcode-folder,cache-folder", on);
        }

        config.FixCacheFolder = false;
        check("all off: one of those follows its own switch", Runs(config, retirement) == "delete-folder,transcode-folder", Runs(config, retirement));
        config.FixCacheFolder = true;
        check("all off: a fix that protects files is made on the server alone, and never turns off by itself", FixCatalog.All.Where(f => f.ProtectsFiles).All(f => f.OnServer && f.Checks == FixCatalog.None), null);
        config.UseFixes = true;
        retirement.SwitchesChanged(config);
        var again = retirement.Modes(config);
        check("all off: on again, every fix as it was, the one switched off too", again.Fix.SequenceEqual(modes.Fix) && again.Check.SequenceEqual(modes.Check) && again.Check.Count > 0 && Runs(config, retirement) == runs && !again.Fix.Concat(again.Check).Contains("pause-key"), null);
    }

    private static string Runs(PluginConfiguration config, FixRetirement? retirement) =>
        string.Join(",", FixCatalog.All.Where(f => FixRetirement.ModeOf(f.Id, config, retirement) is not null).Select(f => f.Id));

    private static void Waits(Action<string, bool, string?> check, Func<string, FixRetirement> open, Func<FixRetirement, string, FixState> of, Action<int> pass, Func<DateTime> now)
    {
        var config = new PluginConfiguration();
        var r = open("waits");
        r.OnStartup(Before, config);
        r.OnStartup(After, config);
        Clean(r, "stale-player", pass);
        var (checking, watching) = (of(r, "wake-audio").Until, of(r, "stale-player").Until);
        pass(1);
        var since = now();
        config.UseFixes = false;
        r.SwitchesChanged(config);
        check("all off: since when is kept", r.OffSince == since, $"{r.OffSince}");
        pass(40);
        r.Expire();
        r.SwitchesChanged(config);
        check("all off: a check and a watch whose days ran out meanwhile don't end", of(r, "wake-audio").Mode == FixMode.Checking && of(r, "stale-player").Mode == FixMode.Watching && r.OffSince == since, $"{of(r, "wake-audio").Mode} {of(r, "stale-player").Mode}");
        r.Report("wake-audio", CheckResult.Clean, "a", "A", null, Admin);
        r.Report("stale-player", CheckResult.Bug, "a", "A", null, Admin);
        check("all off: a page loaded before still reports: not counted", of(r, "wake-audio").Clean == 0 && of(r, "stale-player").Mode == FixMode.Watching, null);
        r = open("waits");
        r.OnStartup(After, config);
        check("all off: through a restart too", r.OffSince == since && of(r, "wake-audio").Mode == FixMode.Checking, $"{r.OffSince}");
        config.UseFixes = true;
        r.SwitchesChanged(config);
        var (check2, watch2) = (of(r, "wake-audio"), of(r, "stale-player"));
        check("all off: on again, a check and a watch end as much later as they waited", r.OffSince is null && check2.Until == checking!.Value.AddDays(40) && watch2.Until == watching!.Value.AddDays(40), $"{check2.Until} {watch2.Until}");
        check("all off: ...and their reasons name the new day", check2.Reason!.Contains($"{check2.Until:yyyy-MM-dd}", StringComparison.Ordinal) && watch2.Reason!.Contains($"{watch2.Until:yyyy-MM-dd}", StringComparison.Ordinal), $"{check2.Reason} | {watch2.Reason}");
        pass(29);
        r.Expire();
        check("all off: ...and do end then", of(r, "wake-audio").Mode == FixMode.Active && of(r, "stale-player").Mode == FixMode.Retired, $"{of(r, "wake-audio").Mode} {of(r, "stale-player").Mode}");
    }

    private static void Edges(Action<string, bool, string?> check, Func<string, FixRetirement> open, Func<FixRetirement, string, FixState> of, Action<int> pass, Func<DateTime> now)
    {
        // An upgrade while all are off: the check it starts waits from then on, not from when they went off.
        var config = new PluginConfiguration { UseFixes = false };
        var r = open("upgrade");
        r.OnStartup(Before, config);
        pass(10);
        r.OnStartup(Later, config);
        var began = of(r, "wake-audio");
        pass(5);
        config.UseFixes = true;
        r.SwitchesChanged(config);
        check("all off: a check an upgrade starts meanwhile has its full 30 days once they are on, no more", began.Mode == FixMode.Checking && of(r, "wake-audio").Until == now() + FixRetirement.CheckFor, $"{of(r, "wake-audio").Until}");

        // The settings file changed while Jellyfin was stopped (a settings backup put back): noted before anything ends.
        r = open("stopped");
        config = new PluginConfiguration();
        r.OnStartup(Before, config);
        r.OnStartup(After, config);
        config.UseFixes = false;
        r.SwitchesChanged(config);
        pass(60);
        config.UseFixes = true;
        r.OnStartup(After, config);
        check("all off: on again in the file while Jellyfin was stopped: the checks go on, none ended", r.OffSince is null && of(r, "wake-audio").Mode == FixMode.Checking, $"{of(r, "wake-audio").Mode}");
    }

    // Enough clean passes, from an administrator, for the fix to be turned off and watched.
    private static void Clean(FixRetirement r, string fix, Action<int> pass)
    {
        for (var i = 0; i < FixRetirement.CleanNeeded; i++)
        {
            r.Report(fix, CheckResult.Clean, "device" + i, "D", null, Admin);
            if (i == 2)
            {
                pass(1);
            }
        }
    }
}
