using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Metadata;

namespace Jellyfin.Plugin.DogEar.Combine;

/// <summary>
/// Runs Jellyfin's own ffmpeg / ffprobe (jellyfin-ffmpeg in the official image) and writes their input files.
/// </summary>
public static partial class FfTools
{
    // How much of a tool's errors is kept, at least, when it writes more (RunAsync).
    private const int KeptErrors = 16_000;

    public static async Task<ProbeInfo?> ProbeAsync(string ffprobe, string file, CancellationToken ct)
    {
        // At "warning", ffprobe says when it guesses the length (libavformat demux.c, estimate_timings_from_bit_rate).
        var (code, stdout, warnings) = await RunAsync(
            ffprobe,
            new[] { "-v", "warning", "-show_entries", "stream=codec_type,codec_name,profile,sample_rate,channels,channel_layout,duration,bit_rate,extradata:format=format_name,duration,bit_rate", "-show_data", "-show_chapters", "-of", "json", file },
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
        var codec = audio.Str("codec_name") ?? string.Empty;
        var (rate, channels) = ((int)audio.Num("sample_rate"), (int)audio.Num("channels"));
        var layout = audio.Str("channel_layout") ?? string.Empty;
        var bare = format.Str("format_name") is "mp3" or "aac";
        return new ProbeInfo(
            codec,
            rate,
            channels,
            (long)(audio.Num("bit_rate") is > 0 and var br ? br : format.Num("bit_rate")),
            format.Num("duration"),
            root.TryGetProperty("chapters", out var ch) ? ch.GetArrayLength() : 0,
            warnings.Contains("Estimating duration from bitrate", StringComparison.Ordinal) ? null
                : audio.Num("duration") is > 0 and var own ? own : format.Num("duration"),
            layout,
            JoinKind.Of(codec, audio.Str("profile") ?? string.Empty, rate, channels, layout, Dumped(audio.Str("extradata") ?? string.Empty), bare),
            bare,
            Said(warnings));
    }

    /// <summary>The bytes of a file's sound, read through: a cover or another track left out. For a bare one, SoundFrames.</summary>
    public static async Task<long> SoundBytesAsync(string ffprobe, string file, CancellationToken ct)
    {
        var bytes = 0L;
        await RunAsync(
            ffprobe,
            new[] { "-v", "error", "-select_streams", "a:0", "-show_entries", "packet=size", "-of", "csv=p=0", file },
            line => bytes += long.TryParse(line.Trim(','), NumberStyles.None, CultureInfo.InvariantCulture, out var n) ? n : 0,
            ct).ConfigureAwait(false);
        return bytes;
    }

    /// <summary>
    /// How many frames of sound an MP4 file's index lists, read without reading the file through; 0 when it can't be read.
    /// </summary>
    public static async Task<long> FramesInIndexAsync(string ffprobe, string file, CancellationToken ct)
    {
        var (_, frames, _) = await RunAsync(ffprobe, new[] { "-v", "error", "-select_streams", "a:0", "-show_entries", "stream=nb_frames", "-of", "csv=p=0", file }, null, ct).ConfigureAwait(false);
        return long.TryParse(frames.Trim().Trim(','), NumberStyles.None, CultureInfo.InvariantCulture, out var n) ? n : 0;
    }

    /// <summary>What a tool's errors say, each once, without the part of ffmpeg it is from ("[aac @ 0x5581c2a0] ").</summary>
    public static IReadOnlyList<string> Said(string errors) =>
        errors.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).Select(l => LineSource().Replace(l, string.Empty))
            .Where(l => !l.StartsWith("Last message repeated", StringComparison.Ordinal)).Distinct().ToArray();

    [GeneratedRegex(@"^(\[[^\]]* @ [0-9a-fx]+\] )+")]
    private static partial Regex LineSource();

    // The bytes in ffprobe's dump of them: "<offset>: <hex pairs>  <text>" a line.
    private static byte[] Dumped(string dump) =>
        Convert.FromHexString(string.Concat(dump.Split('\n', StringSplitOptions.RemoveEmptyEntries).Select(l => l[(l.IndexOf(": ", StringComparison.Ordinal) + 2)..].Split("  ")[0])).Replace(" ", string.Empty, StringComparison.Ordinal));

    /// <summary>
    /// The concat demuxer's list file. Seconds: a measured file's length, as ffmpeg could guess it wrong, and start the next
    /// file by the guess.
    /// </summary>
    public static string ConcatList(IEnumerable<(string Path, double? Seconds)> files)
    {
        var sb = new StringBuilder("ffconcat version 1.0\n");
        foreach (var (path, seconds) in files)
        {
            sb.Append("file '").Append(path.Replace("'", "'\\''", StringComparison.Ordinal)).Append("'\n");
            if (seconds is { } length)
            {
                sb.Append("duration ").Append(length.ToString("0.000000", CultureInfo.InvariantCulture)).Append('\n');
            }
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
    /// returns; a tool that ends before it has taken it all is told by its code and errors, as any other failure.
    /// </summary>
    public static async Task<(int Code, string Stdout, string Stderr)> RunAsync(
        string exe,
        IEnumerable<string> args,
        Action<string>? onLine,
        CancellationToken ct,
        Func<Stream, CancellationToken, Task>? read = null,
        Func<Stream, CancellationToken, Task>? feed = null)
    {
        if (read is not null && onLine is not null)
        {
            throw new ArgumentException("read doesn't go with onLine.", nameof(read));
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

        // At the same time: a tool stops taking its input when its output isn't taken.
        var feeding = feed is null ? Task.FromResult<IOException?>(null) : FeedAsync(p, feed, ct);
        var reading = read is null ? Task.CompletedTask : read(p.StandardOutput.BaseStream, ct);
        try
        {
            await foreach (var ended in Task.WhenEach(feeding, reading).ConfigureAwait(false))
            {
                await ended.ConfigureAwait(false); // the first that failed says why
            }

            await p.WaitForExitAsync(ct).ConfigureAwait(false);
        }
        catch
        {
            await KillAsync(p).ConfigureAwait(false);
            await Task.WhenAll(feeding, reading).ConfigureAwait(ConfigureAwaitOptions.SuppressThrowing);
            throw;
        }

        if (p.ExitCode == 0 && await feeding.ConfigureAwait(false) is { } unfed)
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
    /// And one Jellyfin lists: it passes over files whose names begin with a dot, or are or end in ".sample" or ".minta"
    /// (IgnorePatterns.cs v12.4), so the book would be gone.
    /// </summary>
    public static string SafeFileName(string name)
    {
        var bad = Path.GetInvalidFileNameChars().Concat(new[] { '<', '>', ':', '"', '/', '\\', '|', '?', '*' }).ToHashSet();
        var clean = new string(name.Select(c => bad.Contains(c) || char.IsControl(c) ? '_' : c).ToArray()).TrimStart('.', ' ').TrimEnd().TrimEnd('.');
        clean = clean.Length == 0 ? "Audiobook" : Library.TextCut.Utf8(Library.TextCut.Chars(clean, 150), 200);
        return PassedOver().IsMatch(clean) ? clean + " audiobook" : clean;
    }

    [GeneratedRegex(@"(^|\.)(sample|minta)$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex PassedOver();
}
