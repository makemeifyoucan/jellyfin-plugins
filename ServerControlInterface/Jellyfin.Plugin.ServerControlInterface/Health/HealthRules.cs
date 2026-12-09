using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.RegularExpressions;

namespace Jellyfin.Plugin.ServerControlInterface.Health;

/// <summary>The health check's rules, apart from the server so tests can reach them.</summary>
public static partial class HealthRules
{
    public const long GB = 1024L * 1024 * 1024;

    /// <summary>
    /// A disk's level. The server's own folders need room for the database, images and conversions: an error under
    /// 2 GB free, a warning under 10 GB or 5%; on a RAM disk (for conversions: .NET says Ram only for Linux's tmpfs
    /// and ramfs), an error under a tenth of its size where that is less than 2 GB, and a warning under a quarter where
    /// that is less than 10 GB. A disk of libraries only is often kept nearly full on purpose: an error under 1 GB, a
    /// warning under 5 GB.
    /// </summary>
    public static Level DiskLevel(long freeBytes, long totalBytes, bool holdsServerFolders, bool ramDisk = false)
    {
        if (freeBytes < 0)
        {
            return Level.Ok; // not measured: the folder rows say what is wrong
        }

        if (holdsServerFolders)
        {
            // A RAM disk kept small on purpose would never be clear of the fixed limits. Only a RAM disk: the size other
            // disks give isn't always theirs (a ZFS dataset's is what it uses plus what is left in its pool, so it shrinks
            // as the pool fills).
            var size = ramDisk && totalBytes > 0 ? totalBytes : long.MaxValue;
            if (freeBytes < Math.Min(2 * GB, size / 10))
            {
                return Level.Error;
            }

            return freeBytes < Math.Min(10 * GB, size / 4) || (totalBytes > 0 && freeBytes < totalBytes / 20) ? Level.Warning : Level.Ok;
        }

        return freeBytes < GB ? Level.Error : freeBytes < 5 * GB ? Level.Warning : Level.Ok;
    }

    /// <summary>The folders grouped by disk (the device id, or the folder itself when unknown), worst first. Missing folders are left out.</summary>
    public static List<DiskLine> Disks(IEnumerable<FolderLine> folders)
    {
        return folders.Where(f => f.Found && f.FreeBytes >= 0)
            .GroupBy(f => string.IsNullOrEmpty(f.DeviceId) ? f.Path : f.DeviceId)
            .Select(g =>
            {
                var first = g.First();
                var disk = new DiskLine
                {
                    Id = g.Key,
                    StorageType = first.StorageType,
                    FreeBytes = g.Min(f => f.FreeBytes),
                    TotalBytes = g.Max(f => f.FreeBytes + Math.Max(0, f.UsedBytes)),
                    Folders = g.OrderBy(f => f.Server ? 0 : 1).ThenBy(f => f.Label, StringComparer.OrdinalIgnoreCase).ToList()
                };
                disk.Level = DiskLevel(disk.FreeBytes, disk.TotalBytes, g.Any(f => f.Server), first.StorageType == nameof(System.IO.DriveType.Ram));
                return disk;
            })
            .OrderByDescending(d => d.Level).ThenBy(d => d.TotalBytes > 0 ? (double)d.FreeBytes / d.TotalBytes : 1).ToList();
    }

    [GeneratedRegex(@"^\[(?<at>\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?(?: [+-]\d\d:\d\d)?)\] \[(?<level>ERR|FTL)\] \[[^\]]*\] (?<source>[^:]+): (?<message>.*)$")]
    private static partial Regex ErrorLine();

    [GeneratedRegex(@"^\s*(?<type>[\w.]+(?:Exception|Error))(?:: (?<text>.*))?$")]
    private static partial Regex ExceptionLine();

    [GeneratedRegex(@"""[^""]*""|'[^']*'|\b[0-9a-f]{32}\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|(?:/[^\s/]+){2,}|[A-Z]:\\\S+|\d+", RegexOptions.IgnoreCase)]
    private static partial Regex Variable();

    /// <summary>
    /// The errors in Jellyfin's log lines since a time, grouped by source and message (with names, paths and numbers
    /// taken out), the latest group first. Lines in another format are skipped.
    /// </summary>
    public static List<LogGroup> ScanLog(IEnumerable<string> lines, DateTime sinceUtc)
    {
        var groups = new Dictionary<string, LogGroup>();
        LogGroup? last = null;
        foreach (var line in lines)
        {
            var m = ErrorLine().Match(line);
            if (!m.Success)
            {
                // The line after an error often names its exception.
                if (last is { Exception: null } && ExceptionLine().Match(line) is { Success: true } ex)
                {
                    last.Exception = Cut(ex.Groups["type"].Value + (ex.Groups["text"].Success ? ": " + ex.Groups["text"].Value : string.Empty), 300);
                }

                if (!line.StartsWith(' ') && !line.StartsWith('\t') && !line.StartsWith("---", StringComparison.Ordinal))
                {
                    last = null;
                }

                continue;
            }

            last = null;
            if (!DateTimeOffset.TryParse(m.Groups["at"].Value, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var at) || at.UtcDateTime < sinceUtc)
            {
                continue;
            }

            var source = m.Groups["source"].Value.Trim();
            var shortSource = source[(source.LastIndexOf('.') + 1)..];
            var message = m.Groups["message"].Value.Trim();
            var key = source + "|" + Variable().Replace(message, "…");
            if (!groups.TryGetValue(key, out var group))
            {
                group = new LogGroup { Source = shortSource };
                groups[key] = group;
            }

            group.Count++;
            if (at.UtcDateTime >= group.LastUtc)
            {
                group.LastUtc = at.UtcDateTime;
                group.Message = Cut(message, 400);
                group.Exception = null;
            }

            if (m.Groups["level"].Value == "FTL")
            {
                group.FatalCount++;
            }
            last = group;
        }

        return groups.Values.OrderByDescending(g => g.LastUtc).ToList();
    }

    /// <summary>
    /// Of the log folder's files, the ones that cover the last 24 hours, newest first: for each day, the newest part of
    /// its log and the one before it. A day's log is log_yyyyMMdd.log, and once that is full Jellyfin's logging goes on in
    /// log_yyyyMMdd_001.log, _002 and so on (rollOnFileSizeLimit at 100 MB, Jellyfin.Server/Resources/Configuration/
    /// logging.json:30), so the newest part holds the day's latest entries; right after a roll it holds almost none,
    /// and the part before holds the errors written just before.
    /// </summary>
    public static List<string> LogFiles(IEnumerable<string> names, DateTime nowUtc, TimeZoneInfo zone)
    {
        var parts = new Dictionary<string, List<(int Part, string Name)>>(StringComparer.Ordinal);
        foreach (var name in names)
        {
            var m = LogFileName().Match(name);
            if (!m.Success)
            {
                continue;
            }

            var day = m.Groups["day"].Value;
            var part = m.Groups["part"].Success ? int.Parse(m.Groups["part"].Value, CultureInfo.InvariantCulture) : 0;
            if (!parts.TryGetValue(day, out var list))
            {
                parts[day] = list = new List<(int Part, string Name)>();
            }

            list.Add((part, name));
        }

        // A file's date is the server's own (Serilog's daily roll goes by the local clock): the server's days from 24 hours
        // ago to now.
        var days = new List<string>();
        var first = TimeZoneInfo.ConvertTimeFromUtc(nowUtc.AddHours(-24), zone).Date;
        for (var day = TimeZoneInfo.ConvertTimeFromUtc(nowUtc, zone).Date; day >= first; day = day.AddDays(-1))
        {
            days.Add(day.ToString("yyyyMMdd", CultureInfo.InvariantCulture));
        }

        return days.Where(parts.ContainsKey).SelectMany(day => parts[day].OrderByDescending(p => p.Part).Take(2).Select(p => p.Name)).ToList();
    }

    [GeneratedRegex(@"^log_(?<day>\d{8})(?:_(?<part>\d{3,9}))?\.log$")]
    private static partial Regex LogFileName();

    private static string Cut(string text, int max) => text.Length <= max ? text : text[..max] + "…";
}
