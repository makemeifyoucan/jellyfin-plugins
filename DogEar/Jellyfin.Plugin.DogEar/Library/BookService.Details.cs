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

    /// <summary>
    /// The library a book is shown under: the first of those it is in that the user can open. <paramref name="libraries"/>:
    /// the user's library ids (<see cref="GetUserLibraryIds"/>), when the caller has them already.
    /// </summary>
    public Guid LibraryFor(Book book, User? user, HashSet<Guid>? libraries = null) =>
        book.LibraryIds.Count == 1 || user is null ? book.LibraryId : book.LibraryIds.FirstOrDefault((libraries ?? GetUserLibraryIds(user)).Contains, book.LibraryId);

    /// <summary>A book's card. <paramref name="libraries"/>: as for <see cref="LibraryFor"/>.</summary>
    public BookSummaryDto ToSummary(Book book, User? user, HashSet<Guid>? libraries = null) => ToSummary(book, user, user is null ? null : GetResume(book, user), libraries);

    /// <summary>A book's card, with progress already worked out by the caller. <paramref name="libraries"/>: as for <see cref="LibraryFor"/>.</summary>
    public BookSummaryDto ToSummary(Book book, User? user, ResumePoint? resume, HashSet<Guid>? libraries = null)
    {
        var dto = new BookSummaryDto
        {
            Id = book.Id,
            LibraryId = LibraryFor(book, user, libraries),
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
            dto.IsFavorite = IsFavorite(user, book);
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
        var rp = GetResume(book, user);
        var detail = new BookDetailDto { Book = ToSummary(book, user, rp, libraries) };
        var rep = book.Representative;

        detail.Overview = OverviewOf(book);
        detail.Genres = detail.Book.Genres;
        detail.ProviderIds = new Dictionary<string, string>(rep.ProviderIds ?? new Dictionary<string, string>(), StringComparer.OrdinalIgnoreCase);

        var owed = _overrides.ItemEdit(book.Key).Owed; // the item's narrators aren't the edit's yet
        foreach (var p in PeopleOf(rep).Where(p => p.Type is PersonKind.Author or PersonKind.Writer || (p.Type is PersonKind.Narrator && !owed)).Take(20))
        {
            detail.People.Add(ToPerson(p));
        }

        if (owed || !rep.SupportsPeople)
        {
            // The edit's, none when it emptied them. Or a book of several files: Jellyfin keeps no people for its
            // folder, so only an edit's narrators are known.
            detail.People.AddRange((owed ? _overrides.GetNarrators(book.Key) ?? Array.Empty<string>() : NarratorsOf(book)).Take(20).Select(n => ToPerson(new PersonInfo { Name = n, Type = PersonKind.Narrator })));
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

    public string[] NarratorsOf(Book book) =>
        _overrides.GetNarrators(book.Key) is { Length: > 0 } edited
            ? edited
            : PeopleOf(book.Representative).Where(p => p.Type == PersonKind.Narrator).Select(p => p.Name).Distinct(StringComparer.OrdinalIgnoreCase).ToArray();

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

    // The item's people, or null when Jellyfin couldn't be asked.
    private IReadOnlyList<PersonInfo>? TryPeople(BaseItem item)
    {
        try
        {
            return _library.GetPeople(item);
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "No people for {Id}", item.Id);
            return null;
        }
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
    // An edit still owed to the item (BookOverrides.ItemEdit) is shown as the item will have it: the item has none of it, and
    // the dialog, which reads these, would save that over the edit.
    // files: the ones that can stand in for the item, all the book's when not given.
    public string? OverviewOf(Book book, IReadOnlyList<BaseItem>? files = null)
    {
        var edit = _overrides.ItemEdit(book.Key);
        return (edit.Owed ? edit.Overview : book.Representative.Overview) ?? (edit.OverviewEmptied ? null : FilesOverview(book, files ?? book.Files));
    }

    public string[] GenresOf(Book book, IReadOnlyList<BaseItem>? files = null)
    {
        var edit = _overrides.ItemEdit(book.Key);
        var own = edit.Owed ? edit.Genres : book.Representative.Genres;
        return own is { Length: > 0 } ? own : edit.GenresEmptied ? Array.Empty<string>() : FilesGenres(book, files ?? book.Files);
    }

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
