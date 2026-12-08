using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Library;

namespace Jellyfin.Plugin.DogEar.Combine;

/// <summary>
/// What ffprobe says about a book's files (codec, sample rate, channels, bit rate, length), read a few at a time and
/// remembered while a file is unchanged.
/// </summary>
public sealed partial class M4bCombiner
{
    private readonly ConcurrentDictionary<string, (long Size, DateTime Written, ProbeInfo Info)> _probes = new(StringComparer.Ordinal);

    /// <summary>What ffprobe says about each of the book's files (null for one it can't read), remembered while a file is unchanged.</summary>
    private Task<ProbeInfo?[]> ProbeAllAsync(Book book, CancellationToken ct) =>
        ProbeEachAsync(book.Files.Select(f => f.Path).ToList(), ProbeAsync, ct);

    // "Could not read" and the first of the book's files ffprobe couldn't read, or null when it read them all. Starting a
    // job adds a full stop; a running job's failure shows it as it is.
    private static string? CannotRead(Book book, ProbeInfo?[] probes) =>
        Array.FindIndex(probes, p => p is null) is var missing and >= 0 ? "Could not read " + Path.GetFileName(book.Files[missing].Path) : null;

    /// <summary>Each file probed, in order, a few at a time: books can be hundreds of short files.</summary>
    private static async Task<ProbeInfo?[]> ProbeEachAsync(IReadOnlyList<string> files, Func<string, CancellationToken, Task<ProbeInfo?>> probe, CancellationToken ct)
    {
        var found = new ProbeInfo?[files.Count];
        await Parallel.ForEachAsync(Enumerable.Range(0, files.Count), new ParallelOptions { MaxDegreeOfParallelism = 4, CancellationToken = ct }, async (i, token) =>
        {
            found[i] = await probe(files[i], token).ConfigureAwait(false);
        }).ConfigureAwait(false);
        return found;
    }

    private async Task<ProbeInfo?> ProbeAsync(string path, CancellationToken ct)
    {
        if (string.IsNullOrEmpty(path))
        {
            return null;
        }

        var info = new FileInfo(path);
        if (!info.Exists)
        {
            return null;
        }

        if (_probes.TryGetValue(path, out var hit) && hit.Size == info.Length && hit.Written == info.LastWriteTimeUtc)
        {
            return hit.Info;
        }

        var probe = await FfTools.ProbeAsync(_encoder.ProbePath, path, ct).ConfigureAwait(false);
        if (probe is not null)
        {
            if (_probes.Count > 10_000)
            {
                _probes.Clear();
            }

            _probes[path] = (info.Length, info.LastWriteTimeUtc, probe);
        }

        return probe;
    }
}
