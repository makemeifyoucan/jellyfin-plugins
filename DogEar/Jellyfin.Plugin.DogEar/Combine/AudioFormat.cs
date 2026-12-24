using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;

namespace Jellyfin.Plugin.DogEar.Combine;

/// <summary>
/// A format a book's files can be made into: its codec (as ffprobe names it), container and encoder, the bitrates it is
/// encoded at (any in the range, or only those of <paramref name="Bitrates"/>), and its sample rate when it has its own.
/// Files already in the codec are copied, not encoded again.
/// </summary>
public sealed record AudioFormat(string Id, string Name, string Extension, string Encoder, int MinKbps, int MonoKbps, int StereoKbps, int? SampleRate = null, IReadOnlyList<int>? Bitrates = null)
{
    /// <summary>AAC in m4b, as Combine always made it: close to the source's bitrate.</summary>
    public static readonly AudioFormat Aac = new("aac", "AAC", ".m4b", "aac", 32, 96, 128);

    /// <summary>
    /// Opus in m4b (an MP4 container): bitrates enough for speech, never above the source's, at 48 kHz (Opus's own
    /// rate). Plays in browsers without the licensed codecs, such as Jellyfin Desktop's Qt-based apps.
    /// </summary>
    public static readonly AudioFormat Opus = new("opus", "Opus", ".m4b", "libopus", 16, 48, 64, SampleRate: 48000);

    /// <summary>
    /// MP3 with ID3 chapters, at a constant bitrate (exact seeking on old players), never above the source's. MP3 has a
    /// fixed set of bitrates; LAME would round any other up to the next one, above the source's.
    /// </summary>
    public static readonly AudioFormat Mp3 = new("mp3", "MP3", ".mp3", "libmp3lame", 32, 64, 96, Bitrates: new[] { 32, 40, 48, 56, 64, 80, 96 });

    public static IReadOnlyList<AudioFormat> All { get; } = new[] { Aac, Opus, Mp3 };

    /// <summary>Gets the codec name ffprobe gives this format's audio.</summary>
    public string Codec => Id;

    /// <summary>Gets a value indicating whether the format goes in an MP4 container (m4b), else in MP3's own.</summary>
    public bool Mp4 => Extension == ".m4b";

    /// <summary>
    /// How long the sound of a file it was encoded into is, from its frames, each as long as its encoder makes them: 1,024
    /// samples of AAC, 20 ms of Opus.
    /// </summary>
    public double SecondsOf(long frames, int sampleRate) => Codec == Opus.Codec ? frames * 0.02 : frames * 1024.0 / sampleRate;

    public static AudioFormat? Find(string? id) => All.FirstOrDefault(f => string.Equals(f.Id, id?.Trim(), StringComparison.OrdinalIgnoreCase));

    /// <summary>The bitrate to encode at: the source's, within the format's range for the channel count (its top when the source's is unknown).</summary>
    public int Kbps(long sourceBitRate, int channels)
    {
        var max = channels == 1 ? MonoKbps : StereoKbps;
        var source = (int)Math.Min(sourceBitRate / 1000, int.MaxValue);
        var kbps = source > 0 ? Math.Clamp(source, MinKbps, max) : max;
        return Bitrates is { } fixedSet ? fixedSet.Last(b => b <= kbps) : kbps;
    }

    /// <summary>ffmpeg's arguments for the audio: a copy, or an encode at <paramref name="kbps"/>.</summary>
    public IEnumerable<string> AudioArgs(bool copy, int kbps, int channels)
    {
        if (copy)
        {
            return new[] { "-c:a", "copy" };
        }

        var args = new List<string> { "-c:a", Encoder, "-b:a", kbps.ToString(CultureInfo.InvariantCulture) + "k", "-ac", channels.ToString(CultureInfo.InvariantCulture) };
        if (SampleRate is { } hz)
        {
            args.AddRange(new[] { "-ar", hz.ToString(CultureInfo.InvariantCulture) });
        }

        return args;
    }

    /// <summary>ffmpeg's arguments for the container: m4b with its index first (playback starts before the whole file is read), or MP3 with ID3v2.3 tags (the version old players read).</summary>
    public IEnumerable<string> MuxArgs() => Mp4
        ? new[] { "-movflags", "+faststart", "-f", "mp4" }
        : new[] { "-id3v2_version", "3", "-f", "mp3" };
}
