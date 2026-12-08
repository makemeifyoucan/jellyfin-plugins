using System;

namespace Jellyfin.Plugin.ServerControlInterface.Logs;

public sealed class LogFileLine
{
    public string Name { get; set; } = string.Empty;

    public long Size { get; set; }

    public DateTime ModifiedUtc { get; set; }

    /// <summary>Gets or sets "server" (Jellyfin's log) or "ffmpeg" (one conversion's log).</summary>
    public string Kind { get; set; } = "server";
}
