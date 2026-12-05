using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Api;
using Jellyfin.Plugin.DogEar.Library;
using Jellyfin.Plugin.DogEar.Playback;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.MediaEncoding;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Combine;

/// <summary>
/// Combines a book made of several audio files into one m4b with chapters, tags and cover, using Jellyfin's ffmpeg.
/// Safe by design:
/// <list type="bullet">
/// <item>The new file is written under a temporary name and checked (length and chapter count) before anything moves.
/// If moving the originals aside or putting the new file in place fails, every file moved goes back.</item>
/// <item>The originals are moved into <c>.audiobooks-originals</c> inside the book folder, with an empty
/// <c>.ignore</c> file so Jellyfin skips them, and are only deleted when an admin asks.</item>
/// <item>Everyone's position, finished state and bookmarks are carried to the new file once Jellyfin has added it.</item>
/// </list>
/// AAC sources are copied without re-encoding; anything else is encoded to AAC at a bitrate close to the source.
/// </summary>
public sealed partial class M4bCombiner : IHostedService, IDisposable
{
    public const string OriginalsFolder = ".audiobooks-originals";
    private const string PartialExtension = ".abp-partial";

    private readonly BookIndex _index;
    private readonly BookService _books;
    private readonly ProgressStore _store;
    private readonly BookOverrides _overrides;
    private readonly IUserManager _users;
    private readonly IUserDataManager _userData;
    private readonly IMediaEncoder _encoder;
    private readonly ILibraryMonitor _monitor;
    private readonly ISessionManager _sessions;
    private readonly ILogger<M4bCombiner> _logger;
    private readonly Storage.JsonFile _pendingFile;
    private readonly SemaphoreSlim _one = new(1, 1);
    private readonly ConcurrentDictionary<Guid, CombineStatusDto> _jobs = new();
    private readonly object _startLock = new();
    private readonly object _pendingLock = new();
    private readonly CancellationTokenSource _stopping = new();
    private List<PendingMigration> _pending = new();

    public M4bCombiner(
        BookIndex index,
        BookService books,
        ProgressStore store,
        BookOverrides overrides,
        IUserManager users,
        IUserDataManager userData,
        IMediaEncoder encoder,
        ILibraryMonitor monitor,
        ISessionManager sessions,
        IApplicationPaths paths,
        ILogger<M4bCombiner> logger)
    {
        _index = index;
        _books = books;
        _store = store;
        _overrides = overrides;
        _users = users;
        _userData = userData;
        _encoder = encoder;
        _monitor = monitor;
        _sessions = sessions;
        _logger = logger;
        _pendingFile = new Storage.JsonFile(paths, "combine-pending.json", logger);
        _pending = _pendingFile.Read<List<PendingMigration>>() ?? new();
    }

    public Task StartAsync(CancellationToken cancellationToken)
    {
        _index.Rebuilt += OnRebuilt;
        return Task.CompletedTask;
    }

    public Task StopAsync(CancellationToken cancellationToken)
    {
        _index.Rebuilt -= OnRebuilt;
        _stopping.Cancel();
        return Task.CompletedTask;
    }

    public void Dispose()
    {
        _stopping.Dispose();
        _one.Dispose();
    }

    /// <summary>Whether the book can be combined, and why not.</summary>
    public static string? CannotCombine(Book book)
    {
        if (book.Files.Count < 2)
        {
            return "The book is already one file.";
        }

        if (book.FolderPath is null)
        {
            return "The book has no folder of its own.";
        }

        var root = book.FolderPath.TrimEnd('/', '\\') + Path.DirectorySeparatorChar;
        if (book.Files.Any(f => string.IsNullOrEmpty(f.Path) || !f.Path.StartsWith(root, StringComparison.Ordinal)))
        {
            return "Some files are outside the book folder.";
        }

        return null;
    }

    public CombineStatusDto Status(Guid bookId) => _jobs.TryGetValue(bookId, out var s) ? s : new CombineStatusDto();

    public static (int Files, long Bytes) Originals(Book book)
    {
        var dir = OriginalsDir(book);
        if (dir is null || !Directory.Exists(dir))
        {
            return (0, 0);
        }

        var files = new DirectoryInfo(dir).EnumerateFiles("*", SearchOption.AllDirectories).Where(f => f.Name != ".ignore").ToList();
        return (files.Count, files.Sum(f => f.Length));
    }

    public bool DeleteOriginals(Book book)
    {
        var dir = OriginalsDir(book);
        if (dir is null || !Directory.Exists(dir) || book.Files.Count != 1)
        {
            return false;
        }

        try
        {
            Directory.Delete(dir, true);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _logger.LogWarning(ex, "DogEar: could not delete the original files of '{Title}'", book.Title);
            return false;
        }

        _logger.LogInformation("DogEar: deleted the original files of '{Title}'", book.Title);
        return true;
    }

    /// <summary>Queues a combine job; returns an error message instead when it can't start.</summary>
    public string? Start(Book book)
    {
        if (CannotCombine(book) is { } why)
        {
            return why;
        }

        var status = new CombineStatusDto { State = "queued", Message = "Waiting for another book to finish" };
        lock (_startLock) // two requests at once (a retry) start one job
        {
            if (_jobs.TryGetValue(book.Id, out var existing) && existing.State is "queued" or "running" or "verifying")
            {
                return null;
            }

            if (IsPlaying(book))
            {
                return "Someone is listening to this book. Stop playback first.";
            }

            _jobs[book.Id] = status;
        }

        _ = Task.Run(() => RunAsync(book, status, _stopping.Token));
        return null;
    }

    private static string? OriginalsDir(Book book) => book.FolderPath is null ? null : Path.Combine(book.FolderPath, OriginalsFolder);

    private bool IsPlaying(Book book)
    {
        var ids = book.Files.Select(f => f.Id).ToHashSet();
        return _sessions.Sessions.Any(s => s.NowPlayingItem is { } n && ids.Contains(n.Id));
    }

    private async Task RunAsync(Book book, CombineStatusDto status, CancellationToken ct)
    {
        try
        {
            await _one.WaitAsync(ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is OperationCanceledException or ObjectDisposedException)
        {
            status.State = "failed"; // the server stopped while it waited its turn
            status.Message = "Cancelled.";
            return;
        }

        var folder = book.FolderPath!;
        var work = Path.Combine(Path.GetTempPath(), "abp-combine-" + book.Id.ToString("N"));
        var partial = Path.Combine(folder, FfTools.SafeFileName(book.Title) + PartialExtension);
        try
        {
            Directory.CreateDirectory(work);
            status.State = "running";
            status.Message = "Reading the files";
            var files = book.Files.Select(f => f.Path).ToList();
            // Probed a few at a time: books can be hundreds of short files.
            var found = new ProbeInfo?[files.Count];
            await Parallel.ForEachAsync(Enumerable.Range(0, files.Count), new ParallelOptions { MaxDegreeOfParallelism = 4, CancellationToken = ct }, async (i, token) =>
            {
                found[i] = await FfTools.ProbeAsync(_encoder.ProbePath, files[i], token).ConfigureAwait(false);
            }).ConfigureAwait(false);
            var missing = Array.FindIndex(found, p => p is null);
            if (missing >= 0)
            {
                throw new InvalidOperationException("Could not read " + Path.GetFileName(files[missing]));
            }

            var probes = found.Select(p => p!).ToList();

            var totalSeconds = probes.Sum(p => p.DurationSeconds);
            var copy = probes.All(p => p.Codec == "aac" && p.SampleRate == probes[0].SampleRate && p.Channels == probes[0].Channels);
            var channels = Math.Clamp(probes.Max(p => p.Channels), 1, 2);
            var kbps = (int)Math.Clamp(probes.Max(p => p.BitRate) / 1000, 32, channels == 1 ? 96 : 128);

            var chapters = BuildChapters(book, probes);
            var listFile = Path.Combine(work, "files.txt");
            var metaFile = Path.Combine(work, "metadata.txt");
            await File.WriteAllTextAsync(listFile, FfTools.ConcatList(files), ct).ConfigureAwait(false);
            await File.WriteAllTextAsync(metaFile, FfTools.Metadata(Tags(book), chapters), ct).ConfigureAwait(false);

            var cover = CoverPath(book);
            var args = new List<string> { "-hide_banner", "-nostdin", "-y", "-v", "error", "-progress", "pipe:1", "-nostats", "-f", "concat", "-safe", "0", "-i", listFile, "-i", metaFile };
            if (cover is not null)
            {
                args.AddRange(new[] { "-i", cover });
            }

            args.AddRange(new[] { "-map", "0:a:0", "-map_metadata", "1", "-map_chapters", "1" });
            if (cover is not null)
            {
                args.AddRange(new[] { "-map", "2:v:0", "-c:v", "copy", "-disposition:v:0", "attached_pic" });
            }

            args.AddRange(copy
                ? new[] { "-c:a", "copy" }
                : new[] { "-c:a", "aac", "-b:a", kbps.ToString(CultureInfo.InvariantCulture) + "k", "-ac", channels.ToString(CultureInfo.InvariantCulture) });
            args.AddRange(new[] { "-movflags", "+faststart", "-f", "mp4", partial });

            status.Message = copy ? "Joining the files (no re-encoding)" : $"Encoding to AAC {kbps} kbps";
            var (code, _, err) = await FfTools.RunAsync(_encoder.EncoderPath, args, line =>
            {
                if (line.StartsWith("out_time_us=", StringComparison.Ordinal) && long.TryParse(line.AsSpan(12), out var us) && totalSeconds > 0)
                {
                    status.Percent = Math.Clamp(Math.Round(us / 1e6 / totalSeconds * 100, 1), 0, 99.9);
                }
            }, ct).ConfigureAwait(false);
            if (code != 0)
            {
                throw new InvalidOperationException("ffmpeg failed: " + LastLines(err));
            }

            status.State = "verifying";
            status.Message = "Checking the new file";
            var check = await FfTools.ProbeAsync(_encoder.ProbePath, partial, ct).ConfigureAwait(false);
            if (check is null || Math.Abs(check.DurationSeconds - totalSeconds) > Math.Max(3, totalSeconds * 0.005) || check.ChapterCount != chapters.Count)
            {
                throw new InvalidOperationException(check is null
                    ? "The new file can't be read."
                    : $"The new file doesn't match: {check.DurationSeconds:0}s and {check.ChapterCount} chapters, expected {totalSeconds:0}s and {chapters.Count}.");
            }

            if (IsPlaying(book))
            {
                throw new InvalidOperationException("Someone started listening while it was being combined; nothing was changed. Try again later.");
            }

            var final = Path.Combine(folder, FfTools.SafeFileName(book.Title) + ".m4b");
            if (File.Exists(final))
            {
                final = Path.Combine(folder, FfTools.SafeFileName(book.Title) + " (combined).m4b");
            }

            // The commit: originals aside, the new file in place. If any of it fails, everything moved goes back,
            // so the book is left as it was (the new file is then deleted with the other leftovers below).
            RecordMigration(book, final, probes);
            var moved = new List<(string From, string To)>();
            try
            {
                MoveOriginals(book, folder, moved);
                File.Move(partial, final);
            }
            catch
            {
                RestoreOriginals(folder, moved);
                ForgetMigration(final);
                throw;
            }

            _monitor.ReportFileSystemChanged(folder);
            status.State = "done";
            status.Percent = 100;
            status.OutputPath = final;
            status.Message = $"Combined {files.Count} files into {Path.GetFileName(final)}. The originals are in {OriginalsFolder}.";
            _logger.LogInformation("DogEar: combined {Count} files of '{Title}' into {File}", files.Count, book.Title, final);
        }
        catch (Exception ex)
        {
            status.State = "failed";
            status.Message = ex is OperationCanceledException ? "Cancelled." : ex.Message;
            _logger.LogWarning(ex, "DogEar: combining '{Title}' failed", book.Title);
            TryDelete(partial);
        }
        finally
        {
            try
            {
                Directory.Delete(work, true);
            }
            catch (IOException)
            {
            }

            _one.Release();
        }
    }

    // Chapters from the book's chapter list, re-timed with the lengths ffprobe measured (closer to the decoded audio).
    private List<OutChapter> BuildChapters(Book book, IReadOnlyList<ProbeInfo> probes)
    {
        var offsets = new double[probes.Count + 1];
        for (var i = 0; i < probes.Count; i++)
        {
            offsets[i + 1] = offsets[i] + probes[i].DurationSeconds;
        }

        var source = _books.GetChapters(book, out _);
        var starts = source.Select(c => (long)Math.Round((offsets[Math.Min(c.FileIndex, probes.Count - 1)] + (c.StartTicks / (double)TimeSpan.TicksPerSecond)) * 1000)).ToList();
        var total = (long)Math.Round(offsets[^1] * 1000);
        var list = new List<OutChapter>();
        for (var i = 0; i < source.Count; i++)
        {
            var end = i + 1 < source.Count ? starts[i + 1] : total;
            if (end > starts[i])
            {
                list.Add(new OutChapter(source[i].Title, starts[i], end));
            }
        }

        return list;
    }

    private Dictionary<string, string?> Tags(Book book)
    {
        var rep = book.Representative;
        return new Dictionary<string, string?>
        {
            ["title"] = book.Title,
            ["album"] = book.Title,
            ["artist"] = book.Author,
            ["album_artist"] = book.Author,
            ["composer"] = string.Join(", ", _books.NarratorsOf(book)),
            ["genre"] = string.Join("; ", rep.Genres ?? Array.Empty<string>()),
            ["date"] = book.Year?.ToString(CultureInfo.InvariantCulture),
            ["comment"] = rep.Overview,
            ["show"] = book.Series,
            ["episode_id"] = book.SeriesIndex?.ToString(CultureInfo.InvariantCulture),
            ["media_type"] = "2"
        };
    }

    private static string? CoverPath(Book book)
    {
        foreach (var item in new[] { book.Representative }.Concat(book.Files))
        {
            var path = item.GetImageInfo(ImageType.Primary, 0)?.Path;
            if (!string.IsNullOrEmpty(path) && File.Exists(path)
                && (path.EndsWith(".jpg", StringComparison.OrdinalIgnoreCase) || path.EndsWith(".jpeg", StringComparison.OrdinalIgnoreCase) || path.EndsWith(".png", StringComparison.OrdinalIgnoreCase)))
            {
                return path;
            }
        }

        return null;
    }

    // The .ignore file goes in first so Jellyfin never sees the moved files as part of the library. Each move is
    // recorded in moved, so a failure part-way can be undone.
    private static void MoveOriginals(Book book, string folder, List<(string From, string To)> moved)
    {
        var target = Path.Combine(folder, OriginalsFolder);
        Directory.CreateDirectory(target);
        File.WriteAllText(Path.Combine(target, ".ignore"), string.Empty);
        var dirs = new HashSet<string>(StringComparer.Ordinal);
        foreach (var f in book.Files.Select(f => f.Path))
        {
            var rel = Path.GetRelativePath(folder, f);
            var dest = Path.Combine(target, rel);
            Directory.CreateDirectory(Path.GetDirectoryName(dest)!);
            File.Move(f, dest, false);
            moved.Add((f, dest));
            if (Path.GetDirectoryName(f) is { } d && d != folder)
            {
                dirs.Add(d);
            }
        }

        // Empty "Disc N" folders left behind go too.
        foreach (var d in dirs.OrderByDescending(d => d.Length))
        {
            try
            {
                if (Directory.Exists(d) && !Directory.EnumerateFileSystemEntries(d).Any())
                {
                    Directory.Delete(d);
                }
            }
            catch (IOException)
            {
            }
        }
    }

    // Undoes MoveOriginals after a failed commit: files go back in reverse order (re-creating "Disc N" folders), and
    // the originals folder goes if the attempt left nothing in it but its .ignore.
    private void RestoreOriginals(string folder, List<(string From, string To)> moved)
    {
        for (var i = moved.Count - 1; i >= 0; i--)
        {
            var (from, to) = moved[i];
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(from)!);
                File.Move(to, from, false);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                _logger.LogError(ex, "DogEar: could not put {File} back after a failed combine; it is at {Kept}", from, to);
            }
        }

        var dir = Path.Combine(folder, OriginalsFolder);
        try
        {
            if (Directory.Exists(dir) && !Directory.EnumerateFiles(dir, "*", SearchOption.AllDirectories).Any(f => Path.GetFileName(f) != ".ignore"))
            {
                Directory.Delete(dir, true);
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _logger.LogDebug(ex, "Could not remove the empty {Folder}", dir);
        }
    }

    private static void TryDelete(string path)
    {
        try
        {
            if (File.Exists(path))
            {
                File.Delete(path);
            }
        }
        catch (IOException)
        {
        }
    }

    private static string LastLines(string text) =>
        string.Join(" ", text.Split('\n', StringSplitOptions.RemoveEmptyEntries | StringSplitOptions.TrimEntries).TakeLast(3));
}
