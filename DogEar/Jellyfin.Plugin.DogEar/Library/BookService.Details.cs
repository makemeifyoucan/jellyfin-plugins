using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using Jellyfin.Data.Enums;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.DogEar.Api;
using Jellyfin.Plugin.DogEar.Playback;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// What clients are shown of a book: its card and its page, its people and genres, and the next book of its series.
/// </summary>
public sealed partial class BookService
{
    // A book's people are rows in Jellyfin's database, one query per book, so they're kept until the item changes. A
    // lookup that failed (the database busy during a scan) isn't kept: the next request asks again.
    private readonly ConcurrentDictionary<Guid, (DateTime Saved, IReadOnlyList<PersonInfo> People)> _people = new();

    /// <summary>The library a book is shown under: the first of those it is in that is among the user's (<see cref="GetUserLibraryIds"/>).</summary>
    public static Guid LibraryFor(Book book, HashSet<Guid> libraries) => book.LibraryIds.FirstOrDefault(libraries.Contains, book.LibraryIds[0]);

    /// <summary>A book's card. <paramref name="libraries"/>: the user's library ids (<see cref="GetUserLibraryIds"/>).</summary>
    public BookSummaryDto ToSummary(Book book, User user, HashSet<Guid> libraries) => ToSummary(book, user, GetResume(book, user), libraries);

    /// <summary>A book's card, with progress already worked out by the caller.</summary>
    public BookSummaryDto ToSummary(Book book, User user, ResumePoint resume, HashSet<Guid> libraries)
    {
        var dto = new BookSummaryDto
        {
            Id = book.Id,
            LibraryId = LibraryFor(book, libraries),
            Title = book.Title,
            Author = book.Author,
            Series = book.Series,
            SeriesIndex = book.SeriesIndex,
            Year = book.Year,
            DurationTicks = book.DurationTicks,
            FileCount = book.Files.Count,
            DateAdded = book.DateAdded,
            Genres = GenresOf(book),
            Progress = ToProgressDto(resume, null),

            // Jellyfin's own favourite flag on the book's item, so it shows (and can be set) on Jellyfin's pages too.
            IsFavorite = IsFavorite(user, book)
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

        return dto;
    }

    /// <summary>Whether the user marked the book a favourite (Jellyfin's flag on the book's item).</summary>
    public bool IsFavorite(User user, Book book) => IsFavorite(user, book.Id);

    /// <summary>Whether the user marked the book of this id a favourite: also one that has left the library since their favourites were read.</summary>
    public bool IsFavorite(User user, Guid bookId) => _watch.IsFavorite(user, bookId);

    /// <summary>
    /// <see cref="IsFavorite(User, Book)"/> for a convert's record, asked of Jellyfin too: DogEar learns only at the next
    /// change in the library of the data Jellyfin gives back to an item that returned (<see cref="ReadFavorites"/>). A
    /// folder's no doesn't count, as Jellyfin answers a blank for one once a file in it changed (LibraryManager.cs v12.4
    /// line 2729 drops the folder's user data). For an item gone from the library DogEar's word stands alone, so a
    /// favourite only Jellyfin has is missed then: the index's old copy can't tell it from one taken off since.
    /// <paramref name="indexOnly"/> as in <see cref="PlayedMarks"/>.
    /// </summary>
    public bool IsFavoriteToRecord(User user, Book book, ref bool indexOnly)
    {
        var jellyfins = TryLiveUserData(user, book, book.Representative, ref indexOnly)?.IsFavorite;
        return jellyfins == true || ((jellyfins is null || book.Representative is Folder) && IsFavorite(user, book));
    }

    /// <inheritdoc cref="WatchState.FavoriteSaved"/>
    public event Action<Guid, Guid, bool>? FavoriteSaved
    {
        add => _watch.FavoriteSaved += value;
        remove => _watch.FavoriteSaved -= value;
    }

    /// <inheritdoc cref="WatchState.ReadFavorites"/>
    public void ReadFavorites(User user) => _watch.ReadFavorites(user);

    /// <summary>
    /// A book's page. <paramref name="libraries"/>: the user's library ids (<see cref="GetUserLibraryIds"/>), when the
    /// caller has them already.
    /// </summary>
    public BookDetailDto ToDetail(Book book, User user, HashSet<Guid>? libraries = null)
    {
        libraries ??= GetUserLibraryIds(user);
        var rp = GetResume(book, user);
        var detail = new BookDetailDto { Book = ToSummary(book, user, rp, libraries) };
        var rep = book.Representative;

        detail.Overview = Metadata.TextMatch.PlainText(OverviewOf(book));
        detail.Genres = detail.Book.Genres;
        detail.ProviderIds = new Dictionary<string, string>(rep.ProviderIds ?? new Dictionary<string, string>(), StringComparer.OrdinalIgnoreCase);

        var owed = rep.SupportsPeople ? _overrides.ItemEdit(book.Key).Owed : null; // the item's narrators aren't these yet
        IEnumerable<PersonDto> Named(IEnumerable<string> names, PersonKind kind) => names.Take(20).Select(n => ToPerson(new PersonInfo { Name = n, Type = kind }));
        detail.People.AddRange(owed?.Authors is { } authors
            ? Named(authors, PersonKind.Author)
            : PeopleOf(rep).Where(p => p.Type is PersonKind.Author or PersonKind.Writer || (p.Type is PersonKind.Narrator && owed is null)).Take(20).Select(ToPerson));
        if (owed is not null || !rep.SupportsPeople)
        {
            // Those owed, none when an edit emptied them. Or a book of several files: Jellyfin keeps none for its folder.
            detail.People.AddRange(Named(NarratorsOf(book), PersonKind.Narrator));
        }

        long offset = 0;
        for (var i = 0; i < book.Files.Count; i++)
        {
            var f = book.Files[i];
            detail.Files.Add(new FileDto { Index = i, ItemId = f.Id, Name = f.Name ?? Path.GetFileNameWithoutExtension(f.Path), RuntimeTicks = f.RunTimeTicks ?? 0, BookStartTicks = offset });
            offset += f.RunTimeTicks ?? 0;
        }

        detail.Chapters = GetChapters(book, out var embedded, out var unread);
        detail.HasEmbeddedChapters = embedded;
        detail.ChaptersUnread = unread;
        detail.NextBook = FindNextInSeries(book, user, libraries);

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
    /// The next book of the same series (same author) after this one that isn't finished. <paramref name="libraries"/>:
    /// the user's library ids (<see cref="GetUserLibraryIds"/>), when the caller has them already.
    /// </summary>
    public NextBookDto? FindNextInSeries(Book book, User user, HashSet<Guid>? libraries = null)
    {
        if (string.IsNullOrWhiteSpace(book.Series))
        {
            return null;
        }

        var siblings = GetSeriesBooks(user, book.Series, book.Author ?? string.Empty, libraries);
        var at = siblings.FindIndex(b => b.Id == book.Id);
        return at >= 0 && Book.NextInSeries(siblings, at, b => b, b => GetResume(b, user).IsFinished) is { } next
            ? new NextBookDto { Id = next.Id, Title = next.Title, SeriesIndex = next.SeriesIndex }
            : null;
    }

    /// <summary>The book's narrators, for its page and the list; none when Jellyfin couldn't be asked.</summary>
    public string[] NarratorsOf(Book book) => TryNarrators(book, ReadPeople) ?? Array.Empty<string>();

    /// <summary>
    /// The book's narrators as Jellyfin has them now, or what it throws when it can't be asked: for what keeps them. Not
    /// from the cache: Jellyfin saves a file's people after the file (MetadataService.cs v12.4 lines 314 and 324), so a page
    /// opened in between keeps the ones before. <paramref name="files"/> as in <see cref="OverviewOf"/>.
    /// </summary>
    public string[] ReadNarrators(Book book, IReadOnlyList<BaseItem>? files = null) => Narrators(book, files ?? book.Files, _library.GetPeople);

    // Null when Jellyfin couldn't be asked.
    private string[]? TryNarrators(Book book, Func<BaseItem, IReadOnlyList<PersonInfo>> peopleOf)
    {
        try
        {
            return Narrators(book, book.Files, peopleOf);
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "No narrators for {Id}", book.Id);
            return null;
        }
    }

    // The edit's, else the item's. Jellyfin keeps no people for a folder (BaseItem.cs v12.4 line 814, LibraryManager.cs line
    // 3738): a book of several files has the ones NarratorsUnder finds.
    private string[] Narrators(Book book, IReadOnlyList<BaseItem> files, Func<BaseItem, IReadOnlyList<PersonInfo>> peopleOf)
    {
        var rep = book.Representative;
        var edit = _overrides.ItemEdit(book.Key);
        if (rep.SupportsPeople && edit.Owed is { } owed)
        {
            return owed.Narrators; // not on the item yet
        }

        if (edit.Narrators is { Length: > 0 } edited)
        {
            return edited;
        }

        if (rep.SupportsPeople)
        {
            return NarratorsIn(peopleOf(rep));
        }

        return edit.NarratorsEmptied ? Array.Empty<string>()
            : NarratorsUnder(edit.OwedMatch, MatchOf(rep), Metadata.BookMetadataService.NarratorsOn(rep), MatchOf(files[0]), () => NarratorsIn(peopleOf(files[0])));
    }

    /// <summary>
    /// The narrators a book of several files has under its edit: its match's (<see cref="Metadata.ProviderKeys.Narrators"/>),
    /// else its first file's, which are its tags' and those of the match the file got by itself. Not a file's with another
    /// match than the book's: Identify changes the folder's alone, and which of them are its tags' can't be told then.
    /// </summary>
    /// <param name="pick">The picked match still owed to the item, which counts over the item's; null when none is.</param>
    /// <param name="match">The id of the item's match.</param>
    /// <param name="matched">The narrators the item's match names.</param>
    /// <param name="fileMatch">The id of the first file's match.</param>
    /// <param name="ofFile">The first file's narrators, asked for only when they count.</param>
    public static string[] NarratorsUnder(PickedMatch? pick, string? match, string[] matched, string? fileMatch, Func<string[]> ofFile)
    {
        var books = pick?.MatchId ?? match;
        return pick is { Narrators.Length: > 0 } ? pick.Narrators
            : matched.Length > 0 && SameMatch(books, match) ? matched // the picked match's too, when they were found later
            : string.IsNullOrEmpty(fileMatch) || string.IsNullOrEmpty(books) || SameMatch(books, fileMatch) ? ofFile()
            : Array.Empty<string>();
    }

    /// <summary>
    /// The first file's match and narrators, for a change of the book's files to keep (<see cref="NarratorsUnder"/>). None of
    /// a book of one file whose item has its record's, which goes on the new file by itself. Throws when Jellyfin can't be asked.
    /// </summary>
    public (string? Match, string[] Narrators) FirstFileNarrators(Book book)
    {
        var edit = _overrides.ItemEdit(book.Key);
        return book.Representative.SupportsPeople && (edit.Owed is not null || edit.Narrators is { Length: > 0 }) ? (null, Array.Empty<string>())
            : (MatchOf(book.Files[0]), NarratorsIn(_library.GetPeople(book.Files[0])));
    }

    private static bool SameMatch(string? a, string? b) => string.Equals(a, b, StringComparison.OrdinalIgnoreCase);

    private static string? MatchOf(BaseItem item) => item.GetProviderId(Metadata.ProviderKeys.Match);

    private static string[] NarratorsIn(IReadOnlyList<PersonInfo> people) =>
        people.Where(p => p.Type == PersonKind.Narrator).Select(p => p.Name).Distinct(StringComparer.OrdinalIgnoreCase).ToArray();

    private IReadOnlyList<PersonInfo> PeopleOf(BaseItem item)
    {
        try
        {
            return ReadPeople(item);
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "No people for {Id}", item.Id);
            return Array.Empty<PersonInfo>();
        }
    }

    private IReadOnlyList<PersonInfo> ReadPeople(BaseItem item)
    {
        if (_people.TryGetValue(item.Id, out var hit) && hit.Saved == item.DateLastSaved)
        {
            return hit.People;
        }

        var people = _library.GetPeople(item);
        _people[item.Id] = (item.DateLastSaved, people);
        return people;
    }

    // Items that are gone (books removed, or made again under new ids by a rename or a rescan) are dropped from the
    // people cache after each index rebuild, so it doesn't grow with every id seen since the server started.
    private void ForgetGonePeople()
    {
        var live = _index.GetBooks().Select(b => (b.Representative.SupportsPeople ? b.Representative : b.Files[0]).Id).ToHashSet();
        foreach (var id in _people.Keys)
        {
            if (!live.Contains(id))
            {
                _people.TryRemove(id, out _);
            }
        }
    }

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

    // A book's description and genres: its own item's, else its files'. A book of several files is a folder to Jellyfin,
    // which reads a description from an audiobook file's tags and the genres from any audio file's
    // (MediaBrowser.Providers/MediaInfo/AudioFileProber.cs v12.4 lines 412 and 430), and nothing for the folder. Not
    // the files' once an edit has emptied them (BookOverride.OverviewEmptied): they would come back.
    // A match or an edit still owed to the item (BookOverrides.ItemEdit) is shown as the item will have it: the item has none
    // of it, and the dialog, which reads these, would save that over it.
    // files: the ones that can stand in for the item, all the book's when not given.
    public string? OverviewOf(Book book, IReadOnlyList<BaseItem>? files = null)
    {
        var edit = _overrides.ItemEdit(book.Key);
        return (edit.Owed is { } owed ? owed.Overview : book.Representative.Overview) ?? (edit.OverviewEmptied ? null : FilesOverview(book, files ?? book.Files));
    }

    public string[] GenresOf(Book book, IReadOnlyList<BaseItem>? files = null)
    {
        var edit = _overrides.ItemEdit(book.Key);
        var own = edit.Owed is { } owed ? owed.Genres : book.Representative.Genres;
        return own is { Length: > 0 } ? own : edit.GenresEmptied ? Array.Empty<string>() : FilesGenres(book, files ?? book.Files);
    }

    /// <summary>
    /// The description and genres of the book's own item (<paramref name="item"/>, as it is now), for a change of the book's
    /// files to keep (<see cref="DetailsUnder"/>). None while its record's are owed to it: it has another match's then, or an
    /// older copy's.
    /// </summary>
    public (string? Overview, string[] Genres) OwnDetails(Book book, BaseItem item) =>
        _overrides.ItemEdit(book.Key).Owed is null ? (item.Overview, item.Genres ?? Array.Empty<string>()) : (null, Array.Empty<string>());

    /// <summary>The description and genres the book's files give it where its own item has none, for the same.</summary>
    public static (string? Overview, string[] Genres) FilesDetails(Book book) => (FilesOverview(book, book.Files), FilesGenres(book, book.Files));

    /// <summary>
    /// The description and genres a book has where its record names none (<see cref="OverviewOf"/>): its own item's, else its
    /// files'. Not the item's from before the match was picked, which that pick took off it.
    /// </summary>
    /// <param name="pick">The picked match, or null.</param>
    /// <param name="match">The id of the item's match as <paramref name="own"/> was read.</param>
    /// <param name="own">The item's (<see cref="OwnDetails"/>).</param>
    /// <param name="files">The files' (<see cref="FilesDetails"/>).</param>
    public static (string? Overview, string[] Genres) DetailsUnder(PickedMatch? pick, string? match, (string? Overview, string[] Genres) own, (string? Overview, string[] Genres) files) =>
        pick is not null && !SameMatch(pick.MatchId, match) ? files : (own.Overview ?? files.Overview, own.Genres.Length > 0 ? own.Genres : files.Genres);

    // What the files give a book whose own item isn't one of them: none for a book that is its one file, whose item has
    // them itself.
    private static string? FilesOverview(Book book, IReadOnlyList<BaseItem> files) =>
        ItemIsAFile(book) ? null : files.Select(f => f.Overview).FirstOrDefault(o => !string.IsNullOrWhiteSpace(o));

    private static string[] FilesGenres(Book book, IReadOnlyList<BaseItem> files) =>
        ItemIsAFile(book) ? Array.Empty<string>() : files[0].Genres ?? Array.Empty<string>();

    private static bool ItemIsAFile(Book book) => book.Representative is not Folder;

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
