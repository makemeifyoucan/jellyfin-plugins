using System;

namespace Jellyfin.Plugin.DogEar.Api;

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
