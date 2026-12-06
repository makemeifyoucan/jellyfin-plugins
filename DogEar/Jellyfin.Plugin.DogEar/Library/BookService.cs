using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Data.Enums;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.DogEar.Api;
using Jellyfin.Plugin.DogEar.Playback;
using MediaBrowser.Controller.Chapters;
using MediaBrowser.Controller.Drawing;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.Session;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Book-level operations. This file: access, progress, chapters and the home shelves.
/// BookService.Playback.cs: play plans, remote commands and watch state. BookService.Editing.cs: edits and covers.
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
    private readonly BookOverrides _overrides;
    private readonly WatchState _watch;
    private readonly ListeningLog _listening;
    private readonly ILogger<BookService> _logger;
    // No cap: a plan names every file of its book, however many, and the oldest would be dropped first, the file it
    // starts with among them. The sweep drops them 30 s on.
    private readonly Storage.ExpiringCache<(Guid User, Guid Item), bool> _intents = new(TimeSpan.FromSeconds(30), int.MaxValue);

    public BookService(
        BookIndex index,
        ProgressStore store,
        IUserDataManager userData,
        IChapterManager chapters,
        ISessionManager sessions,
        ILibraryManager library,
        IImageProcessor images,
        IProviderManager providers,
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
        _overrides = overrides;
        _watch = watch;
        _listening = listening;
        _logger = logger;
        _index.Rebuilt += (_, _) => ForgetGonePeople();
    }

    public BookIndex Index => _index;

    public ProgressStore Store => _store;

    /// <summary>Gets the time listened and the books finished, per user.</summary>
    public ListeningLog Listening => _listening;

    /// <summary>
    /// Whether the user may see this book (library access and parental controls).
    /// </summary>
    /// <param name="book">The book.</param>
    /// <param name="user">The user.</param>
    /// <param name="libraries">The user's library ids (<see cref="GetUserLibraryIds"/>), when the caller checks many books.</param>
    public bool CanAccess(Book book, User user, HashSet<Guid>? libraries = null) =>
        (libraries ?? GetUserLibraryIds(user)).Contains(book.LibraryId) && SafeIsVisible(book.Representative, user);

    /// <summary>
    /// Ids of the libraries the user can open (same source as the user's home screen views).
    /// </summary>
    public HashSet<Guid> GetUserLibraryIds(User user)
    {
        try
        {
            return _library.GetUserRootFolder().GetChildren(user, true).Select(i => i.Id).ToHashSet();
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "Could not list libraries for {User}", user.Username);
            return new HashSet<Guid>();
        }
    }

    /// <summary>The audiobook libraries the user can open.</summary>
    public List<(Guid Id, string Name, string[] Locations)> GetUserLibraries(User user)
    {
        var visible = GetUserLibraryIds(user);
        return Index.GetLibraries().Where(l => visible.Contains(l.Id)).ToList();
    }

    public IEnumerable<Book> GetVisibleBooks(User user, Guid? libraryId = null)
    {
        var visibleLibraries = GetUserLibraryIds(user);

        // Library access checked once above; per book only parental controls / tags.
        return _index.GetBooks(libraryId).Where(b => visibleLibraries.Contains(b.LibraryId) && SafeIsVisible(b.Representative, user));
    }

    /// <summary>
    /// The user's books of one series (and author, when given), in reading order. Filters by series before the
    /// per-book visibility check, which is the expensive part.
    /// </summary>
    public List<Book> GetSeriesBooks(User user, string series, string? author)
    {
        var libraries = GetUserLibraryIds(user);
        var books = _index.GetBooks()
            .Where(b => string.Equals(b.Series, series, StringComparison.OrdinalIgnoreCase)
                        && (author is null || string.Equals(b.Author ?? string.Empty, author, StringComparison.OrdinalIgnoreCase))
                        && libraries.Contains(b.LibraryId)
                        && SafeIsVisible(b.Representative, user));
        return Book.InSeriesOrder(books, b => b).ToList();
    }

    private bool SafeIsVisible(BaseItem item, User user)
    {
        try
        {
            return item.IsVisible(user);
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "Visibility check failed for {Id}", item.Id);
            return false;
        }
    }

    public ResumePoint GetResume(Book book, User user)
    {
        var inputs = new List<FileProgressInput>(book.Files.Count);
        var positions = _store.Get(user.Id, book.Files.Select(f => f.Id).ToList());
        for (var i = 0; i < book.Files.Count; i++)
        {
            var f = book.Files[i];
            var jf = _watch.Get(user, f);
            var tracked = positions[i];
            inputs.Add(new FileProgressInput
            {
                RuntimeTicks = f.RunTimeTicks ?? 0,
                TrackedPositionTicks = tracked?.P,
                TrackedFinished = tracked?.F ?? false,
                TrackedUpdatedUtc = tracked?.T,
                JellyfinPositionTicks = jf.PositionTicks,
                JellyfinPlayed = jf.Played,
                JellyfinLastPlayedUtc = jf.LastPlayedUtc
            });
        }

        return ResumeCalculator.Calculate(inputs);
    }

    public BookSummaryDto ToSummary(Book book, User? user) => ToSummary(book, user, user is null ? null : GetResume(book, user));

    /// <summary>A book's card, with progress already worked out by the caller.</summary>
    public BookSummaryDto ToSummary(Book book, User? user, ResumePoint? resume)
    {
        var dto = new BookSummaryDto
        {
            Id = book.Id,
            LibraryId = book.LibraryId,
            Title = book.Title,
            Author = book.Author,
            Series = book.Series,
            SeriesIndex = book.SeriesIndex,
            Year = book.Year,
            DurationTicks = book.DurationTicks,
            FileCount = book.Files.Count,
            DateAdded = book.DateAdded,
            Genres = GenresOf(book)
        };

        var imageItem = book.CoverItem;
        if (imageItem is not null)
        {
            dto.ImageItemId = imageItem.Id;
            try
            {
                var info = imageItem.GetImageInfo(ImageType.Primary, 0);
                dto.ImageTag = info is null ? null : _images.GetImageCacheTag(imageItem, info);
            }
            catch (Exception ex)
            {
                _logger.LogDebug(ex, "No image tag for {Id}", imageItem.Id);
            }
        }

        if (resume is not null)
        {
            dto.Progress = ToProgressDto(resume, null);
        }

        if (user is not null)
        {
            // Jellyfin's own favourite flag on the book's item, so it shows (and can be set) on Jellyfin's pages too.
            dto.IsFavorite = _watch.IsFavorite(user, book.Id);
        }

        return dto;
    }

    /// <summary>Whether the user marked the book a favourite (Jellyfin's flag on the book's item).</summary>
    public bool IsFavorite(User user, Book book) => _watch.IsFavorite(user, book.Id);

    // A book's people are rows in Jellyfin's database, one query per book, so they're kept until the item changes. A
    // lookup that failed (the database busy during a scan) isn't kept: the next request asks again.
    private readonly ConcurrentDictionary<Guid, (DateTime Saved, IReadOnlyList<PersonInfo> People)> _people = new();

    private IReadOnlyList<PersonInfo> PeopleOf(BaseItem rep)
    {
        if (_people.TryGetValue(rep.Id, out var hit) && hit.Saved == rep.DateLastSaved)
        {
            return hit.People;
        }

        if (TryPeople(rep) is not { } people)
        {
            return Array.Empty<PersonInfo>();
        }

        _people[rep.Id] = (rep.DateLastSaved, people);
        return people;
    }

    // Items that are gone (books removed, or made again under new ids by a rename or a rescan) are dropped from the
    // people cache after each index rebuild, so it doesn't grow with every id seen since the server started.
    private void ForgetGonePeople()
    {
        var live = _index.GetBooks().Select(b => b.Representative.Id).ToHashSet();
        foreach (var id in _people.Keys)
        {
            if (!live.Contains(id))
            {
                _people.TryRemove(id, out _);
            }
        }
    }

    public string[] NarratorsOf(Book book) =>
        _overrides.Get(book.Key) is { Narrators: { Length: > 0 } edited }
            ? edited
            : PeopleOf(book.Representative).Where(p => p.Type == PersonKind.Narrator).Select(p => p.Name).Distinct(StringComparer.OrdinalIgnoreCase).ToArray();

    // The person's own item (found by name, as Jellyfin's item pages do) gives the card its photo and a link to
    // Jellyfin's page for them.
    private PersonDto ToPerson(PersonInfo p)
    {
        var dto = new PersonDto { Name = p.Name, Role = p.Type.ToString() };
        try
        {
            var item = _library.GetPerson(p.Name);
            if (item is not null)
            {
                dto.Id = item.Id;
                var image = item.HasImage(ImageType.Primary, 0) ? item.GetImageInfo(ImageType.Primary, 0) : null;
                dto.ImageTag = image is null ? null : _images.GetImageCacheTag(item, image);
            }
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "No item for person {Name}", p.Name);
        }

        return dto;
    }

    private static string[] GenresOf(Book book) =>
        book.Representative.Genres?.Length > 0 ? book.Representative.Genres : book.Files[0].Genres ?? Array.Empty<string>();

    public BookDetailDto ToDetail(Book book, User user)
    {
        var rp = GetResume(book, user);
        var detail = new BookDetailDto { Book = ToSummary(book, user, rp) };
        var rep = book.Representative;

        detail.Overview = rep.Overview ?? book.Files.Select(f => f.Overview).FirstOrDefault(o => !string.IsNullOrWhiteSpace(o));
        detail.Genres = GenresOf(book);
        detail.ProviderIds = new Dictionary<string, string>(rep.ProviderIds ?? new Dictionary<string, string>(), StringComparer.OrdinalIgnoreCase);

        foreach (var p in PeopleOf(rep).Where(p => p.Type is PersonKind.Author or PersonKind.Narrator or PersonKind.Writer).Take(20))
        {
            detail.People.Add(ToPerson(p));
        }

        long offset = 0;
        for (var i = 0; i < book.Files.Count; i++)
        {
            var f = book.Files[i];
            detail.Files.Add(new FileDto { Index = i, ItemId = f.Id, Name = f.Name ?? Path.GetFileNameWithoutExtension(f.Path), RuntimeTicks = f.RunTimeTicks ?? 0, BookStartTicks = offset });
            offset += f.RunTimeTicks ?? 0;
        }

        detail.Chapters = GetChapters(book, out var embedded);
        detail.HasEmbeddedChapters = embedded;
        detail.NextBook = FindNextInSeries(book, user);

        detail.Book.Progress = ToProgressDto(rp, FindChapterIndex(detail.Chapters, rp.FileIndex, rp.PositionTicks));
        detail.Bookmarks = _store.GetBookmarks(user.Id, book.Id)
            .Select(b => new BookmarkDto
            {
                Id = b.Id,
                FileIndex = b.FileIndex,
                PositionTicks = b.PositionTicks,
                BookPositionTicks = (b.FileIndex < detail.Files.Count ? detail.Files[b.FileIndex].BookStartTicks : 0) + b.PositionTicks,
                Note = b.Note,
                CreatedUtc = b.CreatedUtc
            })
            .ToList();
        var (settings, defaultSpeed) = _store.GetSettings(user.Id, book.Id);
        var (sleepTimer, bedtimeHour) = _store.GetSleep(user.Id);
        detail.Settings = new BookSettingsDto { Speed = settings.Speed, DefaultSpeed = defaultSpeed, Boost = settings.Boost, SleepTimer = sleepTimer, BedtimeHour = bedtimeHour };
        detail.Book.TimesFinished = TimesFinished(book, user, rp);
        return detail;
    }

    /// <summary>
    /// The next book of the same series (same author) after this one that isn't finished.
    /// </summary>
    public NextBookDto? FindNextInSeries(Book book, User user)
    {
        if (string.IsNullOrWhiteSpace(book.Series))
        {
            return null;
        }

        var siblings = GetSeriesBooks(user, book.Series, book.Author ?? string.Empty);
        var at = siblings.FindIndex(b => b.Id == book.Id);
        if (at < 0)
        {
            return null;
        }

        foreach (var next in siblings.Skip(at + 1))
        {
            if (next.SeriesIndex is not null && book.SeriesIndex is not null && next.SeriesIndex == book.SeriesIndex)
            {
                continue; // another edition of the same number
            }

            if (!GetResume(next, user).IsFinished)
            {
                return new NextBookDto { Id = next.Id, Title = next.Title, SeriesIndex = next.SeriesIndex };
            }
        }

        return null;
    }

    // Chapters cost a database query per file, and a book's chapters are needed several times per play (detail,
    // play plan, credits). Kept per Book object: an index rebuild (any change in the library) makes new Book
    // objects, so stale entries simply stop being found. The credits pattern and a ten-minute limit also count.
    private static readonly TimeSpan ChapterCacheLifetime = TimeSpan.FromMinutes(10);
    private static int _chapterVersion;
    private readonly ConditionalWeakTable<Book, ChapterCacheEntry> _chapterCache = new();

    /// <summary>Call after writing chapters to Jellyfin (that doesn't count as a library change).</summary>
    public static void ChaptersChanged() => Interlocked.Increment(ref _chapterVersion);

    /// <summary>
    /// Embedded chapter markers where present (m4b/m4a/mp3 CHAP), otherwise one chapter per file. The list is shared:
    /// don't change it.
    /// </summary>
    public List<ChapterDto> GetChapters(Book book, out bool embedded)
    {
        var pattern = Plugin.Config.CreditsPattern ?? string.Empty;
        var version = Volatile.Read(ref _chapterVersion);
        if (_chapterCache.TryGetValue(book, out var hit) && hit.Pattern == pattern && hit.Version == version && DateTime.UtcNow - hit.Built < ChapterCacheLifetime)
        {
            embedded = hit.Embedded;
            return hit.Chapters;
        }

        var list = BuildChapters(book, out embedded);
        _chapterCache.AddOrUpdate(book, new ChapterCacheEntry(pattern, version, DateTime.UtcNow, list, embedded));
        return list;
    }

    private sealed record ChapterCacheEntry(string Pattern, int Version, DateTime Built, List<ChapterDto> Chapters, bool Embedded);

    private List<ChapterDto> BuildChapters(Book book, out bool embedded)
    {
        embedded = false;
        var list = new List<ChapterDto>();
        long bookOffset = 0;
        var fileNames = book.Files.Select(f => f.Name ?? string.Empty).ToList();
        var namesAreUseless = fileNames.Distinct(StringComparer.OrdinalIgnoreCase).Count() < fileNames.Count
            || fileNames.All(n => string.Equals(n, book.Title, StringComparison.OrdinalIgnoreCase));
        var edits = _overrides.Get(book.Key)?.ChaptersFor(book); // an admin's edit wins

        for (var fi = 0; fi < book.Files.Count; fi++)
        {
            var file = book.Files[fi];
            var runtime = file.RunTimeTicks ?? 0;
            IReadOnlyList<ChapterInfo> markers = Array.Empty<ChapterInfo>();
            IReadOnlyList<ChapterMark>? marks = null;
            var edited = edits?.Marks?.TryGetValue(fi, out marks) == true;
            if (edited)
            {
                markers = marks!.Select(m => m.ToInfo()).ToList();
            }
            else
            {
                try
                {
                    markers = _chapters.GetChapters(file.Id);
                }
                catch (Exception ex)
                {
                    _logger.LogDebug(ex, "No chapters for {Id}", file.Id);
                }
            }

            var ordered = markers.Where(c => c.StartPositionTicks >= 0 && (runtime <= 0 || c.StartPositionTicks < runtime))
                .OrderBy(c => c.StartPositionTicks)
                .ToList();

            if (ordered.Count > 1 || (edited && ordered.Count == 1))
            {
                embedded = true;
                for (var ci = 0; ci < ordered.Count; ci++)
                {
                    var start = ci == 0 ? 0 : ordered[ci].StartPositionTicks;
                    var end = ci + 1 < ordered.Count ? ordered[ci + 1].StartPositionTicks : runtime;
                    list.Add(new ChapterDto
                    {
                        Index = list.Count,
                        Title = string.IsNullOrWhiteSpace(ordered[ci].Name) ? "Chapter " + (list.Count + 1).ToString(CultureInfo.InvariantCulture) : ordered[ci].Name!,
                        FileIndex = fi,
                        ItemId = file.Id,
                        StartTicks = start,
                        BookStartTicks = bookOffset + start,
                        DurationTicks = Math.Max(0, end - start)
                    });
                }
            }
            else
            {
                string title;
                string? named = null;
                if (edits?.Titles?.TryGetValue(fi, out named) == true)
                {
                    title = named!;
                }
                else if (book.Files.Count == 1)
                {
                    title = book.Title;
                }
                else if (namesAreUseless)
                {
                    var fileTitle = Path.GetFileNameWithoutExtension(file.Path);
                    title = string.IsNullOrWhiteSpace(fileTitle) ? "Part " + (fi + 1).ToString(CultureInfo.InvariantCulture) : fileTitle;
                }
                else
                {
                    title = file.Name!;
                }

                list.Add(new ChapterDto
                {
                    Index = list.Count,
                    Title = title,
                    FileIndex = fi,
                    ItemId = file.Id,
                    StartTicks = 0,
                    BookStartTicks = bookOffset,
                    DurationTicks = runtime
                });
            }

            bookOffset += runtime;
        }

        Credits.Mark(list);
        return list;
    }

    public static int? FindChapterIndex(IReadOnlyList<ChapterDto> chapters, int fileIndex, long positionTicks)
    {
        int? found = null;
        foreach (var c in chapters)
        {
            if (c.FileIndex == fileIndex && c.StartTicks <= positionTicks)
            {
                found = c.Index;
            }
            else if (c.FileIndex > fileIndex)
            {
                break;
            }
        }

        return found;
    }

    // ------------------------------------------------------------------ shelves

    /// <summary>
    /// How many times the user finished the book: as recorded, and at least once while it is finished (a book finished
    /// before the record was kept).
    /// </summary>
    public int TimesFinished(Book book, User user, ResumePoint resume) =>
        Math.Max(_listening.TimesFinished(user.Id, book.Id), resume.IsFinished ? 1 : 0);

    /// <summary>
    /// Records where the user is in one file of a book (playback, a stop, the queue moving on): a new listen of a finished
    /// book when the file wasn't in progress (see <see cref="ListeningAgain"/>), and the book's finish when this file
    /// turning finished finishes the book.
    /// </summary>
    public void SetFileProgress(Book? book, User user, Guid fileId, long ticks, bool finished)
    {
        var key = book is not null ? book.KeyAt(book.IndexOf(fileId)) : _index.KeyOf(fileId);
        var prior = _store.Get(user.Id, fileId);
        if (!finished && prior is not { F: false })
        {
            ListeningAgain(book ?? _index.FindByAnyId(fileId), user, fileId);
        }

        var turnsFinished = finished && book is not null && prior is not { F: true };
        var wasFinished = turnsFinished && GetResume(book!, user).IsFinished;
        _store.Set(user.Id, fileId, ticks, finished, key);
        if (turnsFinished)
        {
            NoteFinished(book!, user, wasFinished);
        }
    }

    /// <summary>
    /// Records a finish when the book is finished now and wasn't before the change the caller just made (playback reaching
    /// the end, Mark played, "listened up to here" on the last chapter). A book finished before counts again only once at
    /// least half of it was heard since (at any speed): replaying its end, or Mark unplayed and played, isn't another
    /// listen. <paramref name="byHand"/>: marked rather than played, so Mark unplayed soon after takes it back.
    /// </summary>
    private void NoteFinished(Book book, User user, bool wasFinished, bool byHand = false)
    {
        if (wasFinished || !GetResume(book, user).IsFinished)
        {
            return;
        }

        if (_listening.TimesFinished(user.Id, book.Id) > 0
            && _listening.ListenedSinceFinished(user.Id, book.Id) * TimeSpan.TicksPerSecond < book.DurationTicks / 2)
        {
            return;
        }

        _listening.Finish(user.Id, book.Id, DateTime.UtcNow, book.KeyAt(0), undoable: byHand);
    }

    /// <summary>
    /// The home shelves in one pass over the user's books.
    /// Continue Listening: books in progress, plus the next unstarted book of any series the user is part-way
    /// through (only when nothing in that series is in progress, so there is never a second card for one series).
    /// Recently Added: newest books the user has never started. Listen again (when asked for): finished books, the most
    /// recently finished first.
    /// </summary>
    public HomeDto GetHome(User user, int limit, bool includeNextInSeries, bool includeListenAgain = false) =>
        GetHome(user, BooksWithProgress(user), limit, new HomeRows(true, includeNextInSeries, true, includeListenAgain));

    /// <summary>The user's books, each with its progress: what the home rows choose from.</summary>
    public List<(Book Book, ResumePoint Resume)> BooksWithProgress(User user) =>
        GetVisibleBooks(user).Select(b => (b, GetResume(b, user))).ToList();

    /// <summary>The home rows asked for, from the user's books and their progress (<see cref="BooksWithProgress"/>).</summary>
    public HomeDto GetHome(User user, IReadOnlyList<(Book Book, ResumePoint Resume)> all, int limit, HomeRows rows)
    {
        // Progress is needed for every book to choose; the full card (cover tag etc.) only for the ones shown.
        var home = new HomeDto();
        if (rows.RecentlyAdded)
        {
            home.RecentlyAdded = all.Where(x => !x.Resume.IsStarted)
                .OrderByDescending(x => x.Book.DateAdded)
                .Take(limit)
                .Select(x => ToSummary(x.Book, user, x.Resume))
                .ToList();
        }

        if (rows.ListenAgain)
        {
            home.ListenAgain = all.Where(x => x.Resume.IsFinished)
                .OrderByDescending(x => x.Resume.LastActivityUtc ?? DateTime.MinValue)
                .Take(limit)
                .Select(x => ToSummary(x.Book, user, x.Resume))
                .ToList();
        }

        if (!rows.ContinueListening)
        {
            return home;
        }

        var shelf = new List<(Book Book, ResumePoint Resume, DateTime Activity, bool Next)>();

        foreach (var x in all)
        {
            if (x.Resume.IsInProgress)
            {
                shelf.Add((x.Book, x.Resume, x.Resume.LastActivityUtc ?? DateTime.MinValue, false));
            }
        }

        if (rows.NextInSeries)
        {
            foreach (var g in all.Where(x => !string.IsNullOrWhiteSpace(x.Book.Series))
                         .GroupBy(x => (x.Book.Series!.ToUpperInvariant(), (x.Book.Author ?? string.Empty).ToUpperInvariant())))
            {
                var ordered = Book.InSeriesOrder(g, x => x.Book).ToList();
                if (ordered.Any(x => x.Resume.IsInProgress) || !ordered.Any(x => x.Resume.IsFinished))
                {
                    continue; // already on the shelf via its in-progress book, or the series hasn't been started
                }

                var lastFinished = ordered.FindLastIndex(x => x.Resume.IsFinished);
                var next = ordered.Skip(lastFinished + 1).FirstOrDefault(x => !x.Resume.IsStarted);
                if (next.Book is null)
                {
                    continue;
                }

                var activity = ordered.Max(x => x.Resume.LastActivityUtc) ?? DateTime.MinValue;
                shelf.Add((next.Book, next.Resume, activity, true));
            }
        }

        home.ContinueListening = shelf.OrderByDescending(x => x.Activity).Take(limit).Select(x =>
        {
            var s = ToSummary(x.Book, user, x.Resume);
            s.NextInSeries = x.Next;
            return s;
        }).ToList();
        return home;
    }

    /// <summary>
    /// Jellyfin's user data for a file, read from the library's live item so a save doesn't overwrite newer fields
    /// (favourite, rating) with the copy the index took when it was built.
    /// </summary>
    private UserItemData? LiveUserData(User user, BaseItem file, out BaseItem live)
    {
        live = _library.GetItemById(file.Id) ?? file;
        return _userData.GetUserData(user, live);
    }

    private static ProgressDto ToProgressDto(ResumePoint rp, int? chapterIndex) => new()
    {
        FileIndex = rp.FileIndex,
        PositionTicks = rp.PositionTicks,
        BookPositionTicks = rp.BookPositionTicks,
        Percent = Math.Round(rp.Percent, 2),
        IsStarted = rp.IsStarted,
        IsFinished = rp.IsFinished,
        LastActivityUtc = rp.LastActivityUtc,
        ChapterIndex = chapterIndex
    };
}

/// <summary>Which home rows to build: Continue Listening (with the next book of series part-way through), Recently Added, Listen Again.</summary>
public readonly record struct HomeRows(bool ContinueListening, bool NextInSeries, bool RecentlyAdded, bool ListenAgain);
