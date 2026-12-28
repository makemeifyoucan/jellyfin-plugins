using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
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
/// <item>The job has Jellyfin list the new files, and carries everyone's position, finished state and bookmarks to them.</item>
/// </list>
/// Sources already in the chosen codec are copied without re-encoding; the others are encoded (see <see cref="AudioFormat.Kbps"/>),
/// and so is all of a book whose files, in different formats, become one.
/// This file: what can be done with a book's files, and starting a job. M4bCombiner.Job.cs: running one.
/// M4bCombiner.Join.cs: joining files in different formats. M4bCombiner.Recovery.cs: cleaning up after a stopped one.
/// M4bCombiner.Probe.cs: what ffprobe says about the files. M4bCombiner.Migration.cs: carrying progress to the new files.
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
    private readonly FolderListing _listing;
    private readonly ISessionManager _sessions;
    private readonly ILogger<M4bCombiner> _logger;
    private readonly Storage.JsonFile _pendingFile;
    private readonly Storage.JsonFile _runningFile;
    private readonly object _stuckLock = new();
    private RunningJob? _stuck; // see KeepUndo; under _stuckLock
    private readonly SemaphoreSlim _one = new(1, 1);
    private readonly ConcurrentDictionary<string, CombineStatusDto> _jobs = new(); // by the book's folder: its id can change with its files
    private readonly object _startLock = new();
    private readonly CancellationTokenSource _stopping = new();
    private readonly List<PendingMigration> _pending;
    private bool _disposed; // under _pendingLock

    public M4bCombiner(
        BookIndex index,
        BookService books,
        ProgressStore store,
        BookOverrides overrides,
        IUserManager users,
        IUserDataManager userData,
        IMediaEncoder encoder,
        FolderListing listing,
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
        _listing = listing;
        _sessions = sessions;
        _logger = logger;
        _pendingFile = new Storage.JsonFile(paths, "combine-pending.json", logger);
        _pending = _pendingFile.Read<List<PendingMigration>>() ?? new();
        _runningFile = new Storage.JsonFile(paths, "combine-running.json", logger);

        // Read again while unread (Storage.JsonFile), under _pendingLock as the list's other changes. The pending list is
        // swapped in; a believed Missing keeps the list in memory and saves it. The running record is only marked read:
        // the late cleanup reads it again when it runs (M4bCombiner.Recovery.cs).
        _pendingFile.ReadAgainWith<List<PendingMigration>>((data, read) =>
        {
            lock (_pendingLock)
            {
                if (!_pendingFile.Unread)
                {
                    return;
                }

                if (read)
                {
                    _pending.Clear();
                    _pending.AddRange(data ?? new());
                }

                if (_pendingFile.Settle(read, 0) && !read)
                {
                    SavePending();
                }
            }
        });
        _runningFile.ReadAgainWith<RunningJob>((_, read) =>
        {
            lock (_pendingLock)
            {
                _runningFile.Settle(read, 0);
            }
        });
        _books.FavoriteSaved += OnFavoriteSaved; // until Stop
        _books.ChaptersHeld += ChaptersHeld; // the same
        _books.FilesHeld += FilesHeld; // the same
        _books.RecordAwaited += RecordAwaited; // the same
    }

    public Task StartAsync(CancellationToken cancellationToken)
    {
        if (Plugin.StandsAside)
        {
            return Task.CompletedTask; // another copy of the plugin runs (see the remarks on Plugin): it carries the progress
        }

        _listing.Added += KeepMatch; // until Stop
        StartCleanUp();
        return Task.CompletedTask;
    }

    // Under _pendingLock, which the late cleanup checks _stopping under before it subscribes or lets go of _one: a stopped
    // combiner keeps no subscription, whichever comes first (M4bCombiner.Recovery.cs).
    public Task StopAsync(CancellationToken cancellationToken)
    {
        lock (_pendingLock)
        {
            Stop();
            if (_pendingUnsaved)
            {
                SavePending(); // a last try (see SavePending)
            }
        }

        return Task.CompletedTask;
    }

    public void Dispose()
    {
        lock (_pendingLock)
        {
            if (_disposed)
            {
                return;
            }

            _disposed = true;
            Stop(); // also with no StopAsync before it: no _one is let go once it is disposed
        }

        _stopping.Dispose();
        _one.Dispose();
        _pendingFile.Dispose();
        _runningFile.Dispose();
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

        if (book.Files.Any(f => string.IsNullOrEmpty(f.Path) || !PathUtil.IsUnder(f.Path, book.FolderPath)))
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

    /// <summary>
    /// The book's last job, as its screen shows it: a finished one only while its originals are kept. Once they are
    /// deleted (or the folder is replaced) the book can be changed again.
    /// <paramref name="originalFiles"/>: the number of originals kept, when known (<see cref="Originals"/>).
    /// </summary>
    public CombineStatusDto Status(Book book, int? originalFiles = null)
    {
        if (book.FolderPath is not { } folder || !_jobs.TryGetValue(folder, out var s))
        {
            return new CombineStatusDto(); // a book without a folder of its own has no job (CannotConvert)
        }

        if (s.State == "done" && (originalFiles ?? Originals(book).Files) == 0)
        {
            _jobs.TryRemove(KeyValuePair.Create(folder, s));
            return new CombineStatusDto();
        }

        return s;
    }

    /// <summary>
    /// The originals kept aside for the book. Where they can't all be listed (being deleted just now, or a folder Jellyfin
    /// may not read), what was listed, and at least one: they still count as kept, so no change starts beside them.
    /// </summary>
    public static (int Files, long Bytes) Originals(Book book)
    {
        var dir = OriginalsDir(book);
        if (dir is null || !Directory.Exists(dir))
        {
            return (0, 0);
        }

        var (files, bytes) = (0, 0L);
        try
        {
            foreach (var f in new DirectoryInfo(dir).EnumerateFiles("*", SearchOption.AllDirectories).Where(f => f.Name != ".ignore"))
            {
                files++;
                bytes += f.Length;
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return Directory.Exists(dir) ? (Math.Max(1, files), bytes) : (0, 0);
        }

        return (files, bytes);
    }

    /// <summary>
    /// The codecs of the book's files as ffprobe names them (aac, mp3, opus, …), each once, in the book's order, and the
    /// format they can be joined into at once, as they are (null: they would be encoded again, or measured first).
    /// </summary>
    public async Task<(string[] Codecs, string? JoinsInto)> FormatsAsync(Book book, CancellationToken ct)
    {
        try
        {
            var probes = await ProbeAllAsync(book, ct).ConfigureAwait(false);
            var read = probes.OfType<ProbeInfo>().ToList();
            var joins = read.Count == probes.Length && read.All(p => p.StatedSeconds is not null) ? AudioFormat.All.FirstOrDefault(f => Copies(read, f)) : null;
            return (read.Select(p => p.Codec).Distinct(StringComparer.Ordinal).ToArray(), joins?.Id);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogDebug(ex, "Could not read the formats of '{Title}'", book.Title);
            return (Array.Empty<string>(), null);
        }
    }

    /// <summary>Why the book's original files can't be deleted now, in words for the book page; null when they can.</summary>
    public string? CannotDeleteOriginals(Book book)
    {
        var dir = OriginalsDir(book);
        if (dir is null || !Directory.Exists(dir))
        {
            return "This book has no original files to delete.";
        }

        // A change's originals still to put back (KeepUndo): its reason says what to do, so it comes first.
        if (StuckJob() is { } stuck && stuck.Folder == book.FolderPath)
        {
            return StuckMessage(stuck); // from this one look: a second could find the record gone, and give null
        }

        // A running change has moved the book's files already: its reason, not the missing files'.
        if (Busy(Status(book)))
        {
            return "A change of this book is running: try again when it ends.";
        }

        // Only once every file of the book is in place: after a change whose new files Jellyfin didn't list at once
        // (MoveNowAsync) it lists the old ones until its next look at the folder; or a file went missing some other way.
        if (book.Files.Count == 0 || book.Files.Any(f => !File.Exists(f.Path)))
        {
            return "One of the book's files isn't where Jellyfin lists it: right after a change, try again once Jellyfin has scanned the book (usually a few minutes).";
        }

        return null;
    }

    /// <summary>The reason <see cref="DeleteOriginals"/> gives when the files couldn't be deleted (the server log says why).</summary>
    public const string DeleteFailed = "DogEar couldn't delete the original files (see the server log).";

    /// <summary>
    /// Deletes the book's original files. Returns null once deleted, else why not: <see cref="CannotDeleteOriginals"/>'s
    /// reason, or <see cref="DeleteFailed"/>.
    /// </summary>
    /// <summary>
    /// The reason <see cref="DeleteOriginals"/> gives while a change runs, of any book, or the cleanup after a stopped one
    /// is due: either may still move originals, or put back ones an undo left aside (answered 503).
    /// </summary>
    public const string ChangeUnderWay = "A change is running, or the cleanup after a stopped one is due: try again when it ends.";

    /// <summary>
    /// Deletes the book's original files. Returns null once deleted, else why not: <see cref="ChangeUnderWay"/>,
    /// <see cref="CannotDeleteOriginals"/>'s reason, or <see cref="DeleteFailed"/>. Takes the job lock without waiting,
    /// and holds it while it deletes: no change starts meanwhile, and none is running.
    /// </summary>
    public string? DeleteOriginals(Book book)
    {
        if (!_one.Wait(0))
        {
            return ChangeUnderWay;
        }

        try
        {
            if (CannotDeleteOriginals(book) is { } why)
            {
                return why;
            }

            try
            {
                Directory.Delete(OriginalsDir(book)!, true); // ! : CannotDeleteOriginals returned null, so it exists
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                _logger.LogWarning(ex, "DogEar: could not delete the original files of '{Title}'", book.Title);
                return DeleteFailed;
            }

            _logger.LogInformation("DogEar: deleted the original files of '{Title}'", book.Title);
            return null;
        }
        finally
        {
            _one.Release();
        }
    }

    /// <summary>
    /// Queues a job: the book's files combined into one (<paramref name="oneFile"/>), or each file not yet in the
    /// format converted on its own. Returns an error message instead when it can't start.
    /// </summary>
    public async Task<string?> StartAsync(Book book, bool oneFile, AudioFormat format, CancellationToken ct)
    {
        if ((Stuck() ?? (oneFile ? CannotCombine(book) : CannotConvert(book))) is { } why)
        {
            return why;
        }

        if (!oneFile)
        {
            ProbeInfo?[] probes;
            try
            {
                probes = await ProbeAllAsync(book, ct).ConfigureAwait(false);
            }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                // No ffprobe where Jellyfin's settings say, or output it can't parse: a message, as a job's probe gives.
                _logger.LogWarning(ex, "DogEar: could not read the formats of '{Title}'", book.Title);
                return "Could not read the book's files: " + ex.Message;
            }

            if (CannotRead(book, probes) is { } unreadable)
            {
                return unreadable + ".";
            }

            if (probes.All(p => p?.Codec == format.Codec))
            {
                return AlreadyIn(book, format);
            }
        }

        var status = new CombineStatusDto { State = "queued", Message = "Waiting for another book to finish" };
        lock (_startLock) // two requests at once (a retry) start one job
        {
            // ! : CannotConvert refuses a book without its own folder
            if (_jobs.TryGetValue(book.FolderPath!, out var existing) && Busy(existing))
            {
                return null;
            }

            if (IsPlaying(book))
            {
                return "Someone is listening to this book. Stop playback first.";
            }

            _jobs[book.FolderPath!] = status;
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
}
