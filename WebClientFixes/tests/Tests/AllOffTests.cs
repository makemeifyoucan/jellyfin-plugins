// ---------------- Use the fixes (PluginConfiguration.UseFixes): every fix off at once, and back on as it was. What each
// server-side fix does meanwhile is with its own tests, in Program.cs.
using Jellyfin.Plugin.WebClientFixes;
using Jellyfin.Plugin.WebClientFixes.Configuration;
using Jellyfin.Plugin.WebClientFixes.Retirement;

static class AllOffTests
{
    private static readonly Version Before = new(12, 4, 0), After = new(12, 5, 0), Later = new(12, 6, 0);

    private static readonly Reporter Admin = new("admin", true);

    private static Action<string, bool, string?> check = null!;
    private static Func<string, FixRetirement> open = null!;
    private static Func<string, string, FixRetirement> old = null!;
    private static DateTime now = new(2027, 5, 1, 10, 0, 0, DateTimeKind.Utc);

    public static void Run(Action<string, bool, string?> checks, Func<string, Func<DateTime>, FixRetirement> retirement, string dir)
    {
        check = checks;
        open = name => retirement(name, () => now);
        old = (name, file) =>
        {
            var folder = Directory.CreateDirectory(Path.Combine(dir, "alloff-" + name)).FullName;
            File.WriteAllText(Path.Combine(folder, "retirement.json"), file);
            return open(name);
        };
        What();
        Waits();
        Edges();
        Unread();
        UnreadThenOn();
        OnInTheFile();
    }

    private static void Pass(int days) => now = now.AddDays(days);

    private static FixState Of(FixRetirement r, string id) => r.Snapshot()[id];

    private static void What()
    {
        var retirement = open("what");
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

    private static void Waits()
    {
        var config = new PluginConfiguration();
        var r = open("waits");
        r.OnStartup(Before, config);
        r.OnStartup(After, config);
        Clean(r, "stale-player");
        var (checking, watching) = (Of(r, "wake-audio").Until, Of(r, "stale-player").Until);
        Pass(1);
        var since = now;
        config.UseFixes = false;
        r.SwitchesChanged(config);
        check("all off: since when is kept", r.OffSince == since, $"{r.OffSince}");
        Pass(40);
        r.Expire();
        r.SwitchesChanged(config);
        check("all off: a check and a watch whose days ran out meanwhile don't end", Of(r, "wake-audio").Mode == FixMode.Checking && Of(r, "stale-player").Mode == FixMode.Watching && r.OffSince == since, $"{Of(r, "wake-audio").Mode} {Of(r, "stale-player").Mode}");
        r.Report("wake-audio", CheckResult.Clean, "a", "A", null, Admin);
        r.Report("stale-player", CheckResult.Bug, "a", "A", null, Admin);
        check("all off: a page loaded before still reports: not counted", Of(r, "wake-audio").Clean == 0 && Of(r, "stale-player").Mode == FixMode.Watching, null);
        r = open("waits");
        r.OnStartup(After, config);
        check("all off: through a restart too", r.OffSince == since && Of(r, "wake-audio").Mode == FixMode.Checking, $"{r.OffSince}");
        config.UseFixes = true;
        r.SwitchesChanged(config);
        var (check2, watch2) = (Of(r, "wake-audio"), Of(r, "stale-player"));
        check("all off: on again, a check and a watch end as much later as they waited", r.OffSince is null && check2.Until == checking!.Value.AddDays(40) && watch2.Until == watching!.Value.AddDays(40), $"{check2.Until} {watch2.Until}");
        Pass(29);
        r.Expire();
        check("all off: ...and do end then", Of(r, "wake-audio").Mode == FixMode.Active && Of(r, "stale-player").Mode == FixMode.Retired, $"{Of(r, "wake-audio").Mode} {Of(r, "stale-player").Mode}");
    }

    private static void Edges()
    {
        // An upgrade while all are off: the check it starts waits from then on, not from when they went off.
        var config = new PluginConfiguration { UseFixes = false };
        var r = open("upgrade");
        r.OnStartup(Before, config);
        Pass(10);
        r.OnStartup(Later, config);
        var began = Of(r, "wake-audio");
        Pass(5);
        config.UseFixes = true;
        r.SwitchesChanged(config);
        check("all off: a check an upgrade starts meanwhile has its full 30 days once they are on, no more", began.Mode == FixMode.Checking && Of(r, "wake-audio").Until == now + FixRetirement.CheckFor, $"{Of(r, "wake-audio").Until}");

        // The settings file changed while Jellyfin was stopped (a settings backup put back): noted before anything ends.
        r = open("stopped");
        config = new PluginConfiguration();
        r.OnStartup(Before, config);
        r.OnStartup(After, config);
        config.UseFixes = false;
        r.SwitchesChanged(config);
        Pass(60);
        config.UseFixes = true;
        r.OnStartup(After, config);
        r = open("stopped");
        check("all off: on again in the file while Jellyfin was stopped: the checks go on, none ended", r.OffSince is null && Of(r, "wake-audio").Mode == FixMode.Checking, $"{Of(r, "wake-audio").Mode}");

        // A check from 0.33, whose reason named its end.
        r = old("reason", "{\"LastJellyfinVersion\": \"12.5.0\", \"Fixes\": {\"wake-audio\": {\"Mode\": \"Checking\", \"Until\": \"2027-09-20T10:00:00Z\", \"Reason\": \"Jellyfin was upgraded from 12.4.0 to 12.5.0: checking whether it still needs this fix, until 2027-09-20 at the latest\"}}}");
        check("all off: a reason from before this version no longer names an end, which can move", Of(r, "wake-audio").Reason!.EndsWith("still needs this fix", StringComparison.Ordinal), Of(r, "wake-audio").Reason);
    }

    // ...and the file, once read, has a fix on that was off: on as if an admin had switched it on then. What the start-up
    // and the devices' reports settled meanwhile stays, and going back to the older Jellyfin is still seen.
    private static void UnreadThenOn()
    {
        var config = new PluginConfiguration { WakeAudio = false };
        var r = open("unreadon");
        r.OnStartup(Before, config);
        r.OnStartup(After, null);
        r.Report("native-subtitles", CheckResult.Bug, "a", "A", null, Admin);
        Clean(r, "stale-player");
        config.WakeAudio = true;
        r.SwitchesChanged(config);
        check("settings unread at an upgrade, then read: a fix on in them is on, and what was settled meanwhile stays", Of(r, "wake-audio").Mode == FixMode.Active && Of(r, "native-subtitles").Mode == FixMode.Active && Of(r, "stale-player").Mode == FixMode.Watching, $"{Of(r, "wake-audio").Mode} {Of(r, "native-subtitles").Mode} {Of(r, "stale-player").Mode}");
        r = open("unreadback");
        r.OnStartup(Before, new PluginConfiguration());
        r.OnStartup(After, null);
        Clean(r, "stale-player");
        r.OnStartup(Before, new PluginConfiguration());
        check("settings unread at an upgrade, then back to the older Jellyfin: the fix it needs is back on", Of(r, "stale-player").Mode == FixMode.Active, $"{Of(r, "stale-player").Mode}");
    }

    // Jellyfin upgraded, and a fix switched on in the settings file, while it was stopped: checked as any other.
    private static void OnInTheFile()
    {
        var config = new PluginConfiguration { WakeAudio = false };
        var r = open("onfile");
        r.OnStartup(Before, config);
        config.WakeAudio = true;
        r.OnStartup(After, config);
        check("a fix switched on in the file as Jellyfin was upgraded is checked", Of(r, "wake-audio").Mode == FixMode.Checking, $"{Of(r, "wake-audio").Mode}");
    }

    // The settings file can't be read as Jellyfin starts: the version is known all the same, and the switches are as noted last.
    private static void Unread()
    {
        var config = new PluginConfiguration { WakeAudio = false };
        var r = open("unread");
        r.OnStartup(Before, config);
        r.OnStartup(After, config);
        Clean(r, "stale-player");
        Pass(FixRetirement.WatchFor.Days + 1);
        r = open("unread");
        r.OnStartup(Later, null);
        r.Expire();
        check("settings unread at an upgrade: a watch that ran out starts again, a fix switched off isn't checked", Of(r, "stale-player").Mode == FixMode.Watching && Of(r, "wake-audio").Mode == FixMode.Active && Of(r, "native-subtitles").Mode == FixMode.Checking, $"{Of(r, "stale-player").Mode} {Of(r, "wake-audio").Mode}");
        r = open("unread");
        r.OnStartup(Before, null);
        check("settings unread after going back to an older Jellyfin: the fix it needs is back on", Of(r, "stale-player").Mode == FixMode.Active && r.JellyfinVersion == "12.4.0", $"{Of(r, "stale-player").Mode} {r.JellyfinVersion}");
        r.SwitchesChanged(config);
        check("settings unread, then read: the older Jellyfin's fixes stay on", Of(r, "stale-player").Mode == FixMode.Active && Of(r, "wake-audio").Mode == FixMode.Active, null);
    }

    // Enough clean passes, from an administrator, for the fix to be turned off and watched.
    private static void Clean(FixRetirement r, string fix)
    {
        for (var i = 0; i < FixRetirement.CleanNeeded; i++)
        {
            r.Report(fix, CheckResult.Clean, "device" + i, "D", null, Admin);
            if (i == 2)
            {
                Pass(1);
            }
        }
    }
}
