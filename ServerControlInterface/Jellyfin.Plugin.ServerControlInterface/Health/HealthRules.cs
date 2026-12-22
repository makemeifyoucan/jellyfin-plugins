using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.RegularExpressions;
using Jellyfin.Plugin.ServerControlInterface.Logs;
using MediaBrowser.Model.Tasks;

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
            return Level.Ok; // not measured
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

    /// <summary>The folders grouped by disk (the device id, or the folder itself when unknown), worst first. Folders missing, or whose free space isn't known, are left out (<see cref="HealthReport.Missing"/>, <see cref="HealthReport.Unmeasured"/>).</summary>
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

    /// <summary>
    /// The tasks whose last run failed, the latest first, each with when it began to fail, so its alert is the same one
    /// until the task succeeds. Jellyfin keeps only a task's last run: <paramref name="failingSince"/> (by the task's id)
    /// remembers the rest from one check to the next, and is brought up to date here. A run that was cancelled or cut
    /// short says nothing either way: the task isn't listed for it, and a failure after it is still the same run of failures.
    /// </summary>
    public static List<TaskFailure> FailedTasks(IEnumerable<(string Id, string Name, TaskResult? Last)> tasks, Dictionary<string, DateTime> failingSince)
    {
        var failed = new List<TaskFailure>();
        foreach (var (id, name, last) in tasks)
        {
            if (last?.Status == TaskCompletionStatus.Completed)
            {
                failingSince.Remove(id);
            }
            else if (last?.Status == TaskCompletionStatus.Failed)
            {
                failingSince.TryAdd(id, last.EndTimeUtc);
                failed.Add(new TaskFailure { Name = name, EndUtc = last.EndTimeUtc, FailingSinceUtc = failingSince[id], Error = last.ErrorMessage });
            }
        }

        return failed.OrderByDescending(t => t.EndUtc).ToList();
    }

    // An exception that wraps an error code names it after its type: "SqliteException (0x80004005): SQLite Error 5…",
    // "SocketException (111): Connection refused".
    [GeneratedRegex(@"^\s*(?<type>[\w.]+(?:Exception|Error)(?: \(-?\w+\))?)(?:: (?<text>.*))?$")]
    private static partial Regex ExceptionLine();

    [GeneratedRegex(@"""[^""]*""|'[^']*'|\b[0-9a-f]{32}\b|\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|(?:/[^\s/]+){2,}|[A-Z]:\\\S+|\d+", RegexOptions.IgnoreCase)]
    private static partial Regex Variable();

    /// <summary>
    /// The errors in Jellyfin's log lines since a time, read as the Server log page reads them (<see
    /// cref="LogReader.EntryLine"/>), grouped by source and message (with names, paths and numbers taken out), the latest
    /// group first. Lines in another format are skipped.
    /// </summary>
    public static List<LogGroup> ScanLog(IEnumerable<string> lines, DateTime sinceUtc)
    {
        var groups = new Dictionary<string, LogGroup>();
        LogGroup? last = null;
        foreach (var line in lines)
        {
            // Most lines are another level's: told apart before the whole line is matched.
            var m = line.Contains("] [ERR] ", StringComparison.Ordinal) || line.Contains("] [FTL] ", StringComparison.Ordinal) ? LogReader.EntryLine().Match(line) : null;
            if (m is null || !m.Success || m.Groups["level"].Value is not ("ERR" or "FTL"))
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
            if (LogReader.TimeOf(m) is not { } at || at < sinceUtc)
            {
                continue;
            }

            var (fullSource, shortSource) = LogReader.SourceOf(m);
            var source = fullSource ?? string.Empty;
            var message = m.Groups["message"].Value.Trim();
            var key = source + "|" + Variable().Replace(message, "…");
            if (!groups.TryGetValue(key, out var group))
            {
                group = new LogGroup { Source = shortSource ?? string.Empty };
                groups[key] = group;
            }

            group.Count++;
            if (at >= group.LastUtc)
            {
                group.LastUtc = at;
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
    /// Of the log folder's files, those of Jellyfin's own logs with entries of the last 24 hours, newest first: each part
    /// of its days' logs (<see cref="LogReader.DayLog"/>), then the logs under another name (a logging.json of one's own:
    /// <see cref="LogReader.KindOf"/>) written since, which may also be another program's.
    /// </summary>
    public static List<LogFileLine> LogFiles(IEnumerable<LogFileLine> files, DateTime nowUtc, TimeZoneInfo zone)
    {
        // A file's date is the server's own (Serilog's daily roll goes by the local clock): the server's days from 24 hours
        // ago to now.
        var days = new List<string>();
        var first = TimeZoneInfo.ConvertTimeFromUtc(nowUtc.AddHours(-24), zone).Date;
        for (var day = TimeZoneInfo.ConvertTimeFromUtc(nowUtc, zone).Date; day >= first; day = day.AddDays(-1))
        {
            days.Add(day.ToString("yyyyMMdd", CultureInfo.InvariantCulture));
        }

        return LogReader.Ordered(files.Where(f => f.Kind == "server" && ((f.Day is not null && days.Contains(f.Day)) || f.ModifiedUtc >= nowUtc.AddHours(-24))))
            .OrderByDescending(f => f.Day).ThenByDescending(f => f.Part).ToList(); // no day: last, in Ordered's order
    }

    internal static string Cut(string text, int max) => text.Length <= max ? text : text[..max] + "…";
}
