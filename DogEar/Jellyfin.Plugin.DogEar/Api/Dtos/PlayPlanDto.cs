using System;

namespace Jellyfin.Plugin.DogEar.Api;

public sealed class PlayPlanDto
{
    public Guid BookId { get; set; }

    public Guid[] ItemIds { get; set; } = Array.Empty<Guid>();

    public int StartIndex { get; set; }

    public long StartPositionTicks { get; set; }

    /// <summary>Gets or sets a value indicating whether the server already sent the play command to the caller's session.</summary>
    public bool Sent { get; set; }

    public string? Error { get; set; }
}
