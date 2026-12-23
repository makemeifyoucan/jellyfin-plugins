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
/// encoded again. Each file is decoded on its own to one kind of raw audio, one after the other, straight into the encoder.
/// They are all decoded once before that, to measure them: the chapters go where the files really start, and a file cut short stops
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

    // The same once something says that sound is damaged: a bare file's stray bytes, or an error of ffmpeg's in decoding.
    private const double DamagedSlack = 1;

    // What is let by for each tag of a bare file: ffmpeg loses a few frames at each place where files were joined.
    private const double SlackPerTag = 0.2;

    // ffmpeg's words for sound it couldn't decode (ffmpeg_dec.c) and for a damaged Ogg page (oggdec.c). Its other errors can be
    // about anything in the file, its chapters say.
    private static readonly string[] DamageErrors = { "Error submitting packet to decoder", "Decoding error", "CRC mismatch" };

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
        var (seconds, damaged) = await DecodeAsync(path, probe, rate, channels, Stream.Null, ct).ConfigureAwait(false);

        // What there should be: what the file states, or what a bare one's bytes hold, its stray ones taken for sound.
        var whole = Math.Max(probe.StatedSeconds ?? 0, frames is null ? 0 : frames.Seconds + frames.LostSeconds);
        var slack = (damaged || frames?.LostSeconds > DamagedSlack ? DamagedSlack : MeasuredSlack) + (SlackPerTag * (frames?.Tags ?? 0));
        if (whole - seconds > slack)
        {
            throw new InvalidOperationException($"{Path.GetFileName(path)} plays only {seconds:0} of its {whole:0} seconds: it may be cut short or damaged. Nothing was changed.");
        }

        if (seconds > 0 && (frames is not null || probe.StatedSeconds is null))
        {
            var bytes = frames?.Bytes ?? await FfTools.SoundBytesAsync(_encoder.ProbePath, path, ct).ConfigureAwait(false);
            probe = probe with { BitRate = (long)(bytes * 8 / (frames?.Seconds ?? seconds)) };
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

    /// <summary>Decodes one file into <paramref name="to"/> as raw audio. Returns its length, and whether ffmpeg said that some is damaged.</summary>
    private async Task<(double Seconds, bool Damaged)> DecodeAsync(string file, ProbeInfo probe, int rate, int channels, Stream to, CancellationToken ct)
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

        return (bytes / (double)(RawSampleBytes * channels) / rate, DamageErrors.Any(e => err.Contains(e, StringComparison.Ordinal)));
    }

    // The filter that puts one channel on both sides as loud as it was: "-ac 2" alone makes it 3 dB quieter than the stereo
    // beside it (libswresample rematrix.c, M_SQRT1_2). By the channels' names, as a file joined from others, or ffmpeg's list
    // of mp3s, can go from mono (FC) to stereo (FL, FR) or back part way; any other layout is made stereo first.
    private const string BothSides = "aformat=channel_layouts=mono|stereo,pan=stereo|FL=FL+FC|FR=FR+FC";

    // A file's one channel with another name (left, say) goes by its place.
    private static string SidesOf(ProbeInfo probe) =>
        probe.Channels == 1 && probe.Layout != "mono" ? "pan=stereo|c0=c0|c1=c0" : ByName(probe.Layout) ?? BothSides;

    // The filter for channels that ffmpeg mixes no way, null for others. ffprobe shows channels with no name together as
    // "2 channels (FL+FC)"; those with a left one without its right one, or none in front, are refused (libswresample
    // rematrix.c, sane_layout). The left ones go on the left, the right ones on the right and the others on both; the bass is
    // left out, as ffmpeg does, and all go on a side that would have none.
    private static string? ByName(string layout)
    {
        var at = layout.IndexOf(" channels (", StringComparison.Ordinal);
        if (at < 0)
        {
            return null;
        }

        var names = layout[(at + 11)..].TrimEnd(')').Split('+');
        var heard = Enumerable.Range(0, names.Length).Where(i => !names[i].StartsWith("LFE", StringComparison.Ordinal)).ToList();
        var paired = heard.Select(i => names[i]).All(n => names.Contains(n.Contains('L', StringComparison.Ordinal) ? n.Replace('L', 'R') : n.Replace('R', 'L')));
        if (heard.Count == 0 || (paired && names.Any(n => n is "FL" or "FC")))
        {
            return null;
        }

        return "pan=stereo|" + Side("FL", 'R') + "|" + Side("FR", 'L');

        string Side(string side, char other)
        {
            var its = heard.Where(i => !names[i].Contains(other, StringComparison.Ordinal)).ToList();
            its = its.Count == 0 ? heard : its;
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
