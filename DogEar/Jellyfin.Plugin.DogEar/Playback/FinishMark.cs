using System;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>A file marked finished moments ago: when, and the play of it asked for since that counts (BookService.PlayedAgain).</summary>
public sealed class FinishMark
{
    /// <summary>Gets when it was marked.</summary>
    public DateTime At { get; } = DateTime.UtcNow;

    /// <summary>Gets or sets the play that counts, by its name (UnheardPlays.PlayingAs); null: none.</summary>
    public string? Play { get; set; }
}
