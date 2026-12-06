using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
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
/// Combines a book made of several audio files into one, converts a book's files to another format, or both, with
/// chapters, tags and cover, using Jellyfin's ffmpeg. The formats are AAC or Opus in m4b, or MP3 (<see cref="AudioFormat"/>).
/// Safe by design:
/// <list type="bullet">
/// <item>The new files are written under temporary names and checked (length and chapter count) before anything moves.
/// If moving the originals aside or putting the new files in place fails, every file moved goes back.</item>
/// <item>A new file never takes the name of a file it replaces (Jellyfin would take it for the same item), and the
/// originals are moved into <c>.audiobooks-originals</c> inside the book folder, with an empty <c>.ignore</c> file so
/// Jellyfin skips them. They are only deleted when an admin asks.</item>
/// <item>Everyone's position, finished state and bookmarks are carried to the new files once Jellyfin has added them.</item>
/// </list>
/// Sources already in the chosen codec are copied without re-encoding; the others are encoded (see <see cref="AudioFormat.Kbps"/>).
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
    private readonly ConcurrentDictionary<string, (long Size, DateTime Written, ProbeInfo Info)> _probes = new(StringComparer.Ordinal);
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

    /// <summary>Why nothing can be done with the book's files (null = they can be combined or converted).</summary>
    public static string? CannotConvert(Book book) => CannotConvert(book, Originals(book).Files);

    /// <summary>As <see cref="CannotConvert(Book)"/>, with the number of originals kept (<see cref="Originals"/>) known.</summary>
    public static string? CannotConvert(Book book, int originalFiles)
    {
        if (book.Files.Count == 0)
        {
            return "The book has no files.";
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

        // A second change would put its originals beside the first one's, with the same names.
        if (originalFiles > 0)
        {
            return "The original files of an earlier change are still kept. Delete them first.";
        }

        return null;
    }

    /// <summary>Whether the book can be combined into one file, and why not.</summary>
    public static string? CannotCombine(Book book) => CannotCombine(book, CannotConvert(book));

    /// <summary>As <see cref="CannotCombine(Book)"/>, with <see cref="CannotConvert(Book)"/>'s answer known.</summary>
    public static string? CannotCombine(Book book, string? cannotConvert) => book.Files.Count < 2 ? "The book is already one file." : cannotConvert;

    public CombineStatusDto Status(Guid bookId) => _jobs.TryGetValue(bookId, out var s) ? s : new CombineStatusDto();

    /// <summary>
    /// The book's last job, as its screen shows it: a finished one only while its originals are kept. Once they are
    /// deleted (or the folder is replaced) the book can be changed again, and a book converted file by file keeps its id.
    /// <paramref name="originalFiles"/>: the number of originals kept, when known (<see cref="Originals"/>).
    /// </summary>
    public CombineStatusDto Status(Book book, int? originalFiles = null)
    {
        var s = Status(book.Id);
        if (s.State == "done" && (originalFiles ?? Originals(book).Files) == 0)
        {
            _jobs.TryRemove(KeyValuePair.Create(book.Id, s));
            return new CombineStatusDto();
        }

        return s;
    }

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

    /// <summary>The codecs of the book's files as ffprobe names them (aac, mp3, opus, …), each once, in the book's order.</summary>
    public async Task<string[]> CodecsAsync(Book book, CancellationToken ct)
    {
        try
        {
            var probes = await ProbeAllAsync(book, ct).ConfigureAwait(false);
            return probes.Where(p => p is not null).Select(p => p!.Codec).Distinct(StringComparer.Ordinal).ToArray();
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogDebug(ex, "Could not read the formats of '{Title}'", book.Title);
            return Array.Empty<string>();
        }
    }

    public bool DeleteOriginals(Book book)
    {
        // Only once every file of the book is in place: right after a change Jellyfin still lists the old files for a
        // moment, and after a failed change the originals folder may still hold a file that couldn't be put back.
        var dir = OriginalsDir(book);
        if (dir is null || !Directory.Exists(dir) || book.Files.Count == 0 || book.Files.Any(f => !File.Exists(f.Path)) || Busy(Status(book.Id)))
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

    /// <summary>
    /// Queues a job: the book's files combined into one (<paramref name="oneFile"/>), or each file not yet in the
    /// format converted on its own. Returns an error message instead when it can't start.
    /// </summary>
    public async Task<string?> StartAsync(Book book, bool oneFile, AudioFormat format, CancellationToken ct)
    {
        if ((oneFile ? CannotCombine(book) : CannotConvert(book)) is { } why)
        {
            return why;
        }

        if (!oneFile)
        {
            var probes = await ProbeAllAsync(book, ct).ConfigureAwait(false);
            if (Array.FindIndex(probes, p => p is null) is var missing and >= 0)
            {
                return "Could not read " + Path.GetFileName(book.Files[missing].Path) + ".";
            }

            if (probes.All(p => p!.Codec == format.Codec))
            {
                return AlreadyIn(book, format);
            }
        }

        var status = new CombineStatusDto { State = "queued", Message = "Waiting for another book to finish" };
        lock (_startLock) // two requests at once (a retry) start one job
        {
            if (_jobs.TryGetValue(book.Id, out var existing) && Busy(existing))
            {
                return null;
            }

            if (IsPlaying(book))
            {
                return "Someone is listening to this book. Stop playback first.";
            }

            _jobs[book.Id] = status;
        }

        _ = Task.Run(() => RunAsync(book, oneFile, format, status, _stopping.Token));
        return null;
    }

    private static bool Busy(CombineStatusDto s) => s.State is "queued" or "running" or "verifying";

    private static string AlreadyIn(Book book, AudioFormat format) =>
        book.Files.Count == 1 ? $"The book is already {format.Name}." : $"The book's files are already {format.Name}.";

    private static string? OriginalsDir(Book book) => book.FolderPath is null ? null : Path.Combine(book.FolderPath, OriginalsFolder);

    private bool IsPlaying(Book book)
    {
        var ids = book.Files.Select(f => f.Id).ToHashSet();
        return _sessions.Sessions.Any(s => s.NowPlayingItem is { } n && ids.Contains(n.Id));
    }

    private async Task RunAsync(Book book, bool oneFile, AudioFormat format, CombineStatusDto status, CancellationToken ct)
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
        var outputs = new List<Output>();
        try
        {
            Directory.CreateDirectory(work);
            status.State = "running";
            status.Message = "Reading the files";
            var found = await ProbeAllAsync(book, ct).ConfigureAwait(false);
            var missing = Array.FindIndex(found, p => p is null);
            if (missing >= 0)
            {
                throw new InvalidOperationException("Could not read " + Path.GetFileName(book.Files[missing].Path));
            }

            var probes = found.Select(p => p!).ToList();
            outputs = Plan(book, oneFile, format, probes);
            if (outputs.Count == 0)
            {
                throw new InvalidOperationException(AlreadyIn(book, format));
            }

            if (outputs.Any(o => !o.Copy) && !_encoder.SupportsEncoder(format.Encoder))
            {
                throw new InvalidOperationException($"This server's ffmpeg can't encode {format.Name}: it has no {format.Encoder} encoder. Jellyfin's own ffmpeg (jellyfin-ffmpeg) has it.");
            }

            var cover = CoverPath(book);
            var total = outputs.Sum(o => o.Seconds);
            var before = 0.0;
            for (var n = 0; n < outputs.Count; n++)
            {
                var o = outputs[n];
                status.Message = o.Copy ? "Joining the files (no re-encoding)"
                    : outputs.Count > 1 ? $"Encoding file {n + 1} of {outputs.Count} to {format.Name} {o.Kbps} kbps"
                    : $"Encoding to {format.Name} {o.Kbps} kbps";
                var done = before;
                await EncodeAsync(book, o, format, cover, work, seconds =>
                {
                    if (total > 0)
                    {
                        status.Percent = Math.Clamp(Math.Round((done + seconds) / total * 100, 1), 0, 99.9);
                    }
                }, ct).ConfigureAwait(false);
                before += o.Seconds;
            }

            status.State = "verifying";
            status.Message = outputs.Count > 1 ? "Checking the new files" : "Checking the new file";
            var checks = new ProbeInfo?[outputs.Count];
            await Parallel.ForEachAsync(Enumerable.Range(0, outputs.Count), new ParallelOptions { MaxDegreeOfParallelism = 4, CancellationToken = ct }, async (i, token) =>
            {
                checks[i] = await FfTools.ProbeAsync(_encoder.ProbePath, outputs[i].Partial, token).ConfigureAwait(false);
            }).ConfigureAwait(false);
            for (var n = 0; n < outputs.Count; n++)
            {
                var (o, check) = (outputs[n], checks[n]);
                if (check is null || Math.Abs(check.DurationSeconds - o.Seconds) > Math.Max(3, o.Seconds * 0.005) || check.ChapterCount != o.Chapters.Count)
                {
                    var which = outputs.Count > 1 ? " (" + Path.GetFileName(o.Final) + ")" : string.Empty;
                    throw new InvalidOperationException(check is null
                        ? $"The new file{which} can't be read."
                        : $"The new file{which} doesn't match: {check.DurationSeconds:0}s and {check.ChapterCount} chapters, expected {o.Seconds:0}s and {o.Chapters.Count}.");
                }
            }

            if (IsPlaying(book))
            {
                throw new InvalidOperationException("Someone started listening while it was being converted; nothing was changed. Try again later.");
            }

            // The commit: originals aside, the new files in place. If any of it fails, everything moved goes back, so
            // the book is left as it was (the new files are then deleted with the other leftovers below).
            var converted = outputs.SelectMany(o => o.Inputs).ToHashSet();
            var newPaths = NewFileList(book, oneFile, outputs);
            RecordMigration(book, newPaths);
            var moved = new List<(string From, string To)>();
            var placed = new List<string>();
            try
            {
                MoveOriginals(folder, book.Files.Where((_, i) => converted.Contains(i)).Select(f => f.Path), moved);
                foreach (var o in outputs)
                {
                    File.Move(o.Partial, o.Final);
                    placed.Add(o.Final);
                }
            }
            catch
            {
                placed.ForEach(TryDelete); // never an original's path: new files always get a name of their own
                RestoreOriginals(folder, moved);
                ForgetMigration(newPaths);
                throw;
            }

            _monitor.ReportFileSystemChanged(folder);
            status.State = "done";
            status.Percent = 100;
            status.OutputPath = outputs[0].Final;
            status.Message = oneFile
                ? $"Combined {book.Files.Count} files into {Path.GetFileName(outputs[0].Final)}. The originals are in {OriginalsFolder}."
                : outputs.Count == 1
                    ? $"Converted {Path.GetFileName(book.Files[outputs[0].Inputs[0]].Path)} to {Path.GetFileName(outputs[0].Final)}. The original is in {OriginalsFolder}."
                    : $"Converted {outputs.Count} files to {format.Name}. The originals are in {OriginalsFolder}.";
            _logger.LogInformation("DogEar: {Message} ('{Title}')", status.Message, book.Title);
        }
        catch (Exception ex)
        {
            status.State = "failed";
            status.Message = ex is OperationCanceledException ? "Cancelled." : ex.Message;
            _logger.LogWarning(ex, "DogEar: changing the files of '{Title}' failed", book.Title);
            outputs.ForEach(o => TryDelete(o.Partial));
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

    // What the job writes: one file of every source (combining), or one of each source not yet in the format, which
    // keeps the book's files (converting). Names are chosen here, so each partial file sits beside its new file.
    private List<Output> Plan(Book book, bool oneFile, AudioFormat format, IReadOnlyList<ProbeInfo> probes)
    {
        var chapters = _books.GetChapters(book, out _);
        // The sources too: on a file system that ignores case, "Book.M4B" is where "Book.m4b" would go.
        var claimed = new HashSet<string>(book.Files.Select(f => f.Path), StringComparer.OrdinalIgnoreCase);
        var outputs = new List<Output>();
        if (oneFile)
        {
            var name = FfTools.SafeFileName(book.Title);
            var final = FreeName(book.FolderPath!, name, "combined", format.Extension, claimed);
            outputs.Add(NewOutput(Enumerable.Range(0, probes.Count).ToList(), final, Path.Combine(book.FolderPath!, name + PartialExtension), Tags(book, format, null)));
            return outputs;
        }

        for (var i = 0; i < probes.Count; i++)
        {
            if (probes[i].Codec == format.Codec)
            {
                continue; // already in the format: stays as it is
            }

            var source = book.Files[i].Path;
            var dir = Path.GetDirectoryName(source)!;
            var stem = WithoutFormatName(Path.GetFileNameWithoutExtension(source));
            var final = FreeName(dir, stem, format.Name, format.Extension, claimed);
            var own = chapters.Where(c => c.FileIndex == i).ToList();
            var title = book.Files.Count == 1 ? null : own.Count == 1 ? own[0].Title : book.Files[i].Name ?? stem;
            var tags = Tags(book, format, title);
            if (book.Files.Count > 1)
            {
                tags["track"] = (i + 1).ToString(CultureInfo.InvariantCulture) + "/" + book.Files.Count.ToString(CultureInfo.InvariantCulture);
            }

            outputs.Add(NewOutput(new[] { i }, final, final + PartialExtension, tags));
        }

        return outputs;

        Output NewOutput(IReadOnlyList<int> inputs, string final, string partial, Dictionary<string, string?> tags)
        {
            var first = probes[inputs[0]];
            var copy = inputs.All(i => probes[i].Codec == format.Codec && probes[i].SampleRate == first.SampleRate && probes[i].Channels == first.Channels);
            var channels = Math.Clamp(inputs.Max(i => probes[i].Channels), 1, 2);
            return new Output(
                inputs,
                partial,
                final,
                ChaptersOf(chapters, inputs, probes),
                tags,
                copy,
                format.Kbps(inputs.Max(i => probes[i].BitRate), channels),
                channels,
                inputs.Sum(i => probes[i].DurationSeconds));
        }
    }

    // stem + extension in dir, else "stem (suffix)" + extension, claimed for this job; a name is taken by any file or folder
    // already there (the sources included) and by another new file of this job.
    private static string FreeName(string dir, string stem, string suffix, string extension, HashSet<string> claimed)
    {
        foreach (var name in new[] { stem + extension, stem + " (" + suffix + ")" + extension })
        {
            var path = Path.Combine(dir, name);
            if (!File.Exists(path) && !Directory.Exists(path) && claimed.Add(path))
            {
                return path;
            }
        }

        throw new InvalidOperationException(stem + " (" + suffix + ")" + extension + " is already there; rename or remove it first.");
    }

    // "Book (Opus)" converted again becomes "Book.mp3", not "Book (Opus) (MP3).mp3".
    private static string WithoutFormatName(string stem)
    {
        foreach (var f in AudioFormat.All)
        {
            var suffix = " (" + f.Name + ")";
            if (stem.Length > suffix.Length && stem.EndsWith(suffix, StringComparison.OrdinalIgnoreCase))
            {
                return stem[..^suffix.Length];
            }
        }

        return stem;
    }

    // The book's files once the job is done, in its order: the one new file, or each file's new one (or itself, when
    // it was already in the format).
    private static List<string> NewFileList(Book book, bool oneFile, IReadOnlyList<Output> outputs)
    {
        if (oneFile)
        {
            return new List<string> { outputs[0].Final };
        }

        var byInput = outputs.ToDictionary(o => o.Inputs[0], o => o.Final);
        return book.Files.Select((f, i) => byInput.TryGetValue(i, out var final) ? final : f.Path).ToList();
    }

    private async Task EncodeAsync(Book book, Output o, AudioFormat format, string? cover, string work, Action<double> progressSeconds, CancellationToken ct)
    {
        var listFile = Path.Combine(work, "files.txt");
        var metaFile = Path.Combine(work, "metadata.txt");
        await File.WriteAllTextAsync(listFile, FfTools.ConcatList(o.Inputs.Select(i => book.Files[i].Path)), ct).ConfigureAwait(false);
        await File.WriteAllTextAsync(metaFile, FfTools.Metadata(o.Tags, o.Chapters), ct).ConfigureAwait(false);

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

        args.AddRange(format.AudioArgs(o.Copy, o.Kbps, o.Channels));
        args.AddRange(format.MuxArgs());
        args.Add(o.Partial);

        var (code, _, err) = await FfTools.RunAsync(_encoder.EncoderPath, args, line =>
        {
            if (line.StartsWith("out_time_us=", StringComparison.Ordinal) && long.TryParse(line.AsSpan(12), out var us))
            {
                progressSeconds(us / 1e6);
            }
        }, ct).ConfigureAwait(false);
        if (code != 0)
        {
            throw new InvalidOperationException("ffmpeg failed: " + LastLines(err));
        }

        _logger.LogDebug("Wrote {File} for '{Title}'", o.Partial, book.Title);
    }

    /// <summary>What ffprobe says about each of the book's files (null for one it can't read), remembered while a file is unchanged.</summary>
    private async Task<ProbeInfo?[]> ProbeAllAsync(Book book, CancellationToken ct)
    {
        var files = book.Files.Select(f => f.Path).ToList();
        // Probed a few at a time: books can be hundreds of short files.
        var found = new ProbeInfo?[files.Count];
        await Parallel.ForEachAsync(Enumerable.Range(0, files.Count), new ParallelOptions { MaxDegreeOfParallelism = 4, CancellationToken = ct }, async (i, token) =>
        {
            found[i] = await ProbeAsync(files[i], token).ConfigureAwait(false);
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

    // The book's chapters within the given files, timed from the start of the first with the lengths ffprobe measured
    // (closer to the decoded audio).
    private static List<OutChapter> ChaptersOf(IReadOnlyList<ChapterDto> source, IReadOnlyList<int> inputs, IReadOnlyList<ProbeInfo> probes)
    {
        var offsets = new Dictionary<int, double>();
        var at = 0.0;
        foreach (var i in inputs)
        {
            offsets[i] = at;
            at += probes[i].DurationSeconds;
        }

        var mine = source.Where(c => offsets.ContainsKey(c.FileIndex)).ToList();
        var starts = mine.Select(c => (long)Math.Round((offsets[c.FileIndex] + (c.StartTicks / (double)TimeSpan.TicksPerSecond)) * 1000)).ToList();
        var total = (long)Math.Round(at * 1000);
        var list = new List<OutChapter>();
        for (var i = 0; i < mine.Count; i++)
        {
            var end = i + 1 < mine.Count ? starts[i + 1] : total;
            if (end > starts[i])
            {
                list.Add(new OutChapter(mine[i].Title, starts[i], end));
            }
        }

        return list;
    }

    // The book's tags; title is the book's, or a file's own when the book keeps its files. MP3's ID3 tags have no
    // place for the m4b ones that mark an audiobook and its series.
    private Dictionary<string, string?> Tags(Book book, AudioFormat format, string? fileTitle)
    {
        var rep = book.Representative;
        var tags = new Dictionary<string, string?>
        {
            ["title"] = fileTitle ?? book.Title,
            ["album"] = book.Title,
            ["artist"] = book.Author,
            ["album_artist"] = book.Author,
            ["composer"] = string.Join(", ", _books.NarratorsOf(book)),
            ["genre"] = string.Join("; ", rep.Genres ?? Array.Empty<string>()),
            ["date"] = book.Year?.ToString(CultureInfo.InvariantCulture),
            ["comment"] = rep.Overview
        };
        if (format.Mp4)
        {
            tags["show"] = book.Series;
            tags["episode_id"] = book.SeriesIndex?.ToString(CultureInfo.InvariantCulture);
            tags["media_type"] = "2";
        }

        return tags;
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
    private static void MoveOriginals(string folder, IEnumerable<string> files, List<(string From, string To)> moved)
    {
        var target = Path.Combine(folder, OriginalsFolder);
        Directory.CreateDirectory(target);
        File.WriteAllText(Path.Combine(target, ".ignore"), string.Empty);
        var dirs = new HashSet<string>(StringComparer.Ordinal);
        foreach (var f in files)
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
                _logger.LogError(ex, "DogEar: could not put {File} back after a failed change; it is at {Kept}", from, to);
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

    /// <summary>One new file: the source files it is made of (by index in the book), where it is written and goes, and how.</summary>
    private sealed record Output(
        IReadOnlyList<int> Inputs,
        string Partial,
        string Final,
        IReadOnlyList<OutChapter> Chapters,
        Dictionary<string, string?> Tags,
        bool Copy,
        int Kbps,
        int Channels,
        double Seconds);
}
