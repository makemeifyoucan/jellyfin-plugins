namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// unflagged-sound: what the filter on a request (<see cref="UnflaggedSoundFilter"/>) tells the sources Jellyfin answers it
/// with (<see cref="UnflaggedSources"/>). One a request.
/// </summary>
public sealed class UnflaggedRequest
{
    /// <summary>Gets or sets a value indicating whether this request's sources are to be marked: only as the filter says so.</summary>
    public bool Wanted { get; set; }
}
