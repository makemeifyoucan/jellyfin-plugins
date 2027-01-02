using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.RegularExpressions;

namespace Jellyfin.Plugin.ServerControlInterface.Logs;

/// <summary>Reads Jellyfin's log files: entries with their following lines, filtered, from a byte offset. Pure, for tests.</summary>
public static partial class LogReader
{
    public const int MaxDetail = 8000;

    public const int MaxMessage = 2000;

    /// <summary>Only this much of the end of a file is read: Jellyfin's daily files are rarely near it.</summary>
    public const long MaxRead = 64L * 1024 * 1024;

    /// <summary>How much later than the log followed another must be written to be followed in its place, where neither is a day's.</summary>
    public static readonly TimeSpan TakesOver = TimeSpan.FromMinutes(1);

    private static readonly char[] InvalidChars = Path.GetInvalidFileNameChars();

    private static readonly string[] Levels = { "Verbose", "Debug", "Information", "Warning", "Error", "Fatal" };

    private static readonly Dictionary<string, string> Short = new(StringComparer.Ordinal)
    {
        ["VRB"] = "Verbose", ["DBG"] = "Debug", ["INF"] = "Information", ["WRN"] = "Warning", ["ERR"] = "Error", ["FTL"] = "Fatal"
    };

    /// <summary>
    /// A line that starts an entry in Jellyfin's log: its time, level (VRB to FTL), and, where the format has them, the
    /// thread's id and the source, then the message (Jellyfin 12.4's outputTemplate: Jellyfin.Server/Resources/
    /// Configuration/logging.json:32, "[{ThreadId}] {SourceContext}: {Message}"). The format tells whether a source is
    /// there: Jellyfin's older default formats, "[{Level:u3}] {Message}" (Jellyfin.Server/Migrations/Routines/
    /// 20250420060000_CreateUserLoggingConfigFile.cs:28-32), wrote neither, so without the thread's id the whole rest is
    /// the message, whatever comes before a colon in it. The one parser of a line: the Server log page's and Health's.
    /// </summary>
    [GeneratedRegex(@"^\[(?<at>\d{4}-\d\d-\d\d \d\d:\d\d:\d\d(?:\.\d+)?(?: [+-]\d\d:\d\d)?)\] \[(?<level>VRB|DBG|INF|WRN|ERR|FTL)\] (?:\[[^\]]*\] (?<source>[^:\[\]]+?): )?(?<message>.*)$")]
    internal static partial Regex EntryLine();

    /// <summary>
    /// The files in the log folder whose names pass <paramref name="keep"/>, each one's size and write time read only then:
    /// from names, as DirectoryInfo.EnumerateFiles reads every file's as it lists it. A file gone since it was listed
    /// (Jellyfin's cleanup of old logs) is left out, rather than failing the listing; one whose size can't be read is listed
    /// without it. A folder that isn't there has none; one that can't be read throws. <paramref name="heard"/> is called with
    /// each answer of the drive's (<see cref="DriveReads"/>); <paramref name="infoOf"/> is given by tests alone.
    /// </summary>
    public static IEnumerable<LogFileLine> Files(string dir, Func<string, bool> keep, Action heard, Func<string, (long Size, DateTime ModifiedUtc)>? infoOf = null)
    {
        IEnumerable<string> paths;
        try
        {
            paths = Directory.EnumerateFiles(dir); // opens the folder; Directory.Exists would say no to one that fails to answer
        }
        catch (DirectoryNotFoundException)
        {
            yield break;
        }

        foreach (var path in paths)
        {
            heard();
            var name = Path.GetFileName(path);
            if (!SafeName(name) || !keep(name))
            {
                continue;
            }

            var line = LineOf(path, name, infoOf ?? InfoOf);
            heard();
            if (line is not null)
            {
                yield return line;
            }
        }
    }

    private static LogFileLine? LineOf(string path, string name, Func<string, (long Size, DateTime ModifiedUtc)> infoOf)
    {
        try
        {
            var (size, modifiedUtc) = infoOf(path);
            return FileLine(name, size, modifiedUtc);
        }
        catch (FileNotFoundException)
        {
            return null;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return FileLine(name, null, null);
        }
    }

    private static (long Size, DateTime ModifiedUtc) InfoOf(string path)
    {
        var file = new FileInfo(path);
        return (file.Length, file.LastWriteTimeUtc); // one read
    }

    /// <summary>When the entry a line starts was written, in UTC, or null for a line that starts none.</summary>
    internal static DateTime? TimeOf(string line) => TimeOf(EntryLine().Match(line));

    /// <summary>When an <see cref="EntryLine"/> match's entry was written, in UTC (a time without an offset is taken as UTC), or null.</summary>
    internal static DateTime? TimeOf(Match m)
        => m.Success && DateTimeOffset.TryParse(m.Groups["at"].Value, CultureInfo.InvariantCulture, DateTimeStyles.AssumeUniversal, out var at) ? at.UtcDateTime : null;

    /// <summary>The rank of a level (0 Verbose to 5 Fatal), or -1 for none.</summary>
    public static int Rank(string? level) => level is null ? -1 : Array.IndexOf(Levels, level);

    /// <summary>A level name from what a page sends: a name, or nothing for everything.</summary>
    public static string? MinLevel(string? asked)
        => Levels.FirstOrDefault(l => l.Equals(asked, StringComparison.OrdinalIgnoreCase));

    /// <summary>A file name the page may ask for: a bare name of a log in the folder, never a path.</summary>
    public static bool SafeName(string? name)
        => !string.IsNullOrEmpty(name) && name == Path.GetFileName(name) && name.IndexOfAny(InvalidChars) < 0 && !name.StartsWith('.')
            && (name.EndsWith(".log", StringComparison.OrdinalIgnoreCase) || name.EndsWith(".txt", StringComparison.OrdinalIgnoreCase));

    /// <summary>
    /// A day's server log: Serilog's daily file, log_yyyyMMdd.log, going on in log_yyyyMMdd_001.log, _002 and so on once a
    /// day's reaches its size limit (Jellyfin 12.4: Jellyfin.Server/Resources/Configuration/logging.json:27-31; the
    /// fallback in Jellyfin.Server/Helpers/StartupHelpers.cs:278).
    /// </summary>
    [GeneratedRegex(@"^log_(?<day>\d{8})(?:_(?<part>\d{3,9}))?\.log$")]
    private static partial Regex DayLogName();

    /// <summary>
    /// A day's server log (<see cref="DayLogName"/>): its day, the server's own date, and part (0 for log_yyyyMMdd.log,
    /// 1 for _001…). Null for another file: a server log under a name of one's own (below) among them. The rule Health
    /// picks its files by, and the log page words its days by.
    /// </summary>
    public static (string Day, int Part)? DayLog(string name)
    {
        var m = DayLogName().Match(name);
        return m.Success ? (m.Groups["day"].Value, m.Groups["part"].Success ? int.Parse(m.Groups["part"].Value, CultureInfo.InvariantCulture) : 0) : null;
    }

    /// <summary>A file of the log folder as the Server log page lists it: its kind, and a day's log's day and part.</summary>
    public static LogFileLine FileLine(string name, long? size, DateTime? modifiedUtc)
    {
        var day = DayLog(name);
        return new LogFileLine { Name = name, Size = size, ModifiedUtc = modifiedUtc, Kind = KindOf(name), Day = day?.Day, Part = day?.Part };
    }

    /// <summary>
    /// What a file in the log folder is. Jellyfin 12.4 writes three kinds of file there besides its own log: a
    /// conversion's ffmpeg log (FFmpeg.Transcode-…, MediaBrowser.MediaEncoding/Transcoding/TranscodeManager.cs:467) and
    /// a Live TV recording's (record-transcode-….txt, src/Jellyfin.LiveTv/IO/EncodedRecorder.cs:99), "ffmpeg"; and an
    /// app's uploaded log (upload_….log, MediaBrowser.Controller/ClientEvent/ClientEventLogger.cs:27), "other". Every
    /// other file is Jellyfin's own, "server": a logging.json of one's own in the config folder (Jellyfin.Server/
    /// Program.cs:403) may name it otherwise, or roll it by another interval than the day.
    /// </summary>
    public static string KindOf(string name)
        => name.StartsWith("FFmpeg", StringComparison.OrdinalIgnoreCase) || name.StartsWith("record-transcode-", StringComparison.Ordinal) ? "ffmpeg"
            : name.StartsWith("upload_", StringComparison.Ordinal) ? "other"
            : "server";

    /// <summary>
    /// The lines of a stream from its position, each with the byte offset it starts at. A last line without its end
    /// is left out (still being written), but for a file that is <paramref name="complete"/>. <paramref name="heard"/> is
    /// called with each part read.
    /// </summary>
    public static IEnumerable<(long Offset, string Text)> Lines(Stream stream, bool complete = false, Action? heard = null)
    {
        var start = stream.Position;
        var buffer = new byte[64 * 1024];
        var pending = new MemoryStream();
        var lineStart = start;
        var position = start;
        int read;
        while ((read = stream.Read(buffer, 0, buffer.Length)) > 0)
        {
            heard?.Invoke();
            var from = 0;
            for (var i = 0; i < read; i++)
            {
                if (buffer[i] != (byte)'\n')
                {
                    continue;
                }

                pending.Write(buffer, from, i - from);
                yield return (lineStart, Decode(pending));
                pending.SetLength(0);
                from = i + 1;
                lineStart = position + i + 1;
            }

            pending.Write(buffer, from, read - from);
            position += read;
        }

        if (complete && pending.Length > 0)
        {
            yield return (lineStart, Decode(pending));
        }
    }

    /// <summary>
    /// Entries from lines: a line in Jellyfin's format starts one, and the lines after it (an exception, its stack)
    /// are its detail. Lines before the first entry, or in a file of another format (ffmpeg's), are entries of their
    /// own without a level. Each is <see cref="LogEntry.Found"/> when the words of <paramref name="query"/> are in its
    /// message, its source or a line of its detail.
    /// </summary>
    public static IEnumerable<LogEntry> Entries(IEnumerable<(long Offset, string Text)> lines, string? query = null)
    {
        var words = query?.Trim() ?? string.Empty;
        bool Has(string? text) => text?.Contains(words, StringComparison.OrdinalIgnoreCase) ?? false; // no words: in all
        LogEntry? current = null;
        StringBuilder? detail = null;
        foreach (var (offset, text) in lines)
        {
            var m = EntryLine().Match(text);
            if (m.Success)
            {
                if (current is not null)
                {
                    yield return Finish(current, detail);
                }

                var (source, shortSource) = SourceOf(m);
                var message = m.Groups["message"].Value;
                current = new LogEntry
                {
                    Offset = offset,
                    Line = text,
                    Time = m.Groups["at"].Value,
                    Level = Short[m.Groups["level"].Value],
                    FullSource = source,
                    Source = shortSource,
                    Message = Cut(message, MaxMessage),
                    Found = Has(message) || Has(source)
                };
                detail = null;
            }
            else if (current is not null && current.Level is not null)
            {
                current.Found = current.Found || Has(text);
                detail ??= new StringBuilder();
                if (detail.Length < MaxDetail)
                {
                    detail.Append(detail.Length == 0 ? string.Empty : "\n").Append(text);
                }
            }
            else
            {
                if (current is not null)
                {
                    yield return Finish(current, detail);
                }

                current = text.Length == 0 ? null : new LogEntry { Offset = offset, Line = text, Message = Cut(text, MaxMessage), Found = Has(text) };
                detail = null;
            }
        }

        if (current is not null)
        {
            yield return Finish(current, detail);
        }
    }

    // At least the level asked: entries without one show with every level.
    private static bool AtLeast(LogEntry e, string? minLevel) => minLevel is null || e.Level is null || Rank(e.Level) >= Rank(minLevel);

    /// <summary>
    /// A page of a file, newest first: up to <paramref name="limit"/> matching entries before the offset
    /// <paramref name="before"/> (from the end when null), or the newest <paramref name="limit"/> from
    /// <paramref name="after"/> on (following; the entry at that offset again, as it may have grown). Either way they are
    /// among the last <see cref="MaxRead"/> bytes. <paramref name="mark"/> is the <see cref="LogEntry.Mark"/> of the entry at
    /// that offset, or with neither at <paramref name="last"/>, as it was read before. It is read again at its place: with
    /// another there now, or none, the page says <see cref="LogPage.Replaced"/>. <paramref name="heard"/> is called with
    /// each part read.
    /// </summary>
    public static LogPage Read(Stream stream, string name, string? minLevel, string? query, long? before, long? after, int limit, string? mark = null, Action? heard = null, long? last = null)
    {
        var size = stream.Length;
        var page = new LogPage { File = name, Size = size };
        long start = 0;
        var skipped = false;
        if (after is { } a)
        {
            start = Math.Clamp(a, 0, size);
            if (size - start > MaxRead)
            {
                start = size - MaxRead; // grown by more since: what was written in between is left out
                skipped = true;
            }
        }
        else if (size > MaxRead)
        {
            start = size - MaxRead;
            page.Cut = true;
        }

        stream.Position = start;
        var lines = Lines(stream, KindOf(name) == "other", heard); // an app's uploaded log, as it was sent
        if (start > 0 && (after is null || skipped))
        {
            lines = lines.Skip(1); // the first line read is most likely cut
        }

        var found = new Queue<LogEntry>();
        var older = skipped;
        LogEntry? end = null; // the last entry read
        foreach (var e in Entries(lines, query))
        {
            if (before is { } b && e.Offset >= b)
            {
                break;
            }

            end = e;

            if (!e.Found || !AtLeast(e, minLevel))
            {
                continue;
            }

            found.Enqueue(e);
            if (found.Count > limit)
            {
                found.Dequeue();
                older = true;
            }
        }

        page.Entries = found.Reverse().ToList();
        page.More = older;
        page.Last = end?.Offset ?? start;
        page.LastMark = end?.Mark;
        page.Replaced = mark is not null && MarkAt(stream, before ?? after ?? last ?? 0, KindOf(name) == "other", heard) != mark;
        return page;
    }

    // The mark of the entry whose first line is at the offset, wherever that is in a very large file.
    private static string? MarkAt(Stream stream, long offset, bool complete, Action? heard)
    {
        stream.Position = Math.Max(0, offset);
        return Entries(Lines(stream, complete, heard).Take(1)).FirstOrDefault()?.Mark;
    }

    /// <summary>An <see cref="EntryLine"/> match's source, in full and its last part ("ProviderManager"); nulls for none.</summary>
    internal static (string? Full, string? Short) SourceOf(Match m)
    {
        var source = m.Groups["source"];
        return source.Success ? (source.Value, source.Value[(source.Value.LastIndexOf('.') + 1)..]) : (null, null);
    }

    private static LogEntry Finish(LogEntry e, StringBuilder? detail)
    {
        if (e.Found && detail is { Length: > 0 })
        {
            e.Detail = detail.Length >= MaxDetail ? detail.ToString(0, MaxDetail) + "…" : detail.ToString();
        }

        return e;
    }

    private static string Decode(MemoryStream bytes)
    {
        var text = Encoding.UTF8.GetString(bytes.GetBuffer(), 0, (int)bytes.Length);
        return text.EndsWith('\r') ? text[..^1] : text;
    }

    private static string Cut(string text, int max) => text.Length <= max ? text : text[..max] + "…";

    /// <summary>
    /// Log files newest first: by write time, then by name (files with one write time, a copy or a restore, in one order
    /// whatever the folder lists them in; a day's later part, log_yyyyMMdd_001.log, first). A day's log whose write time isn't
    /// known comes just before the days' logs its name puts it after.
    /// </summary>
    public static IOrderedEnumerable<LogFileLine> Ordered(IEnumerable<LogFileLine> files)
    {
        var all = files.ToList();
        var days = all.Where(f => f.Day is not null).ToList();
        DateTime? Written(LogFileLine f) => f.ModifiedUtc is not null || f.Day is null ? f.ModifiedUtc
            : days.Where(o => string.CompareOrdinal(o.Name, f.Name) < 0).Max(o => o.ModifiedUtc);
        return all.OrderByDescending(Written).ThenByDescending(f => f.Name, StringComparer.Ordinal);
    }

    /// <summary>
    /// The file a page shows first and follows: the newest of Jellyfin's own logs, a day's log (<see cref="DayLog"/>)
    /// whenever there is one, so another file written since (a tool's log, which <see cref="KindOf"/> can't tell from
    /// Jellyfin's) isn't taken for today's; the newest of the others on a server that names its log otherwise. Of those,
    /// the one <paramref name="followed"/> stays until another was written <see cref="TakesOver"/> later: two logs written
    /// side by side (all of it, and its errors) would take turns.
    /// </summary>
    public static string? Newest(IEnumerable<LogFileLine> files, string? followed = null)
    {
        var server = Ordered(files.Where(f => f.Kind == "server")).ToList();
        if (server.Find(f => f.Day is not null) is { } day)
        {
            return day.Name;
        }

        var newest = server.FirstOrDefault();
        var still = server.FirstOrDefault(f => f.Name == followed);
        return still is { ModifiedUtc: null } || newest?.ModifiedUtc - still?.ModifiedUtc < TakesOver ? followed : newest?.Name; // either missing: the newest
    }
}
