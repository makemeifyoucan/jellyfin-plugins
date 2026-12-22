using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Metadata;

namespace Jellyfin.Plugin.DogEar.Combine;

/// <summary>What ffprobe says about one audio file.</summary>
// Profile: the codec's profile (AAC's LC, HE-AAC, Main), empty where ffprobe names none. BitRate: the stream's, else
// the whole file's. Bits: a lossless codec's bits per sample, else 0. Codebooks: a Vorbis file's, as a short
// hash of its setup header, empty for another codec. HasHeader: the file has a header for the
// decoder (its extradata), as an .m4a's AAC does and a .aac file doesn't. StatedSeconds: the
// sound's own length as the file states it (another track can be longer), null when it states none (a .aac file, an mp3
// with no Xing header): DurationSeconds and BitRate are then guesses from its first seconds, which can be many times off
// (CountSoundAsync).
public sealed record ProbeInfo(string Codec, int SampleRate, int Channels, long BitRate, double DurationSeconds, int ChapterCount, string Profile, int Bits, string Codebooks, bool HasHeader, double? StatedSeconds);

/// <summary>One chapter of a new file, in milliseconds from its start.</summary>
public sealed record OutChapter(string Title, long StartMs, long EndMs);

/// <summary>
/// Runs Jellyfin's own ffmpeg / ffprobe (jellyfin-ffmpeg in the official image) and writes their input files.
/// </summary>
public static class FfTools
{
    // How much of a tool's errors is kept, at least, when it writes more (RunAsync).
    private const int KeptErrors = 16_000;

    public static async Task<ProbeInfo?> ProbeAsync(string ffprobe, string file, CancellationToken ct)
    {
        // At "warning", ffprobe says when it guesses the length (libavformat demux.c, estimate_timings_from_bit_rate).
        var (code, stdout, warnings) = await RunAsync(
            ffprobe,
            new[] { "-v", "warning", "-show_entries", "stream=codec_type,codec_name,profile,sample_rate,channels,duration,bit_rate,bits_per_raw_sample,extradata:format=duration,bit_rate", "-show_data", "-show_chapters", "-of", "json", file },
            null,
            ct).ConfigureAwait(false);
        if (code != 0 || string.IsNullOrWhiteSpace(stdout))
        {
            return null;
        }

        using var doc = JsonDocument.Parse(stdout);
        var root = doc.RootElement;
        JsonElement audio = default;
        if (root.TryGetProperty("streams", out var streams))
        {
            audio = streams.EnumerateArray().FirstOrDefault(s => s.TryGetProperty("codec_type", out var t) && t.GetString() == "audio");
        }

        if (audio.ValueKind != JsonValueKind.Object)
        {
            return null;
        }

        root.TryGetProperty("format", out var format);
        var extradata = audio.Str("extradata") ?? string.Empty;
        var chapters = root.TryGetProperty("chapters", out var ch) ? ch.GetArrayLength() : 0;
        return new ProbeInfo(
            audio.Str("codec_name") ?? string.Empty,
            (int)audio.Num("sample_rate"),
            (int)audio.Num("channels"),
            (long)(audio.Num("bit_rate") is > 0 and var br ? br : format.Num("bit_rate")),
            format.Num("duration"),
            chapters,
            audio.Str("profile") ?? string.Empty,
            (int)audio.Num("bits_per_raw_sample"),
            audio.Str("codec_name") == "vorbis" ? VorbisCodebooks(extradata) : string.Empty,
            !string.IsNullOrWhiteSpace(extradata),
            warnings.Contains("Estimating duration from bitrate", StringComparison.Ordinal) ? null
                : audio.Num("duration") is > 0 and var own ? own : format.Num("duration"));
    }

    /// <summary>
    /// Reads a file that states no length through: its sound's bytes, tags and cover left out, and the seconds they are
    /// at its bit rate, null when that isn't constant. Damage a decoder skips is in those bytes, so a file that plays
    /// shorter than that has lost sound.
    /// </summary>
    public static async Task<(long Bytes, double? Seconds)> CountSoundAsync(string ffprobe, string file, CancellationToken ct)
    {
        var packets = new Dictionary<(string Duration, long Bytes), int>(); // how many there are of each
        await RunAsync(
            ffprobe,
            new[] { "-v", "error", "-select_streams", "a:0", "-show_entries", "packet=duration_time,size", "-of", "csv=p=0", file },
            line =>
            {
                if (line.Split(',') is [var duration, var size, ..] && long.TryParse(size, NumberStyles.None, CultureInfo.InvariantCulture, out var n))
                {
                    packets[(duration, n)] = packets.GetValueOrDefault((duration, n)) + 1;
                }
            },
            ct).ConfigureAwait(false);
        if (packets.Count == 0)
        {
            return (0, null);
        }

        // Constant: a byte more or less in every packet but the odd one (damage makes one big packet).
        var bytes = packets.Sum(p => p.Key.Bytes * p.Value);
        var usual = packets.MaxBy(p => p.Value).Key;
        var alike = packets.Where(p => p.Key.Duration == usual.Duration && Math.Abs(p.Key.Bytes - usual.Bytes) <= 1).ToList();
        var (count, size) = (alike.Sum(p => p.Value), alike.Sum(p => p.Key.Bytes * p.Value));
        if (count < 0.99 * packets.Values.Sum() || !double.TryParse(usual.Duration, NumberStyles.Float, CultureInfo.InvariantCulture, out var each))
        {
            return (bytes, null);
        }

        return (bytes, bytes * each * count / size);
    }

    // The setup header in a Vorbis stream's extradata (its last part: after byte 5 and "vorbis", Vorbis I section 4.2.1),
    // hashed; the comment header before it holds the tags. extradata is ffprobe's dump: "<offset>: <hex pairs>  <text>".
    private static string VorbisCodebooks(string extradata)
    {
        var hex = string.Concat(extradata.Split('\n', StringSplitOptions.RemoveEmptyEntries).Select(l => l[(l.IndexOf(": ", StringComparison.Ordinal) + 2)..].Split("  ")[0])).Replace(" ", string.Empty, StringComparison.Ordinal);
        var data = Convert.FromHexString(hex);
        var setup = data.AsSpan().LastIndexOf("\u0005vorbis"u8);
        return setup < 0 ? string.Empty : Convert.ToHexString(SHA256.HashData(data.AsSpan(setup)))[..8];
    }

    /// <summary>The concat demuxer's list file.</summary>
    public static string ConcatList(IEnumerable<string> files)
    {
        var sb = new StringBuilder("ffconcat version 1.0\n");
        foreach (var f in files)
        {
            sb.Append("file '").Append(f.Replace("'", "'\\''", StringComparison.Ordinal)).Append("'\n");
        }

        return sb.ToString();
    }

    /// <summary>An FFMETADATA1 file with tags and chapters.</summary>
    public static string Metadata(IReadOnlyDictionary<string, string?> tags, IReadOnlyList<OutChapter> chapters)
    {
        var sb = new StringBuilder(";FFMETADATA1\n");
        foreach (var (k, v) in tags)
        {
            if (!string.IsNullOrWhiteSpace(v))
            {
                sb.Append(k).Append('=').Append(Escape(v)).Append('\n');
            }
        }

        foreach (var c in chapters)
        {
            sb.Append("[CHAPTER]\nTIMEBASE=1/1000\n")
                .Append("START=").Append(c.StartMs.ToString(CultureInfo.InvariantCulture)).Append('\n')
                .Append("END=").Append(c.EndMs.ToString(CultureInfo.InvariantCulture)).Append('\n')
                .Append("title=").Append(Escape(c.Title)).Append('\n');
        }

        return sb.ToString();
    }

    public static string Escape(string s)
    {
        var sb = new StringBuilder(s.Length);
        foreach (var ch in s)
        {
            if (ch is '=' or ';' or '#' or '\\' or '\n')
            {
                sb.Append('\\');
            }

            if (ch != '\r')
            {
                sb.Append(ch);
            }
        }

        return sb.ToString();
    }

    /// <summary>
    /// Runs a tool; <paramref name="onLine"/> gets each stdout line as it arrives. <paramref name="read"/> takes stdout as
    /// it is instead, for audio (Stdout is then empty). <paramref name="feed"/> writes the tool's stdin, closed when it
    /// returns; a tool that ends before it has taken it all is told by its code and errors, as any other failure. Not with
    /// <paramref name="read"/>: stdout is read once stdin is written, and a tool stops when its output isn't taken.
    /// </summary>
    public static async Task<(int Code, string Stdout, string Stderr)> RunAsync(
        string exe,
        IEnumerable<string> args,
        Action<string>? onLine,
        CancellationToken ct,
        Func<Stream, CancellationToken, Task>? read = null,
        Func<Stream, CancellationToken, Task>? feed = null)
    {
        if (read is not null && (feed is not null || onLine is not null))
        {
            throw new ArgumentException("read goes with neither feed nor onLine.", nameof(read));
        }

        using var p = new Process { StartInfo = StartInfo(exe, args, feed is not null) };
        var stdout = new StringBuilder();
        var stderr = new StringBuilder();
        p.OutputDataReceived += (_, e) =>
        {
            if (e.Data is null)
            {
                return;
            }

            if (onLine is null)
            {
                stdout.AppendLine(e.Data);
            }
            else
            {
                onLine(e.Data);
            }
        };
        p.ErrorDataReceived += (_, e) =>
        {
            // The last of it is kept: a failure's reason is what the tool writes last, after any warnings.
            if (e.Data is not null)
            {
                stderr.AppendLine(e.Data);
                if (stderr.Length > 2 * KeptErrors)
                {
                    stderr.Remove(0, stderr.Length - KeptErrors);
                }
            }
        };
        p.Start();
        if (read is null)
        {
            p.BeginOutputReadLine();
        }

        p.BeginErrorReadLine();
        IOException? unfed;
        try
        {
            unfed = feed is null ? null : await FeedAsync(p, feed, ct).ConfigureAwait(false);
            if (read is not null)
            {
                await read(p.StandardOutput.BaseStream, ct).ConfigureAwait(false);
            }

            await p.WaitForExitAsync(ct).ConfigureAwait(false);
        }
        catch
        {
            await KillAsync(p).ConfigureAwait(false);
            throw;
        }

        if (unfed is not null && p.ExitCode == 0)
        {
            throw new IOException("The tool ended well without all of its input.", unfed);
        }

        return (p.ExitCode, stdout.ToString(), stderr.ToString());
    }

    private static ProcessStartInfo StartInfo(string exe, IEnumerable<string> args, bool fed)
    {
        var psi = new ProcessStartInfo(exe)
        {
            RedirectStandardInput = fed,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true
        };
        foreach (var a in args)
        {
            psi.ArgumentList.Add(a);
        }

        return psi;
    }

    // Writes the tool's stdin and closes it. Returns why it couldn't all be written (null when it was): most likely the
    // tool ended, and its own code and errors say why.
    private static async Task<IOException?> FeedAsync(Process p, Func<Stream, CancellationToken, Task> feed, CancellationToken ct)
    {
        try
        {
            await using var stdin = p.StandardInput.BaseStream;
            await feed(stdin, ct).ConfigureAwait(false);
            return null;
        }
        catch (IOException ex)
        {
            return ex;
        }
    }

    // Kills a tool that isn't wanted any more, and gives it a moment to end: until then it may hold its new file open.
    private static async Task KillAsync(Process p)
    {
        try
        {
            p.Kill(true);
            using var moment = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            await p.WaitForExitAsync(moment.Token).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is InvalidOperationException or OperationCanceledException)
        {
            // it had ended already, or it takes longer than that
        }
    }

    /// <summary>
    /// A name that is safe as a file name on any of Jellyfin's platforms: at most 150 characters, and 200 bytes as UTF-8,
    /// as Linux takes 255 bytes a name (a title in Chinese has three a character), the job's suffix and extension included.
    /// </summary>
    public static string SafeFileName(string name)
    {
        var bad = Path.GetInvalidFileNameChars().Concat(new[] { '<', '>', ':', '"', '/', '\\', '|', '?', '*' }).ToHashSet();
        var clean = new string(name.Select(c => bad.Contains(c) || char.IsControl(c) ? '_' : c).ToArray()).Trim().TrimEnd('.');
        return clean.Length == 0 ? "Audiobook" : Library.TextCut.Utf8(Library.TextCut.Chars(clean, 150), 200);
    }
}
