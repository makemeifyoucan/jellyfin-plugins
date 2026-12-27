using System.Collections.Generic;
using MediaBrowser.Model.Dlna;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// unflagged-sound: what the filter on a request (<see cref="UnflaggedSoundFilter"/>) tells the sources Jellyfin answers it
/// with (<see cref="UnflaggedSources"/>). One a request.
/// </summary>
public sealed class UnflaggedRequest
{
    /// <summary>Gets or sets the ways the app takes a converted video: none, as every request begins, and no source is marked.</summary>
    public IReadOnlyList<TranscodingProfile> Conversions { get; set; } = [];

    /// <summary>Gets or sets the track the app named without its version, which Jellyfin passes over (MediaInfoHelper.cs v12.4 218-223).</summary>
    public int? Track { get; set; }
}
