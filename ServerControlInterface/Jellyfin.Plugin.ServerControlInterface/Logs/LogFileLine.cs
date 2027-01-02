using System;

namespace Jellyfin.Plugin.ServerControlInterface.Logs;

public sealed class LogFileLine
{
    public string Name { get; set; } = string.Empty;

    /// <summary>Gets or sets its size; null, as its write time then is, when the system couldn't tell them.</summary>
    public long? Size { get; set; }

    public DateTime? ModifiedUtc { get; set; }

    /// <summary>Gets or sets "server" (Jellyfin's log), "ffmpeg" (a conversion's or a recording's) or "other" (<see cref="LogReader.KindOf"/>).</summary>
    public string Kind { get; set; } = "server";

    /// <summary>Gets or sets a day's server log's day, yyyyMMdd in the server's own time; null for another file (<see cref="LogReader.DayLog"/>).</summary>
    public string? Day { get; set; }

    /// <summary>Gets or sets a day's server log's part: 0 for log_yyyyMMdd.log, 1 for _001 and so on; null for another file.</summary>
    public int? Part { get; set; }
}
