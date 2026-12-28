using System;
using System.Collections.Generic;
using System.Linq;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.DogEar.Playback;
using MediaBrowser.Controller.Chapters;
using MediaBrowser.Controller.Drawing;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Controller.Session;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Book-level operations. This file: who may see which books, and where a user is in one.
/// BookService.Details.cs: a book's card and page. BookService.Chapters.cs: its chapters. BookService.Home.cs: the home
/// rows. BookService.Progress.cs: recording progress and finishes. BookService.Playback.cs: play plans and remote
/// commands. BookService.Editing.cs: admins' edits and covers.
/// </summary>
public sealed partial class BookService
{
    private readonly BookIndex _index;
    private readonly ProgressStore _store;
    private readonly IUserDataManager _userData;
    private readonly IChapterManager _chapters;

    private readonly ISessionManager _sessions;
    private readonly ILibraryManager _library;
    private readonly IImageProcessor _images;
    private readonly IProviderManager _providers;
    private readonly Metadata.CoverDownloader _covers;
    private readonly BookOverrides _overrides;
    private readonly WatchState _watch;
    private readonly ListeningLog _listening;
    private readonly ILogger<BookService> _logger;

    public BookService(
        BookIndex index,
        ProgressStore store,
        IUserDataManager userData,
        IChapterManager chapters,
        ISessionManager sessions,
        ILibraryManager library,
        IImageProcessor images,
        IProviderManager providers,
        Metadata.CoverDownloader covers,
        BookOverrides overrides,
        WatchState watch,
        ListeningLog listening,
        ILogger<BookService> logger)
    {
        _index = index;
        _store = store;
        _userData = userData;
        _chapters = chapters;
        _sessions = sessions;
        _library = library;
        _images = images;
        _providers = providers;
        _covers = covers;
        _overrides = overrides;
        _watch = watch;
        _listening = listening;
        _logger = logger;
        _index.Rebuilt += (_, _) => ForgetGonePeople();
    }

    public BookIndex Index => _index;

    /// <summary>Gets a value indicating whether books' edits made are not all on disk (<see cref="BookOverrides.Unsaved"/>).</summary>
    public bool EditsUnsaved => _overrides.Unsaved;

    public ProgressStore Store => _store;

    /// <summary>Gets the time listened and the books finished, per user.</summary>
    public ListeningLog Listening => _listening;

    /// <summary>
    /// Whether the user may see this book (library access and parental controls). Throws
    /// <see cref="LibrariesUnreadableException"/> when Jellyfin can't say (the user's libraries, or the book's visibility):
    /// for one book that is a 503, not a 404. A list asks <see cref="CanList"/>.
    /// </summary>
    /// <param name="book">The book.</param>
    /// <param name="user">The user.</param>
    /// <param name="libraries">The user's library ids (<see cref="GetUserLibraryIds"/>), when the caller checks many books.</param>
    public bool CanAccess(Book book, User user, HashSet<Guid>? libraries = null) =>
        (libraries ?? GetUserLibraryIds(user)).Overlaps(book.LibraryIds) && IsVisible(book.Representative, user);

    /// <summary>
    /// As <see cref="CanAccess"/>, for a book of a list: a book whose visibility check fails is left out (logged at
    /// Warning), so that one item whose check always fails can't take down every list it is in.
    /// </summary>
    public bool CanList(Book book, User user, HashSet<Guid> libraries)
    {
        try
        {
            return CanAccess(book, user, libraries);
        }
        catch (LibrariesUnreadableException)
        {
            return false; // logged by IsVisible
        }
    }

    /// <summary>
    /// Ids of the libraries the user can open (same source as the user's home screen views). Throws
    /// <see cref="LibrariesUnreadableException"/> when Jellyfin can't say: an empty set would read as "none".
    /// </summary>
    public HashSet<Guid> GetUserLibraryIds(User user)
    {
        try
        {
            return _library.GetUserRootFolder().GetChildren(user, true).Select(i => i.Id).ToHashSet();
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "DogEar couldn't read which libraries {User} can open", user.Username);
            throw new LibrariesUnreadableException(LibrariesUnreadableException.Reason, ex);
        }
    }

    /// <summary>The audiobook libraries the user can open. Throws <see cref="LibrariesUnreadableException"/> when Jellyfin can't say.</summary>
    public List<(Guid Id, string Name, string[] Locations)> GetUserLibraries(User user)
    {
        var visible = GetUserLibraryIds(user);
        if (!Index.TryGetLibraries(out var libraries))
        {
            throw new LibrariesUnreadableException();
        }

        return libraries.Where(l => visible.Contains(l.Id)).ToList();
    }

    /// <summary>
    /// The user's books. Throws <see cref="LibrariesUnreadableException"/> when the user's libraries can't be read, or when
    /// no index build has worked yet and the library list can't be read; a book whose visibility check fails is left out.
    /// <paramref name="libraries"/>: the user's library ids (<see cref="GetUserLibraryIds"/>), when the caller has them already.
    /// </summary>
    public IEnumerable<Book> GetVisibleBooks(User user, Guid? libraryId = null, HashSet<Guid>? libraries = null)
    {
        libraries ??= GetUserLibraryIds(user);
        return _index.GetListedBooks(libraryId).Where(b => CanList(b, user, libraries));
    }

    /// <summary>
    /// The user's books of one series (and author, when given), in reading order. Filters by series before the
    /// per-book visibility check, which is the expensive part. <paramref name="libraries"/>: the user's library ids
    /// (<see cref="GetUserLibraryIds"/>), when the caller has them already. Fails as <see cref="GetVisibleBooks"/> does.
    /// </summary>
    public List<Book> GetSeriesBooks(User user, string series, string? author, HashSet<Guid>? libraries = null)
    {
        libraries ??= GetUserLibraryIds(user);
        var books = _index.GetListedBooks()
            .Where(b => string.Equals(b.Series, series, StringComparison.OrdinalIgnoreCase)
                        && (author is null || string.Equals(b.Author ?? string.Empty, author, StringComparison.OrdinalIgnoreCase))
                        && CanList(b, user, libraries));
        return Book.InSeriesOrder(books, b => b).ToList();
    }

    // Jellyfin's own check (library access, parental rating, tags). One that fails says nothing about the book: passed on.
    private bool IsVisible(BaseItem item, User user)
    {
        try
        {
            return item.IsVisible(user);
        }
        catch (Exception ex)
        {
            _logger.LogWarning(ex, "DogEar couldn't check whether {User} may see {Id}", user.Username, item.Id);
            throw new LibrariesUnreadableException(LibrariesUnreadableException.Reason, ex);
        }
    }

    public ResumePoint GetResume(Book book, User user) => ResumeCalculator.Calculate(FileInputs(book, user));

    /// <summary>
    /// The user's place in the book as one of its files starts. Jellyfin dates a file that isn't played "last played" as
    /// it starts (SessionManager.cs v12.4 lines 852-855), before the start's event: that date is the start's own, and the
    /// one before is lost. A played file's date may be Jellyfin's own too, as at an idle Stop with no position (lines
    /// 1193-1201). So the started file's Jellyfin date never counts (decided 21 Dec): with no record of DogEar's, its place in
    /// Jellyfin counts as heard just after the latest activity in the files before it (just after a file played with no date
    /// when there is none: ResumeCalculator.StartedWithoutDate): a book is heard in order. The book's other paths (its
    /// page, DogEar's Play, the home rows) have no started file and keep Jellyfin's date: a limit.
    /// </summary>
    public ResumePoint GetResume(Book book, User user, Guid startedId, long playedTo) =>
        ResumeCalculator.Calculate(FileInputs(book, user, (startedId, playedTo)));

    /// <summary>What is known of the user's progress in each of the book's files, in order: what ResumeCalculator works from.</summary>
    public List<FileProgressInput> FileInputs(Book book, User user, (Guid Id, long PlayedTo)? started = null) => FileInputs(book, user, started, null);

    // kept: places to count where there is none, as before a "Play from beginning".
    private List<FileProgressInput> FileInputs(Book book, User user, (Guid Id, long PlayedTo)? started, Dictionary<Guid, KeptPlace>? kept)
    {
        var inputs = new List<FileProgressInput>(book.Files.Count);
        var positions = _store.Get(user.Id, book.Files.Select(f => f.Id).ToList());
        DateTime? latest = null; // the latest activity in the files so far
        for (var i = 0; i < book.Files.Count; i++)
        {
            var f = book.Files[i];
            var before = positions[i] is null ? kept?.GetValueOrDefault(f.Id) : null;
            var tracked = positions[i] ?? before?.Place;
            // Jellyfin's copy counts only where the plugin has no record of its own (ResumeCalculator), so it isn't asked
            // for otherwise.
            var jf = tracked is null ? before?.Copy ?? _watch.Get(user, f) : default;
            if (tracked is null && f.Id == started?.Id)
            {
                // Not played and with no place worth resuming past this play's own reach (Jellyfin may keep that, with
                // MinAudiobookResume set to 0), the file isn't heard: the start alone isn't a place.
                var ownReach = started!.Value.PlayedTo; // started is set: f.Id matched it
                var heard = jf.Played || jf.PositionTicks > Math.Max(PlaybackMonitor.MinimumWorthResumingTicks, ownReach);
                jf = jf with { LastPlayedUtc = !heard ? null : latest?.AddTicks(1) ?? ResumeCalculator.StartedWithoutDate };
            }

            var input = new FileProgressInput
            {
                RuntimeTicks = f.RunTimeTicks ?? 0,
                TrackedPositionTicks = tracked?.P,
                TrackedFinished = tracked?.F ?? false,
                TrackedUpdatedUtc = tracked?.T,
                JellyfinPositionTicks = jf.PositionTicks,
                JellyfinPlayed = jf.Played,
                JellyfinLastPlayedUtc = jf.LastPlayedUtc
            };
            inputs.Add(input);
            ResumeCalculator.Effective(input, out _, out _, out var time);
            if (time is { } t && (latest is null || t > latest))
            {
                latest = t;
            }
        }

        return inputs;
    }

    /// <summary>
    /// How many times the user finished the book: as recorded, and at least once while it is finished (a book finished
    /// before the record was kept).
    /// </summary>
    public int TimesFinished(Book book, User user, ResumePoint resume) =>
        Math.Max(_listening.TimesFinished(user.Id, book.Id), resume.IsFinished ? 1 : 0);
}
