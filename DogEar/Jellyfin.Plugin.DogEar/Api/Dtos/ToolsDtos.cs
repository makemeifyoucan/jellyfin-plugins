using System;
using System.Collections.Generic;

namespace Jellyfin.Plugin.DogEar.Api;

#pragma warning disable CA2227, CA1002 // DTOs

public sealed class HealthIssueDto
{
    /// <summary>Gets or sets the issue kind: nomatch, nocover, layout, duplicate, gap, unprobed, nochapters.</summary>
    public string Kind { get; set; } = string.Empty;

    public Guid BookId { get; set; }

    public string Title { get; set; } = string.Empty;

    public string? Author { get; set; }

    public string Detail { get; set; } = string.Empty;

    public string? Path { get; set; }
}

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

    /// <summary>Gets or sets the number of original files kept aside after an earlier combine (0 = none).</summary>
    public int OriginalFiles { get; set; }

    public long OriginalBytes { get; set; }
}

public sealed class CombineRequest
{
    /// <summary>Gets or sets a value indicating whether the files become one (the default), or each is converted on its own.</summary>
    public bool OneFile { get; set; } = true;

    /// <summary>Gets or sets the format: aac (the default), opus or mp3.</summary>
    public string? Format { get; set; }
}

/// <summary>What DogEar can't read just now, for its settings page (admins only: it names file paths).</summary>
public sealed class DataStatusDto
{
    /// <summary>Gets or sets the settings' state: read, unavailable (can't be read for now) or broken.</summary>
    public string Settings { get; set; } = "read";

    public string? SettingsPath { get; set; }

    /// <summary>
    /// Gets or sets the data files that can't be read just now: DogEar saves nothing to them, and holds what acts outside
    /// its own files, until they read.
    /// </summary>
    public List<string> UnreadFiles { get; set; } = new();
}
