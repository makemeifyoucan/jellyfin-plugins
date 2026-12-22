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
/// Joining a book whose files are in different formats. ffmpeg can't read those as one list (<see cref="JoinKind"/>), so
/// each file is decoded on its own to one kind of raw audio, one after the other, straight into the encoder. They are all
/// decoded once before that, to measure them: the chapters go where the files really start, and a file cut short stops
/// the job before anything is encoded.
/// </summary>
public sealed partial class M4bCombiner
{
    // The raw audio between the decoders and the encoder: ffmpeg's f32le, whose loudest sounds aren't cut off.
    private const string RawFormat = "f32le";
    private const int RawSampleBytes = 4;

    // How far off a length may be, in seconds, once the files are measured: a file's as it states it, and the new file's.
    private const double MeasuredSlack = 3;

    // What a file must share with the others for ffmpeg to join them itself. Its concat demuxer decodes every file with the
    // first one's decoder and header (libavformat concatdec.c, copy_stream_props): files that differ in what that header
    // holds would lose audio or play garbled, at their full length. A .aac file has no such header, so beside an .m4a the
    // copy is broken too (ffmpeg fails, or gives the new file a wrong length).
    private static string JoinKind(ProbeInfo p) => p.Codec == "mp3"
        ? p.Codec // each frame carries its own header
        : string.Join('|', p.Codec, p.Profile, p.SampleRate, p.Channels, p.Bits, p.Codebooks, p.HasHeader);

    /// <summary>
    /// The probes with each file's length as it decodes, not as it says or as ffprobe guessed it, and a real bit rate in
    /// place of a guessed one. A file that plays shorter than it says stops the job.
    /// </summary>
    private async Task<List<ProbeInfo>> MeasureAsync(Book book, IReadOnlyList<ProbeInfo> probes, int rate, int channels, CancellationToken ct)
    {
        var all = await EachAsync(book.Files.Zip(probes).ToList(), async (file, token) =>
        {
            var (path, probe) = (file.First.Path, file.Second);
            var seconds = await DecodeAsync(path, probe, rate, channels, Stream.Null, token).ConfigureAwait(false);
            if (probe.StatedSeconds - seconds > MeasuredSlack)
            {
                throw new InvalidOperationException($"{Path.GetFileName(path)} plays only {seconds:0} of its {probe.StatedSeconds:0} seconds: it may be cut short or damaged. Nothing was changed.");
            }

            if (probe.StatedSeconds is null && seconds > 0)
            {
                // No length to check either: a guessed one, or one worked out from its bytes, is wrong for healthy files too.
                var bytes = await FfTools.SoundBytesAsync(_encoder.ProbePath, path, probe.Codec, token).ConfigureAwait(false);
                probe = probe with { BitRate = (long)(bytes * 8 / seconds) };
            }

            return probe with { DurationSeconds = seconds };
        }, ct).ConfigureAwait(false);
        return all.ToList();
    }

    /// <summary>The new file's sources, decoded one after the other into the encoder's input.</summary>
    private async Task DecodeAllAsync(Book book, Output o, MeasuredFiles files, Stream to, CancellationToken ct)
    {
        foreach (var (i, probe) in o.Inputs.Zip(files.Probes))
        {
            await DecodeAsync(book.Files[i].Path, probe, files.Rate, o.Channels, to, ct).ConfigureAwait(false);
        }
    }

    /// <summary>Decodes one file into <paramref name="to"/> as raw audio, and returns its length in seconds.</summary>
    private async Task<double> DecodeAsync(string file, ProbeInfo probe, int rate, int channels, Stream to, CancellationToken ct)
    {
        var args = new List<string> { "-hide_banner", "-nostdin", "-v", "error", "-i", file, "-map", "0:a:0" };
        if (channels == 2 && SidesOf(probe) is { } sides)
        {
            args.AddRange(new[] { "-af", sides });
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

        return bytes / (double)(RawSampleBytes * channels) / rate;
    }

    // The filter that puts one channel on both sides as loud as it was: "-ac 2" alone makes it 3 dB quieter than the stereo
    // beside it (libswresample rematrix.c, M_SQRT1_2). Null where that alone will do.
    private static string? SidesOf(ProbeInfo probe)
    {
        if (probe.Codec is "mp3" or "aac")
        {
            // It can go from mono (FC) to stereo (FL, FR) or back part way, so by name. Any other layout is made stereo first.
            return "aformat=channel_layouts=mono|stereo,pan=stereo|FL=FL+FC|FR=FR+FC";
        }

        return probe.Channels == 1 ? "pan=stereo|c0=c0|c1=c0" : null; // by its place: the one channel can have any name
    }

    // The raw audio, as ffmpeg's arguments before the decoders' output and the encoder's input.
    private static string[] RawArgs(int rate, int channels) => new[]
    {
        "-f", RawFormat, "-ar", rate.ToString(CultureInfo.InvariantCulture), "-ac", channels.ToString(CultureInfo.InvariantCulture)
    };

    /// <summary>A new file's sources, to decode each on its own: the raw audio's sample rate, and their probes (MeasureAsync's).</summary>
    private sealed record MeasuredFiles(int Rate, IReadOnlyList<ProbeInfo> Probes)
    {
        /// <summary>Where a file starts in the new file.</summary>
        public long StartOf(int index) => TimeSpan.FromSeconds(Probes.Take(index).Sum(p => p.DurationSeconds)).Ticks;
    }
}
