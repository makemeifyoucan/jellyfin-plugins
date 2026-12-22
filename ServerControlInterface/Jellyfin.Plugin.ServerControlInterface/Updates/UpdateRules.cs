using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.RegularExpressions;
using Jellyfin.Plugin.ServerControlInterface.Health;
using Jellyfin.Plugin.ServerControlInterface.Restart;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Updates;

namespace Jellyfin.Plugin.ServerControlInterface.Updates;

/// <summary>What is newer than what: the installed plugins against the repositories, and Jellyfin against its releases. Pure, for tests.</summary>
public static partial class UpdateRules
{
    /// <summary>The most versions whose changes are told for one plugin.</summary>
    public const int MaxNotes = 10;

    /// <summary>The longest text told of one version's changes.</summary>
    public const int MaxChanges = 4000;

    /// <summary>
    /// The installed plugins with their updates, by name. A plugin just updated has two copies in Jellyfin's list until
    /// the restart: the old one, superseded, still runs, and the new one waits. Jellyfin's own bundled plugins are left
    /// out: they come with Jellyfin, and its installer refuses them (12.4's
    /// Jellyfin.Api/Controllers/PackageController.cs, IsBundledPlugin).
    /// </summary>
    public static List<PluginUpdateLine> Lines(IEnumerable<LocalPlugin> installed, IReadOnlyList<PackageInfo> packages, Version server)
    {
        var lines = installed.GroupBy(p => p.Id)
            .Where(g => !g.Any(p => p.Instance is { CanUninstall: false }))
            .Select(g => Line(g.ToList(), packages, server))
            .OrderBy(l => l.Name, StringComparer.OrdinalIgnoreCase)
            .ToList();

        // Jellyfin's Update Plugins task looks for every plugin's update before it installs any (12.4's
        // PluginUpdateTask.cs:79-80): one it can't read fails the task, and none is updated.
        if (lines.Any(l => l.AutoUpdate && l.BlockedBy is not null))
        {
            lines.ForEach(l => l.AutoUpdate = false);
        }

        return lines;
    }

    /// <summary>
    /// The newest stable release in the listing of Jellyfin's download server, or null when it has none: a folder for
    /// each version, with the date it was put there.
    /// </summary>
    public static ServerRelease? NewestServer(string listing, Version running)
    {
        var newest = ReleaseFolder().Matches(listing)
            .Select(m => (Name: m.Groups[1].Value, Number: Version.TryParse(m.Groups[1].Value, out var v) ? Whole(v) : null, Date: m.Groups[2].Value))
            .Where(r => r.Number is not null)
            .OrderByDescending(r => r.Number).FirstOrDefault();
        if (newest.Number is null)
        {
            return null;
        }

        return new ServerRelease
        {
            Version = newest.Name,
            ReleasedUtc = Date(newest.Date),
            NotesUrl = "https://github.com/jellyfin/jellyfin/releases/tag/v" + newest.Name,
            Newer = newest.Number > Whole(running),
            Major = newest.Number.Major > running.Major
        };
    }

    private static PluginUpdateLine Line(List<LocalPlugin> copies, IReadOnlyList<PackageInfo> packages, Version server)
    {
        // The copy the next start runs, or the older one just installed over a newer: Jellyfin loads the newest that is on
        // and can load, even beside a newer one that is turned off or failed (12.4's PluginManager.cs:815-834). With none,
        // the newest that isn't removed or replaced.
        var kept = copies.OrderBy(p => p.IsEnabledAndSupported ? 0 : p.Manifest.Status switch { PluginStatus.Superseded => 3, PluginStatus.Deleted => 2, _ => 1 })
            .ThenByDescending(p => p.Version).First();
        var line = new PluginUpdateLine
        {
            Id = kept.Id,
            Name = kept.Name,
            Version = kept.Version.ToString(),
            Running = copies.FirstOrDefault(p => p.Instance is not null)?.Version.ToString(),
            Disabled = kept.Manifest.Status == PluginStatus.Disabled,
            Waiting = PluginLine.IsWaiting(kept),
            Removed = kept.Manifest.Status == PluginStatus.Deleted
        };

        var listed = packages.Where(p => p.Id == kept.Id)
            .SelectMany(p => p.Versions.Select(v => (Package: p, Version: v, Number: Whole(v.VersionNumber))))
            .OrderByDescending(v => v.Number).ToList();
        line.Listed = listed.Count > 0;

        // Its task looks at every copy but those turned off or being removed, one replaced included, for a version the
        // repositories list (12.4's InstallationManager.cs:501-520).
        line.AutoUpdate = line.Listed && copies.Any(p => p.Manifest.AutoUpdate && p.Manifest.Status is not (PluginStatus.Disabled or PluginStatus.Deleted));
        if (line.Removed)
        {
            return line;
        }

        // Newer versions already here: turned off, failed, or replaced by this older one, which Jellyfin turns on again at the
        // next start, deleting this one at the start after. Nothing up to an installed version is offered, only told: what
        // would run, or be deleted, depends on what Jellyfin makes of the newer copy (12.4's PluginManager.cs:679-695 and
        // 815-863, and InstallationManager.cs:197, which can mark a failed one as good). One that is on but not the one kept is
        // made for a newer Jellyfin: it never loads here, and stands in nothing's way.
        var beside = copies.Where(p => p.Version > kept.Version && p.Manifest.Status is < PluginStatus.Active and not PluginStatus.Deleted)
            .OrderByDescending(p => p.Version).ToList();
        line.Beside = beside.Select(PluginLine.From).ToList();

        var highest = Whole((beside.FirstOrDefault() ?? kept).Version);
        var newer = listed.Where(v => v.Number > Whole(kept.Version)).ToList();
        var runs = newer.Where(v => RunsOn(v.Version.TargetAbi, server)).ToList();
        var unreadable = listed.FirstOrDefault(v => Unreadable(v.Version)).Version;
        if (unreadable is not null)
        {
            line.Blocked = newer.FirstOrDefault(v => v.Number > highest && !NeedsNewer(v.Version.TargetAbi, server)).Version?.Version;
            line.BlockedBy = unreadable.Version;
        }
        else if (runs.Count > 0 && runs[0].Number > highest)
        {
            line.Update = Told(runs[0].Package, runs[0].Version);
            line.Update.Repositories = runs.Where(v => v.Number.Equals(runs[0].Number)).Select(v => new RepositoryLine { Name = v.Version.RepositoryName, Url = v.Version.RepositoryUrl })
                .DistinctBy(r => r.Url).ToList();
            line.Notes = runs.DistinctBy(v => v.Number).Take(MaxNotes).Select(v => Changes(v.Version)).ToList();
        }
        else
        {
            line.Held = runs.FirstOrDefault(v => !beside.Any(p => Whole(p.Version).Equals(v.Number))).Version?.Version;
        }

        var later = newer.FirstOrDefault(v => NeedsNewer(v.Version.TargetAbi, server));
        if (later.Version is not null && (runs.Count == 0 || later.Number > runs[0].Number))
        {
            line.NeedsServer = Told(later.Package, later.Version);
        }

        return line;
    }

    private static bool Unreadable(VersionInfo version) => !string.IsNullOrEmpty(version.TargetAbi) && !Version.TryParse(version.TargetAbi, out _);

    private static bool NeedsNewer(string? needs, Version server) => Version.TryParse(needs, out var oldest) && oldest > server;

    private static bool RunsOn(string? needs, Version server)
        => string.IsNullOrEmpty(needs) || (Version.TryParse(needs, out var oldest) && oldest <= server);

    private static PluginVersionLine Told(PackageInfo package, VersionInfo version)
    {
        return new PluginVersionLine
        {
            Version = version.Version,
            Package = package.Name,
            ReleasedUtc = Date(version.Timestamp),
            Needs = string.IsNullOrEmpty(version.TargetAbi) ? null : version.TargetAbi
        };
    }

    private static VersionNotes Changes(VersionInfo version)
    {
        var text = version.Changelog?.Trim();
        return new VersionNotes { Version = version.Version, Changes = string.IsNullOrEmpty(text) ? null : HealthRules.Cut(text, MaxChanges) };
    }

    // 12.4 as 12.4.0.0: .NET takes a version with fewer numbers for an older one.
    private static Version Whole(Version v) => new(v.Major, v.Minor, Math.Max(v.Build, 0), Math.Max(v.Revision, 0));

    private static DateTime? Date(string? text)
        => DateTime.TryParse(text, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal | DateTimeStyles.AdjustToUniversal, out var date) ? date : null;

    [GeneratedRegex("""<a href="v(\d{1,5}(?:\.\d{1,5}){1,3})/">[^<]*</a>[ \t]*(\d{2}-[A-Za-z]{3}-\d{4} \d{2}:\d{2})?""", RegexOptions.CultureInvariant)]
    private static partial Regex ReleaseFolder();
}
