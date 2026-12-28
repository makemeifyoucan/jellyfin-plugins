using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using Jellyfin.Plugin.DogEar.Library;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging;
using Book = Jellyfin.Plugin.DogEar.Library.Book;

namespace Jellyfin.Plugin.DogEar.Api;

/// <summary>
/// Browsing books and keeping your place in them: the lists and pages, the home rows, what a Jellyfin item is in
/// audiobook terms, progress and bookmarks.
/// </summary>
public sealed class BooksController : DogEarControllerBase
{
    // Browsers play from about 0.25x to 4x (Chrome's limits are wider, Firefox's similar); the player offers 0.75x to 3x.
    private const double MinSpeed = 0.25;
    private const double MaxSpeed = 4;

    private readonly ILibraryManager _library;
    private readonly IDisplayPreferencesManager _displayPreferences;
    private readonly Metadata.NewInSeries _newInSeries;
    private readonly ILogger<BooksController> _logger;

    public BooksController(BookService books, IUserManager users, ILibraryManager library, IDisplayPreferencesManager displayPreferences, Metadata.NewInSeries newInSeries, ILogger<BooksController> logger)
        : base(books, users)
    {
        _library = library;
        _displayPreferences = displayPreferences;
        _newInSeries = newInSeries;
        _logger = logger;
    }

    /// <summary>Lists books, optionally filtered.</summary>
    [HttpGet("Books")]
    public ActionResult<IEnumerable<BookSummaryDto>> GetBooks(
        [FromQuery] Guid? libraryId,
        [FromQuery] string? author,
        [FromQuery] string? series,
        [FromQuery] string? search,
        [FromQuery] string? filter,
        [FromQuery] bool people = false) => Listed(() => ListBooks(libraryId, author, series, search, filter, people));

    private ActionResult<IEnumerable<BookSummaryDto>> ListBooks(Guid? libraryId, string? author, string? series, string? search, string? filter, bool people)
    {
        var user = CurrentUser();
        if (user is null)
        {
            return Unauthorized();
        }

        // A series view asks for one series: filter by it before the per-book visibility check.
        var libraries = Books.GetUserLibraryIds(user);
        if (libraryId is { } asked)
        {
            if (!libraries.Contains(asked))
            {
                return Ok(Array.Empty<BookSummaryDto>()); // a book in it can be in one of theirs too
            }

            libraries = [asked];
        }

        IEnumerable<Book> books = string.IsNullOrWhiteSpace(series)
            ? Books.GetVisibleBooks(user, libraryId, libraries)
            : Books.GetSeriesBooks(user, series, string.IsNullOrWhiteSpace(author) ? null : author, libraries);
        if (!string.IsNullOrWhiteSpace(author) && string.IsNullOrWhiteSpace(series))
        {
            books = books.Where(b => string.Equals(b.Author, author, StringComparison.OrdinalIgnoreCase));
        }

        if (!string.IsNullOrWhiteSpace(search))
        {
            var s = search.Trim();
            books = books.Where(b => Contains(b.Title, s) || Contains(b.Author, s) || Contains(b.Series, s));
        }

        // Progress decides the filter; the card (cover tag, genres, narrators) is only built for books that pass.
        Func<Playback.ResumePoint, bool> keep = filter?.ToLowerInvariant() switch
        {
            "unplayed" => r => !r.IsStarted,
            "inprogress" => r => r.IsInProgress,
            "finished" => r => r.IsFinished,
            _ => _ => true
        };

        // Favourites (the Favorites tab's row) are a set lookup per book, checked before anything else.
        var favoritesOnly = string.Equals(filter, "favorites", StringComparison.OrdinalIgnoreCase);
        var list = new List<BookSummaryDto>();
        foreach (var b in books)
        {
            if (favoritesOnly && !Books.IsFavorite(user, b))
            {
                continue;
            }

            var resume = Books.GetResume(b, user);
            if (!keep(resume))
            {
                continue;
            }

            var dto = Books.ToSummary(b, user, resume, libraries);
            if (people)
            {
                dto.Narrators = Books.NarratorsOf(b);
            }

            list.Add(dto);
        }

        return Ok(list);
    }

    /// <summary>Full detail for one book: files, chapters, bookmarks, progress.</summary>
    [HttpGet("Books/{id}")]
    public ActionResult<BookDetailDto> GetBook([FromRoute] Guid id)
    {
        return TryResolve(id, out var user, out var book, out var error, out var libraries) ? Ok(Books.ToDetail(book, user, libraries)) : error;
    }

    /// <summary>Maps any item id (chapter file, book folder, disc folder) to its book id. 404 when it isn't part of an audiobook.</summary>
    [HttpGet("Resolve/{itemId}")]
    public ActionResult<BookSummaryDto> ResolveItem([FromRoute] Guid itemId)
    {
        return TryResolve(itemId, out var user, out var book, out var error, out var libraries) ? Ok(Books.ToSummary(book, user, libraries)) : error;
    }

    /// <summary>
    /// The home rows in one request: Continue Listening (in progress, plus the next book of series you're part-way
    /// through), Recently Added (newest books you have never started), and the optional Listen Again and New in Your
    /// Series, with the order of the user's Jellyfin home sections, which places them.
    /// </summary>
    [HttpGet("Home")]
    public ActionResult<HomeDto> GetHome([FromQuery] int? limit) => Listed(() => Home(limit));

    private ActionResult<HomeDto> Home(int? limit)
    {
        var user = CurrentUser();
        if (user is null)
        {
            return Unauthorized();
        }

        var perRow = Math.Clamp(limit ?? Plugin.Config.HomeShelfLimit, 1, 100);
        // Only the rows that are on; the user's books and progress once, for all of them.
        var config = Plugin.Config;
        var rows = new HomeRows(config.ShowHomeShelf, config.ShowNextInSeries, config.ShowRecentlyAddedShelf, config.ShowListenAgainShelf);
        var home = new HomeDto();
        List<(Book Book, Playback.ResumePoint Resume)>? mine = null;
        if (rows.ContinueListening || rows.RecentlyAdded || rows.ListenAgain)
        {
            var libraries = Books.GetUserLibraryIds(user);
            mine = Books.BooksWithProgress(user, libraries);
            home = Books.GetHome(user, mine, perRow, rows, libraries);
        }

        home.NewInSeries = _newInSeries.For(user, perRow, mine);
        try
        {
            home.Sections = HomeLayout.Read(_displayPreferences, user.Id);
        }
        catch (Exception ex)
        {
            // The rows still come; the web client then places them at the top of the page.
            _logger.LogDebug(ex, "DogEar: could not read the home section order of {User}", user.Username);
        }

        return Ok(home);
    }

    /// <summary>
    /// The user's listening: totals, streaks, the last 30 days, books finished per year and this month's most listened
    /// books, counted in the time zone the device names (<paramref name="timeZone"/>, an IANA name; else its UTC offset in
    /// minutes, east positive).
    /// </summary>
    [HttpGet("Stats")]
    public ActionResult<ListeningStatsDto> GetStats([FromQuery] string? timeZone, [FromQuery] int? offset) => Listed(() => Stats(timeZone, offset));

    private ActionResult<ListeningStatsDto> Stats(string? timeZone, int? offset)
    {
        var user = CurrentUser();
        if (user is null)
        {
            return Unauthorized();
        }

        var (dto, topBooks) = Playback.ListeningStats.Compute(Books.Listening.Snapshot(user.Id), Playback.ListeningStats.Zone(timeZone, offset), DateTime.UtcNow);

        // Books renamed away or removed since are left out, and the next ones move up (a rename moves a book's history to
        // its new id).
        var libraries = Books.GetUserLibraryIds(user);
        foreach (var (bookId, seconds) in topBooks)
        {
            if (dto.TopBooks.Count == Playback.ListeningStats.TopBooks)
            {
                break;
            }

            if (Books.Index.GetBook(bookId) is { } book && Books.CanList(book, user, libraries))
            {
                dto.TopBooks.Add(new BookTimeDto { Book = Books.ToSummary(book, user, libraries), Seconds = seconds });
            }
        }

        return Ok(dto);
    }

    /// <summary>
    /// What an item is in audiobook terms, so the web client can show the plugin's screen instead of Jellyfin's:
    /// a book, an author or series folder, or a whole audiobook library. 404 when it isn't in an audiobook library.
    /// </summary>
    [HttpGet("Locate/{itemId}")]
    public ActionResult<LocateDto> Locate([FromRoute] Guid itemId) => Listed(() => LocateItem(itemId));

    private ActionResult<LocateDto> LocateItem(Guid itemId)
    {
        var user = CurrentUser();
        if (user is null)
        {
            return Unauthorized();
        }

        var libraries = Books.GetUserLibraries(user);
        var libraryIds = libraries.Select(l => l.Id).ToHashSet();
        if (libraryIds.Contains(itemId))
        {
            return Ok(new LocateDto { LibraryId = itemId });
        }

        var book = Books.Index.FindListed(itemId);
        if (book is not null && Books.CanAccess(book, user, libraryIds))
        {
            return Ok(new LocateDto { LibraryId = BookService.LibraryFor(book, libraryIds), BookId = book.Id, Author = book.Author, Series = book.Series });
        }

        var item = _library.GetItemById(itemId);
        if (item is not Folder || string.IsNullOrEmpty(item.Path))
        {
            return NotFound();
        }

        foreach (var (id, _, locations) in libraries)
        {
            foreach (var root in locations)
            {
                if (PathUtil.Same(item.Path, root))
                {
                    return Ok(new LocateDto { LibraryId = id });
                }

                if (!PathUtil.IsUnder(item.Path, root))
                {
                    continue;
                }

                // The names come from a book under the folder that the user may see: a hidden one's (library access, a
                // parental rating) could carry an edit's names (dogear-bug-locate-ignores-access). Its path is checked
                // first, as the visibility check is the expensive part.
                Book? SeenUnder(string folder) => Books.Index.GetBooks(id).FirstOrDefault(b =>
                    b.FolderPath is not null && PathUtil.IsUnder(b.FolderPath, folder) && Books.CanList(b, user, libraryIds));
                if (book is not null && SeenUnder(item.Path) is null)
                {
                    return NotFound(); // the folder is a book hidden from the user, with none they may see under it
                }

                var parts = BookPathParser.SplitRelative(root, item.Path);
                var dto = new LocateDto { LibraryId = id, Author = BookPathParser.CleanName(parts[0]) };
                if (parts.Count >= 2)
                {
                    // Prefer the series name as the books in it are indexed (handles edits and odd folder names).
                    var seriesFolder = Path.Combine(root, parts[0], parts[1]);
                    var inSeries = SeenUnder(seriesFolder);
                    dto.Series = inSeries?.Series ?? BookPathParser.CleanName(parts[1]);
                    dto.Author = inSeries?.Author ?? dto.Author;
                }
                else if (SeenUnder(item.Path) is { } byAuthor)
                {
                    dto.Author = byAuthor.Author ?? dto.Author;
                }

                return Ok(dto);
            }
        }

        return NotFound();
    }

    /// <summary>Sets your position in a book without playing (e.g. "listened up to here").</summary>
    [HttpPost("Books/{id}/Position")]
    public ActionResult SetPosition([FromRoute] Guid id, [FromBody] PositionRequest request)
    {
        if (!TryResolveToChange(id, out var user, out var book, out var error))
        {
            return error;
        }

        return Books.SetPosition(book, user, request.BookPositionTicks) switch
        {
            PlaceSet.NoLength => Conflict("Jellyfin hasn't read how long this book's files are yet: try again after a library scan."),
            PlaceSet.AllBut => Unavailable("Jellyfin couldn't clear all of the book's later progress just now. Try again."),
            _ => NoContent()
        };
    }

    /// <summary>
    /// Marks the book finished. <paramref name="played"/>: the player reached its end (skipped end credits), so the finish
    /// is a real listen that an early Mark unplayed doesn't take back; otherwise it was marked by hand (Mark played).
    /// </summary>
    [HttpPost("Books/{id}/Finished")]
    public ActionResult MarkFinished([FromRoute] Guid id, [FromQuery] bool played = false)
    {
        // The player's own finish is playback, never held: the player ignores its failure, so a 503 would lose that listen.
        if (!TryResolve(id, out var user, out var book, out var error) || (error = played ? null : WhileHeld()) is not null)
        {
            return error;
        }

        Books.MarkFinished(book, user, byHand: !played);
        return NoContent();
    }

    /// <summary>Clears the book's place. <paramref name="ifFinished"/>: only of a book still finished, not one started again
    /// since a device showed it as played.</summary>
    [HttpDelete("Books/{id}/Progress")]
    public ActionResult ResetProgress([FromRoute] Guid id, [FromQuery] bool ifFinished = false)
    {
        if (!TryResolveToChange(id, out var user, out var book, out var error))
        {
            return error;
        }

        if (ifFinished && !Books.GetResume(book, user).IsFinished)
        {
            return NoContent();
        }

        return Books.MarkUnplayed(book, user) ? NoContent() : Unavailable("Jellyfin couldn't clear all of the book's progress just now. Try again.");
    }

    /// <summary>Saves the user's speed or voice boost for a book (and their default speed), for every device.</summary>
    [HttpPost("Books/{id}/Settings")]
    public ActionResult SaveSettings([FromRoute] Guid id, [FromBody] BookSettingsRequest request)
    {
        if (!TryResolve(id, out var user, out var book, out var error))
        {
            return error;
        }

        static bool Bad(double? speed) => speed is { } s && (double.IsNaN(s) || s < MinSpeed || s > MaxSpeed);
        if (Bad(request.Speed) || Bad(request.DefaultSpeed))
        {
            return BadRequest($"Speed must be between {MinSpeed} and {MaxSpeed}.");
        }

        if (request.SleepTimer is { } timer && timer != "chapter"
            && !(int.TryParse(timer, NumberStyles.None, CultureInfo.InvariantCulture, out var minutes) && minutes is > 0 and <= 720))
        {
            return BadRequest("The sleep timer is a number of minutes (up to 720), or \"chapter\".");
        }

        if (request.BedtimeHour is < -1 or > 23)
        {
            return BadRequest("The bedtime hour is 0 to 23, or -1 for none.");
        }

        Books.Store.SaveSettings(user.Id, book.Id, request.Speed, request.DefaultSpeed, request.Boost, book.KeyAt(0));
        if (request.SleepTimer is not null || request.BedtimeHour is not null)
        {
            Books.Store.SaveSleep(user.Id, request.SleepTimer, request.BedtimeHour);
        }

        return NoContent();
    }

    [HttpPost("Books/{id}/Bookmarks")]
    public ActionResult<BookmarkDto> AddBookmark([FromRoute] Guid id, [FromBody] BookmarkRequest request)
    {
        if (!TryResolve(id, out var user, out var book, out var error, sameFiles: true))
        {
            return error;
        }

        var fi = Math.Clamp(request.FileIndex, 0, book.Files.Count - 1);
        var at = book.Files[fi].RunTimeTicks is > 0 and var length ? Math.Min(request.PositionTicks, length) : request.PositionTicks;
        var bm = Books.Store.AddBookmark(user.Id, book.Id, fi, at, request.Note, book.KeyAt(fi));
        if (bm is null)
        {
            return Conflict("This book already has " + Playback.ProgressStore.MaxBookmarksPerBook + " bookmarks.");
        }

        return Ok(new BookmarkDto { Id = bm.Id, FileIndex = bm.FileIndex, PositionTicks = bm.PositionTicks, Note = bm.Note, CreatedUtc = bm.CreatedUtc });
    }

    [HttpDelete("Books/{id}/Bookmarks/{bookmarkId}")]
    public ActionResult DeleteBookmark([FromRoute] Guid id, [FromRoute] string bookmarkId)
    {
        if (!TryResolve(id, out var user, out var book, out var error))
        {
            return error;
        }

        return Books.Store.DeleteBookmark(user.Id, book.Id, bookmarkId) ? NoContent() : NotFound();
    }

    private static bool Contains(string? haystack, string needle) =>
        haystack is not null && haystack.Contains(needle, StringComparison.OrdinalIgnoreCase);
}
