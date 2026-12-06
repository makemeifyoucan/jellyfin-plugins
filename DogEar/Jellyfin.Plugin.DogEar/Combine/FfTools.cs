using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace Jellyfin.Plugin.DogEar.Combine;

/// <summary>What ffprobe says about one audio file.</summary>
public sealed record ProbeInfo(string Codec, int SampleRate, int Channels, long BitRate, double DurationSeconds, int ChapterCount);

/// <summary>One chapter of a new file, in milliseconds from its start.</summary>
public sealed record OutChapter(string Title, long StartMs, long EndMs);

/// <summary>
/// Runs Jellyfin's own ffmpeg / ffprobe (jellyfin-ffmpeg in the official image) and writes their input files.
/// </summary>
public static class FfTools
{
    // The encoders each ffmpeg has, by its path: asked once, as they only change with a new ffmpeg.
    private static readonly ConcurrentDictionary<string, HashSet<string>> Encoders = new(StringComparer.Ordinal);

    /// <summary>Whether the ffmpeg at <paramref name="ffmpeg"/> has the named encoder (libopus, libmp3lame, aac).</summary>
    public static async Task<bool> HasEncoderAsync(string ffmpeg, string encoder, CancellationToken ct)
    {
        if (!Encoders.TryGetValue(ffmpeg, out var names))
        {
            var (code, stdout, _) = await RunAsync(ffmpeg, new[] { "-hide_banner", "-encoders" }, null, ct).ConfigureAwait(false);
            if (code != 0)
            {
                return false;
            }

            // After the legend, one line per encoder: " A....D libopus    libopus Opus (codec opus)".
            names = stdout.Split('\n')
                .SkipWhile(l => !l.TrimStart().StartsWith("---", StringComparison.Ordinal))
                .Skip(1)
                .Select(l => l.Split(' ', StringSplitOptions.RemoveEmptyEntries))
                .Where(p => p.Length > 1)
                .Select(p => p[1])
                .ToHashSet(StringComparer.Ordinal);
            Encoders[ffmpeg] = names;
        }

        return names.Contains(encoder);
    }

    public static async Task<ProbeInfo?> ProbeAsync(string ffprobe, string file, CancellationToken ct)
    {
        var (code, stdout, _) = await RunAsync(
            ffprobe,
            new[] { "-v", "error", "-show_entries", "stream=codec_type,codec_name,sample_rate,channels,bit_rate:format=duration,bit_rate", "-show_chapters", "-of", "json", file },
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
        var chapters = root.TryGetProperty("chapters", out var ch) ? ch.GetArrayLength() : 0;
        return new ProbeInfo(
            Str(audio, "codec_name") ?? string.Empty,
            (int)Num(audio, "sample_rate"),
            (int)Num(audio, "channels"),
            (long)(Num(audio, "bit_rate") is > 0 and var br ? br : Num(format, "bit_rate")),
            Num(format, "duration"),
            chapters);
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

    /// <summary>Runs a tool; <paramref name="onLine"/> gets each stdout line as it arrives.</summary>
    public static async Task<(int Code, string Stdout, string Stderr)> RunAsync(string exe, IEnumerable<string> args, Action<string>? onLine, CancellationToken ct)
    {
        var psi = new ProcessStartInfo(exe)
        {
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            UseShellExecute = false,
            CreateNoWindow = true
        };
        foreach (var a in args)
        {
            psi.ArgumentList.Add(a);
        }

        using var p = new Process { StartInfo = psi };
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
            if (e.Data is not null && stderr.Length < 16_000)
            {
                stderr.AppendLine(e.Data);
            }
        };
        p.Start();
        p.BeginOutputReadLine();
        p.BeginErrorReadLine();
        try
        {
            await p.WaitForExitAsync(ct).ConfigureAwait(false);
        }
        catch (OperationCanceledException)
        {
            try
            {
                p.Kill(true);
            }
            catch (InvalidOperationException)
            {
            }

            throw;
        }

        return (p.ExitCode, stdout.ToString(), stderr.ToString());
    }

    /// <summary>A name that is safe as a file name on any of Jellyfin's platforms.</summary>
    public static string SafeFileName(string name)
    {
        var bad = Path.GetInvalidFileNameChars().Concat(new[] { '<', '>', ':', '"', '/', '\\', '|', '?', '*' }).ToHashSet();
        var clean = new string(name.Select(c => bad.Contains(c) || char.IsControl(c) ? '_' : c).ToArray()).Trim().TrimEnd('.');
        return clean.Length == 0 ? "Audiobook" : clean.Length > 150 ? clean[..150] : clean;
    }

    private static string? Str(JsonElement e, string name) =>
        e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.String ? v.GetString() : null;

    private static double Num(JsonElement e, string name)
    {
        if (e.ValueKind != JsonValueKind.Object || !e.TryGetProperty(name, out var v))
        {
            return 0;
        }

        return v.ValueKind == JsonValueKind.Number ? v.GetDouble()
            : double.TryParse(v.GetString(), NumberStyles.Float, CultureInfo.InvariantCulture, out var d) ? d : 0;
    }
}
