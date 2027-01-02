using System;
using System.Collections.Generic;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Serialization;

namespace Jellyfin.Plugin.ServerControlInterface.Logs;

/// <summary>A page of entries, newest first.</summary>
public sealed class LogPage
{
    public string File { get; set; } = string.Empty;

    /// <summary>Gets or sets the file's size when read: where following carries on.</summary>
    public long Size { get; set; }

    public List<LogEntry> Entries { get; set; } = new();

    /// <summary>
    /// Gets or sets a value indicating whether matching entries were left out: older ones, asked for with before = the
    /// last entry's offset; or, following, entries since the offset followed from (more than the limit, or more than
    /// <see cref="LogReader.MaxRead"/> written since), so the page reads the newest again rather than add these.
    /// </summary>
    public bool More { get; set; }

    /// <summary>
    /// Gets or sets where the last entry read starts, matching or not: following carries on from here (that entry
    /// again, as it may still grow), so a quiet filter doesn't read the same stretch again and again.
    /// </summary>
    public long Last { get; set; }

    /// <summary>Gets or sets that entry's <see cref="LogEntry.Mark"/>, to follow on with; null when none was read.</summary>
    public string? LastMark { get; set; }

    /// <summary>
    /// Gets or sets a value indicating whether the entry asked with (before, after or last, with its mark) is no longer there: the
    /// file was cut back or replaced since, a larger one put in its place included, so what was read of it before is gone.
    /// </summary>
    public bool Replaced { get; set; }

    /// <summary>Gets or sets a value indicating whether the file asked for isn't there (any more): only <see cref="Newest"/> is told then.</summary>
    public bool Gone { get; set; }

    /// <summary>Gets or sets a value indicating whether only the end of a very large file was read.</summary>
    public bool Cut { get; set; }

    /// <summary>
    /// Gets or sets the newest of Jellyfin's own logs when following (asked with after), or when the file is gone, else null: a page following
    /// another file moves on to it (a new day's, or the next part of a full one).
    /// </summary>
    public string? Newest { get; set; }
}

/// <summary>One entry of a log: its first line, and the lines that follow it (an exception and its stack).</summary>
public sealed class LogEntry
{
    /// <summary>Gets or sets where the entry starts in the file, in bytes: its id, and where to read on from.</summary>
    public long Offset { get; set; }

    /// <summary>Gets what tells the entry from another at the same offset: a short hash of its first line, which never changes.</summary>
    public string Mark => Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(Line)), 0, 8);

    /// <summary>Gets or sets its first line as the file has it.</summary>
    [JsonIgnore]
    public string Line { get; set; } = string.Empty;

    /// <summary>Gets or sets the time as the log wrote it (the server's own time and zone), or null for a line without one.</summary>
    public string? Time { get; set; }

    /// <summary>Gets or sets Verbose, Debug, Information, Warning, Error or Fatal; null for a line in another format.</summary>
    public string? Level { get; set; }

    /// <summary>Gets or sets the last part of the source's name ("ProviderManager").</summary>
    public string? Source { get; set; }

    public string? FullSource { get; set; }

    public string Message { get; set; } = string.Empty;

    /// <summary>Gets or sets a value indicating whether the words searched for are in it, looked for before it is cut (true with none).</summary>
    [JsonIgnore]
    public bool Found { get; set; }

    /// <summary>Gets or sets the lines after the first, cut to <see cref="LogReader.MaxDetail"/> characters, or null.</summary>
    public string? Detail { get; set; }
}
