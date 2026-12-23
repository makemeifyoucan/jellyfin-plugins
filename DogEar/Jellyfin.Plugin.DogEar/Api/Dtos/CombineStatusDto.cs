using System;

namespace Jellyfin.Plugin.DogEar.Api;

public sealed class CombineStatusDto
{
    /// <summary>Gets or sets one of: none, queued, running, verifying, done, failed.</summary>
    public string State { get; set; } = "none";

    public double Percent { get; set; }

    public string? Message { get; set; }

    public string? OutputPath { get; set; }

    /// <summary>Gets or sets why the book can't be combined into one file (null = it can).</summary>
    public string? CannotCombine { get; set; }

    /// <summary>Gets or sets why the book's files can't be combined or converted at all (null = they can).</summary>
    public string? CannotConvert { get; set; }

    public int FileCount { get; set; }

    /// <summary>Gets or sets the codecs of the book's files (aac, mp3, opus, …), each once; empty while a job runs.</summary>
    public string[] Codecs { get; set; } = Array.Empty<string>();

    /// <summary>Gets or sets the format the book's files can be joined into at once: not encoded again, nor measured first (null = none, or a job runs).</summary>
    public string? JoinsInto { get; set; }

    /// <summary>Gets or sets the number of original files kept aside after an earlier combine (0 = none).</summary>
    public int OriginalFiles { get; set; }

    public long OriginalBytes { get; set; }
}
