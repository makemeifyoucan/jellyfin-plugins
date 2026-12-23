using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Library;

namespace Jellyfin.Plugin.DogEar.Combine;

/// <summary>
/// Joining files that ffmpeg can't read as one list (<see cref="JoinKind"/>): in different formats, or in one that is always
/// encoded again. Each file is decoded on its own to one kind of raw audio, one after the other, straight into the encoder. They are all
/// decoded once before that, to measure them: the chapters go where the files really start, and a file cut short stops
/// the job before anything is encoded. Of files read as one list, or converted one by one, only those that state no length
/// are measured.
/// </summary>
public sealed partial class M4bCombiner
{
    // The raw audio between the decoders and the encoder: ffmpeg's f32le, whose loudest sounds aren't cut off.
    private const string RawFormat = "f32le";
    private const int RawSampleBytes = 4;

    // How far off a length may be, in seconds, once the files are measured: a file's as it states it, and the new file's.
    private const double MeasuredSlack = 3;

    // How much of a file may be missing, in seconds, once something else says that it is damaged: a joined file's stray bytes
    // stay under it.
    private const double DamagedSlack = 1;

    // The part of a bare file that ffmpeg may leave out: it loses a frame or two at each place where files were joined.
    private const double SkippedPart = 0.05;

    // Whether there are several files and ffmpeg can't read them as one list.
    private static bool Mixed(IReadOnlyList<ProbeInfo> probes) => probes.Count > 1 && probes.Any(p => p.Kind is null || p.Kind != probes[0].Kind);

    // Whether the files can go into one of the format as they are. Of one kind, only mp3s can differ in the last two.
    private static bool Copies(IReadOnlyList<ProbeInfo> probes, AudioFormat format) =>
        !Mixed(probes) && probes.All(p => p.Codec == format.Codec && p.SampleRate == probes[0].SampleRate && p.Channels == probes[0].Channels);

    /// <summary>
    /// The probes, those to <paramref name="measure"/> with the file's length as it decodes, not as it says or as ffprobe
    /// guessed it, and a real bit rate in place of a guessed one. A file with sound missing stops the job.
    /// </summary>
    private async Task<List<ProbeInfo>> MeasureAsync(Book book, IReadOnlyList<ProbeInfo> probes, Func<ProbeInfo, bool> measure, int rate, int channels, CancellationToken ct)
    {
        var all = await EachAsync(book.Files.Zip(probes).ToList(), (file, token) =>
            measure(file.Second) ? MeasureAsync(file.First.Path, file.Second, rate, channels, token) : Task.FromResult(file.Second), ct).ConfigureAwait(false);
        return all.ToList();
    }

    private async Task<ProbeInfo> MeasureAsync(string path, ProbeInfo probe, int rate, int channels, CancellationToken ct)
    {
        var frames = probe.Bare ? await SoundFrames.ReadAsync(path, ct).ConfigureAwait(false) : null;
        var (seconds, complained) = await DecodeAsync(path, probe, rate, channels, Stream.Null, ct).ConfigureAwait(false);

        // What the file holds, and what was damaged: a bare file's frames say, as ffmpeg skips some of a healthy one's
        // (SkippedPart); of another, what is missing when ffmpeg complains.
        var stated = probe.StatedSeconds ?? 0;
        var holds = frames?.Seconds ?? seconds;
        var lost = frames?.LostSeconds ?? (complained ? Math.Max(0, stated - seconds) : 0);
        if (lost > DamagedSlack || stated - holds > MeasuredSlack || holds - seconds > Math.Max(MeasuredSlack, holds * SkippedPart))
        {
            var whole = Math.Max(stated, holds + lost);
            throw new InvalidOperationException($"{Path.GetFileName(path)} plays only {Math.Min(holds, seconds):0} of its {whole:0} seconds: it may be cut short or damaged. Nothing was changed.");
        }

        if (seconds > 0 && (frames is not null || probe.StatedSeconds is null))
        {
            var bytes = frames?.Bytes ?? await FfTools.SoundBytesAsync(_encoder.ProbePath, path, ct).ConfigureAwait(false);
            probe = probe with { BitRate = (long)(bytes * 8 / holds) };
        }

        return probe with { DurationSeconds = seconds, Measured = true };
    }

    /// <summary>The new file's sources, decoded one after the other into the encoder's input.</summary>
    private async Task DecodeAllAsync(Book book, Output o, int rate, Stream to, CancellationToken ct)
    {
        foreach (var (i, probe) in o.Inputs.Zip(o.Sources))
        {
            await DecodeAsync(book.Files[i].Path, probe, rate, o.Channels, to, ct).ConfigureAwait(false);
        }
    }

    /// <summary>Decodes one file into <paramref name="to"/> as raw audio, and returns its length in seconds, and whether ffmpeg complained.</summary>
    private async Task<(double Seconds, bool Complained)> DecodeAsync(string file, ProbeInfo probe, int rate, int channels, Stream to, CancellationToken ct)
    {
        var args = new List<string> { "-hide_banner", "-nostdin", "-v", "error", "-i", file, "-map", "0:a:0" };
        if (channels == 2)
        {
            args.AddRange(new[] { "-af", SidesOf(probe) });
        }

        args.AddRange(RawArgs(rate, channels));
        args.Add("pipe:1");
        var bytes = 0L;
        var (code, _, err) = await FfTools.RunAsync(_encoder.EncoderPath, args, null, ct, read: async (from, token) =>
        {
            var buffer = new byte[81920];
            for (int n; (n = await from.ReadAsync(buffer, token).ConfigureAwait(false)) > 0; bytes += n)
            {
                await to.WriteAsync(buffer.AsMemory(0, n), token).ConfigureAwait(false);
            }
        }).ConfigureAwait(false);
        if (code != 0)
        {
            throw new InvalidOperationException($"ffmpeg could not decode {Path.GetFileName(file)}: " + LastLines(err));
        }

        return (bytes / (double)(RawSampleBytes * channels) / rate, err.Length > 0);
    }

    // The filter that puts one channel on both sides as loud as it was: "-ac 2" alone makes it 3 dB quieter than the stereo
    // beside it (libswresample rematrix.c, M_SQRT1_2). By the channels' names, as a file joined from others, or ffmpeg's list
    // of mp3s, can go from mono (FC) to stereo (FL, FR) or back part way; any other layout is made stereo first.
    private const string BothSides = "aformat=channel_layouts=mono|stereo,pan=stereo|FL=FL+FC|FR=FR+FC";

    // A file's one channel with another name (left, say) goes by its place.
    private static string SidesOf(ProbeInfo probe) =>
        probe.Channels == 1 && probe.Layout != "mono" ? "pan=stereo|c0=c0|c1=c0" : ByName(probe.Layout) ?? BothSides;

    // The filter for channels that make no layout with a name, as ffprobe shows them ("2 channels (FL+FC)"), null for others:
    // ffmpeg mixes none that has a left one without its right one (libswresample rematrix.c, sane_layout). The left ones go
    // on the left, the right ones on the right and the others on both; all on a side that would have none.
    private static string? ByName(string layout)
    {
        var at = layout.IndexOf(" channels (", StringComparison.Ordinal);
        if (at < 0)
        {
            return null;
        }

        var names = layout[(at + 11)..].TrimEnd(')').Split('+');
        return "pan=stereo|" + Side("FL", 'R') + "|" + Side("FR", 'L');

        string Side(string side, char other)
        {
            var its = Enumerable.Range(0, names.Length).Where(i => names[i].StartsWith("LFE", StringComparison.Ordinal) || !names[i].Contains(other, StringComparison.Ordinal)).ToList();
            its = its.Count == 0 ? Enumerable.Range(0, names.Length).ToList() : its;
            // Never 1: channels only put in another order are refused too.
            var gain = Math.Min(0.9999, 1.0 / its.Count).ToString("0.0000", CultureInfo.InvariantCulture);
            return side + "=" + string.Join('+', its.Select(i => $"{gain}*c{i}"));
        }
    }

    // The raw audio, as ffmpeg's arguments before the decoders' output and the encoder's input.
    private static string[] RawArgs(int rate, int channels) => new[]
    {
        "-f", RawFormat, "-ar", rate.ToString(CultureInfo.InvariantCulture), "-ac", channels.ToString(CultureInfo.InvariantCulture)
    };
}
