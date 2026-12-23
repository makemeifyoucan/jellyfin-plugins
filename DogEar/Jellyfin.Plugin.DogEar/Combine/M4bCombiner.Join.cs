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
/// They are all decoded once before that, to measure them: the chapters go where the files really start, and a file cut short
/// stops the job before anything is encoded. Files read as one list are measured when one of them states no length, and of
/// files converted one by one, those that state none. Of a bare one that is measured, ffmpeg gets the frames alone
/// (<see cref="SoundFrames"/>): it loses some of the sound beside a tag or stray bytes, and can stop there.
/// </summary>
public sealed partial class M4bCombiner
{
    // The raw audio between the decoders and the encoder: ffmpeg's f32le, whose loudest sounds aren't cut off.
    private const string RawFormat = "f32le";
    private const int RawSampleBytes = 4;

    // How far off a length may be, in seconds, once the files are measured: a file's as it states it, and the new file's.
    private const double MeasuredSlack = 3;

    // The same where a length is known for sure, or ffmpeg found damage.
    private const double TightSlack = 1;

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
        var (seconds, errors, frames) = await DecodeAsync(path, probe, rate, channels, Stream.Null, ct).ConfigureAwait(false);

        // What there should be: what a bare file's bytes hold, its stray ones taken for sound, and what the file states, which
        // can be a little off. What ffprobe said too, as it opened the file, isn't about the sound: about its chapters, say.
        var held = frames?.Seconds + frames?.LostSeconds;
        var stated = probe.StatedSeconds;
        var damaged = frames is null && FfTools.Said(errors).Except(probe.Warnings).Any();
        var whole = held - seconds > TightSlack ? held : stated - seconds > (damaged ? TightSlack : MeasuredSlack) ? stated : null;
        if (whole is not null)
        {
            throw new InvalidOperationException($"{Path.GetFileName(path)} plays only {seconds:0} of its {whole:0} seconds: it may be cut short or damaged. Nothing was changed.");
        }

        if (seconds > 0 && (frames is not null || probe.StatedSeconds is null))
        {
            var bytes = frames?.Bytes ?? await FfTools.SoundBytesAsync(_encoder.ProbePath, path, ct).ConfigureAwait(false);
            probe = probe with { BitRate = (long)(bytes * 8 / (frames?.Seconds ?? seconds)) };
        }

        return probe with { DurationSeconds = seconds, Measured = true, Bare = frames is not null };
    }

    // Whether the new file's sources can go to ffmpeg as one run of frames (FramesOfAllAsync), when they aren't decoded each on
    // its own: bare files, measured.
    private static bool AllFrames(Output o) => o.Sources.All(p => p is { Bare: true, Measured: true });

    /// <summary>The frames of the new file's sources, one after the other.</summary>
    private static async Task FramesOfAllAsync(Book book, Output o, Stream to, CancellationToken ct)
    {
        foreach (var i in o.Inputs)
        {
            await SoundFrames.ReadAsync(book.Files[i].Path, to, ct).ConfigureAwait(false);
        }
    }

    // What ffmpeg gets a bare file's frames as.
    private static string[] FramesArgs(ProbeInfo probe) => new[] { "-f", probe.Codec == "aac" ? "aac" : "mp3", "-i", "pipe:0" };

    /// <summary>The new file's sources, decoded one after the other into the encoder's input.</summary>
    private async Task DecodeAllAsync(Book book, Output o, int rate, Stream to, CancellationToken ct)
    {
        foreach (var (i, probe) in o.Inputs.Zip(o.Sources))
        {
            await DecodeAsync(book.Files[i].Path, probe, rate, o.Channels, to, ct).ConfigureAwait(false);
        }
    }

    /// <summary>Decodes one file into <paramref name="to"/> as raw audio. Returns its length, ffmpeg's errors, and a bare file's frames.</summary>
    private async Task<(double Seconds, string Errors, SoundFrames? Frames)> DecodeAsync(string file, ProbeInfo probe, int rate, int channels, Stream to, CancellationToken ct)
    {
        SoundFrames? frames = null;
        var (bytes, asItIs) = (0L, !probe.Bare);
        var run = probe.Bare ? await FromAsync(FramesArgs(probe), FeedAsync).ConfigureAwait(false) : default;
        if (asItIs)
        {
            run = await FromAsync(new[] { "-i", file }, null).ConfigureAwait(false);
        }

        if (run.Code != 0)
        {
            throw new InvalidOperationException($"ffmpeg could not decode {Path.GetFileName(file)}: " + LastLines(run.Stderr));
        }

        return (bytes / (double)(RawSampleBytes * channels) / rate, run.Stderr, frames);

        Task<(int Code, string Stdout, string Stderr)> FromAsync(string[] input, Func<Stream, CancellationToken, Task>? feed)
        {
            var args = new[] { "-hide_banner", "-nostdin", "-v", "error" }.Concat(input).Concat(new[] { "-map", "0:a:0" })
                .Concat(channels == 2 ? new[] { "-af", SidesOf(probe) } : Array.Empty<string>())
                .Concat(RawArgs(rate, channels)).Append("pipe:1");
            return FfTools.RunAsync(_encoder.EncoderPath, args, null, ct, ReadAsync, feed);
        }

        async Task FeedAsync(Stream input, CancellationToken token)
        {
            frames = await SoundFrames.ReadAsync(file, input, token).ConfigureAwait(false);
            asItIs = frames is null; // not reached when ffmpeg ended before it had them all: that is its own failure
        }

        async Task ReadAsync(Stream from, CancellationToken token)
        {
            var buffer = new byte[81920];
            for (int n; (n = await from.ReadAsync(buffer, token).ConfigureAwait(false)) > 0; bytes += n)
            {
                await to.WriteAsync(buffer.AsMemory(0, n), token).ConfigureAwait(false);
            }
        }
    }

    // The filter that puts one channel on both sides as loud as it was: "-ac 2" alone makes it 3 dB quieter than the stereo
    // beside it (libswresample rematrix.c, M_SQRT1_2). By the channels' names, as a file joined from others, or ffmpeg's list
    // of mp3s, can go from mono (FC) to stereo (FL, FR) or back part way; any other layout is made stereo first.
    private const string BothSides = "aformat=channel_layouts=mono|stereo,pan=stereo|FL=FL+FC|FR=FR+FC";

    private static string SidesOf(ProbeInfo probe) => ByName(probe.Layout) ?? BothSides;

    // The filter for channels whose layout has no name of its own, null for others: ffmpeg refuses to mix some of those
    // (libswresample rematrix.c, sane_layout) and leaves channels it doesn't know out of others. ffprobe shows them by their
    // own names, "2 channels (FL+FC)". The left ones go on the left, the right ones on the right and the others on both, 3 dB
    // quieter than a side's own front one, as in ffmpeg's mixes; the bass is left out, as there. A side that would have none
    // gets them all.
    private static string? ByName(string layout)
    {
        var at = layout.IndexOf(" channels (", StringComparison.Ordinal);
        if (at < 0)
        {
            return null;
        }

        var channels = layout[(at + 11)..].TrimEnd(')').Split('+').Index().ToList();
        var heard = channels.Where(c => !c.Item.StartsWith("LFE", StringComparison.Ordinal)).ToList();
        heard = heard.Count == 0 ? channels : heard;
        return "pan=stereo|" + Side("FL", 'R') + "|" + Side("FR", 'L');

        string Side(string front, char other)
        {
            var its = heard.Where(c => !c.Item.Contains(other, StringComparison.Ordinal)).ToList();
            its = its.Count == 0 ? heard : its;
            var total = its.Sum(c => Weight(c.Item));

            // Never 1: ffmpeg refuses channels that are only put in another order too.
            return front + "=" + string.Join('+', its.Select(c =>
                string.Create(CultureInfo.InvariantCulture, $"{Math.Min(0.9999, Weight(c.Item) / total):0.0000}*c{c.Index}")));

            double Weight(string name) => name == front ? 1 : Math.Sqrt(0.5);
        }
    }

    // The raw audio, as ffmpeg's arguments before the decoders' output and the encoder's input.
    private static string[] RawArgs(int rate, int channels) => new[]
    {
        "-f", RawFormat, "-ar", rate.ToString(CultureInfo.InvariantCulture), "-ac", channels.ToString(CultureInfo.InvariantCulture)
    };
}
