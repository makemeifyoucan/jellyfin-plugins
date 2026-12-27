using System;
using System.Collections.Generic;
using System.Linq;
using MediaBrowser.Model.Dto;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.MediaInfo;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// unflagged-sound: what the filter on a request (<see cref="UnflaggedSoundFilter"/>) and the sources Jellyfin answers it
/// with (<see cref="UnflaggedSources"/>) share. One a request.
/// </summary>
public sealed class UnflaggedMarks
{
    private readonly HashSet<string> _marked = new(StringComparer.OrdinalIgnoreCase);

    /// <summary>Gets or sets a value indicating whether this request's sources are to be marked: only as the filter says so.</summary>
    public bool Wanted { get; set; }

    public bool Has(MediaSourceInfo source) => source.Id is { } id && _marked.Contains(id);

    /// <summary>Has StreamBuilder check the sound of the track the server picked, where it would look at none.</summary>
    /// <param name="source">A source as Jellyfin is about to answer with it.</param>
    public void Mark(MediaSourceInfo source)
    {
        if (!Unchecked(source))
        {
            return;
        }

        // Read by StreamBuilder alone (675), and never sent to a device (MediaInfoHelper.cs 116-122 carries it by hand).
        source.DefaultAudioIndexSource = AudioIndexSource.User;
        if (source.Id is { } id)
        {
            _marked.Add(id);
        }
    }

    // StreamBuilder looks only at the tracks flagged default (not where the pick is a remembered track: User alone), and
    // none is. A pick with no codec known (a Live TV channel not opened yet) can't be checked: Jellyfin answers that itself.
    private static bool Unchecked(MediaSourceInfo source)
        => source.DefaultAudioIndexSource.HasFlag(AudioIndexSource.Default)
            && !source.MediaStreams.Any(s => s.Type == MediaStreamType.Audio && s.IsDefault)
            && !string.IsNullOrEmpty(source.GetDefaultAudioStream(source.DefaultAudioStreamIndex)?.Codec);
}
