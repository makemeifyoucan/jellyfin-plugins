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

    // What a file must share with the others for ffmpeg to join them itself. Its concat demuxer decodes every file with the
    // first one's decoder and header (libavformat concatdec.c, copy_stream_props): files that differ in what that header
    // holds would lose audio or play garbled, at their full length. A .aac file has no such header, so beside an .m4a the
    // copy is broken too (ffmpeg fails, or gives the new file a wrong length).
    private static string JoinKind(ProbeInfo p) => p.Codec == "mp3"
        ? p.Codec // each frame carries its own header
        : string.Join('|', p.Codec, p.Profile, p.SampleRate, p.Channels, p.Bits, p.Codebooks, p.Codec == "aac" && p.Container == "aac");

    /// <summary>The probes with each file's length as it decodes, not as it says: an mp3's is a little off, or a guess.</summary>
    private async Task<List<ProbeInfo>> MeasureAsync(Book book, IReadOnlyList<ProbeInfo> probes, int rate, int channels, CancellationToken ct)
    {
        var seconds = await EachAsync(probes.Count, (i, token) => DecodeAsync(book.Files[i].Path, rate, channels, Stream.Null, token), ct).ConfigureAwait(false);
        for (var i = 0; i < probes.Count; i++)
        {
            var said = probes[i].DurationSeconds;
            if (said - seconds[i] > Math.Max(3, said * 0.005))
            {
                throw new InvalidOperationException($"{Path.GetFileName(book.Files[i].Path)} plays only {seconds[i]:0} of its {said:0} seconds: it may be cut short or damaged. Nothing was changed.");
            }
        }

        return probes.Select((p, i) => p with { DurationSeconds = seconds[i] }).ToList();
    }

    /// <summary>The new file's sources, decoded one after the other into the encoder's input.</summary>
    private async Task DecodeAllAsync(Book book, Output o, int rate, Stream to, CancellationToken ct)
    {
        foreach (var i in o.Inputs)
        {
            await DecodeAsync(book.Files[i].Path, rate, o.Channels, to, ct).ConfigureAwait(false);
        }
    }

    /// <summary>Decodes one file into <paramref name="to"/> as raw audio, and returns its length in seconds.</summary>
    private async Task<double> DecodeAsync(string file, int rate, int channels, Stream to, CancellationToken ct)
    {
        var args = new List<string> { "-hide_banner", "-nostdin", "-v", "error", "-i", file, "-map", "0:a:0" };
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

    // The raw audio, as ffmpeg's arguments before the decoders' output and the encoder's input.
    private static string[] RawArgs(int rate, int channels) => new[]
    {
        "-f", RawFormat, "-ar", rate.ToString(CultureInfo.InvariantCulture), "-ac", channels.ToString(CultureInfo.InvariantCulture)
    };
}
