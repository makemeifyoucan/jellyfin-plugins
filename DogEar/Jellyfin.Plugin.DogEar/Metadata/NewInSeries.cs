using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.DogEar.Api;
using Jellyfin.Plugin.DogEar.Library;
using Jellyfin.Plugin.DogEar.Playback;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Controller.Library;
using Microsoft.Extensions.Logging;
using Book = Jellyfin.Plugin.DogEar.Library.Book;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// New books in the series people are listening to. Once a day (<see cref="NewInSeriesTask"/>) each series someone has
/// started is compared with Audible's listing (one listing per series, shared with the series page through
/// <see cref="SeriesLookup"/>): a book released since the series was first looked at, and not in the library, is new.
/// The first look only records what is there, so a series' back catalogue is never news; each place in a series is new
/// once. A user sees the new books of the series they have started, until the book is in the library or after
/// <see cref="Shown"/>.
/// </summary>
public sealed class NewInSeries : IDisposable
{
    /// <summary>How long a new book stays on the home row.</summary>
    public static readonly TimeSpan Shown = TimeSpan.FromDays(30);

    /// <summary>The pause between two series' listings in the daily check.</summary>
    public static readonly TimeSpan SeriesPause = TimeSpan.FromMilliseconds(250);

    private readonly SeriesLookup _series;
    private readonly BookService _books;
    private readonly IUserManager _users;
    private readonly Storage.BatchedSave _save;
    private readonly ILogger<NewInSeries> _logger;
    private readonly object _lock = new();
    private NewInSeriesData _data;

    public NewInSeries(SeriesLookup series, BookService books, IUserManager users, IApplicationPaths paths, ILogger<NewInSeries> logger)
    {
        _series = series;
        _books = books;
        _users = users;
        _logger = logger;
        var file = new Storage.JsonFile(paths, "new-in-series.json", logger);
        _data = file.Read<NewInSeriesData>() ?? new();
        _save = new Storage.BatchedSave(file, _lock, () => JsonSerializer.Serialize(_data), every: null, logger); // saved after each check
        _save.ReadAgainWith<NewInSeriesData>(read => _data = read ?? new());
    }

    /// <summary>Tries a last save, and stops reading the file again.</summary>
    public void Dispose() => _save.Dispose();

    public static string KeyOf(string? series, string? author) => (series ?? string.Empty).Trim().ToLowerInvariant() + "\n" + (author ?? string.Empty).Trim().ToLowerInvariant();

    /// <summary>Looks for new books in every series someone has started. Returns how many it found.</summary>
    public async Task<int> CheckAsync(CancellationToken ct)
    {
        if (!Plugin.Config.ShowNewInSeriesShelf)
        {
            return 0;
        }

        // A series counts once anyone who can see it has started it: per user, only the series not counted yet are looked at.
        var bySeries = _books.Index.GetBooks().Where(b => !string.IsNullOrWhiteSpace(b.Series)).ToLookup(b => KeyOf(b.Series, b.Author));
        var started = new Dictionary<string, (string Series, string? Author)>(StringComparer.Ordinal);
        foreach (var user in _users.GetUsers())
        {
            HashSet<Guid> libraries;
            try
            {
                libraries = _books.GetUserLibraryIds(user);
            }
            catch (LibrariesUnreadableException)
            {
                continue; // logged; the user's series are looked at next time
            }

            foreach (var series in bySeries.Where(g => !started.ContainsKey(g.Key)))
            {
                if (series.FirstOrDefault(b => HasListened(b, user) && _books.CanList(b, user, libraries)) is { } book)
                {
                    started[series.Key] = (book.Series!, book.Author); // ! : the lookup holds only books with a series
                }
            }
        }

        int found;
        try
        {
            found = await CompareAsync(bySeries, started, ct).ConfigureAwait(false);
        }
        finally
        {
            _save.Flush(); // cut off or failed part-way too: the series looked at are done for the day
        }

        if (found > 0)
        {
            _logger.LogInformation("DogEar: {Count} new books in series being listened to", found);
        }

        return found;
    }

    // Compares each started series with Audible's listing and records what is new in it. Returns how many books are.
    private async Task<int> CompareAsync(ILookup<string, Book> bySeries, Dictionary<string, (string Series, string? Author)> started, CancellationToken ct)
    {
        var found = 0;
        var first = true;
        foreach (var (key, (series, author)) in started)
        {
            // A moment between series, as between metadata lookups: each listing is a few Audible calls.
            if (!first)
            {
                await Task.Delay(SeriesPause, ct).ConfigureAwait(false);
            }

            first = false;
            ct.ThrowIfCancellationRequested();
            var owned = bySeries[key].ToList();
            var entries = await _series.ListingAsync(owned, series, ct).ConfigureAwait(false);
            if (entries.Count == 0)
            {
                continue; // no book matched to Audible, or Audible didn't answer: tomorrow
            }

            var owns = SeriesLookup.Owns(owned);
            var released = entries.Where(e => !e.Upcoming).ToList();
            lock (_lock)
            {
                var now = DateTime.UtcNow;
                if (!_data.Series.TryGetValue(key, out var watch))
                {
                    // The first look: what is listed now is the back catalogue, not news.
                    _data.Series[key] = new SeriesWatch { Series = series, Author = author, Released = released.Select(e => e.NumberKey).Distinct().ToList(), RangesKeyed = true };
                }
                else
                {
                    var known = watch.Released.ToHashSet(StringComparer.Ordinal);
                    if (!watch.RangesKeyed)
                    {
                        known.UnionWith(released.Where(e => e.Number is null).Select(e => e.NumberKey));
                        watch.RangesKeyed = true;
                    }

                    foreach (var e in released)
                    {
                        // Out for longer than last year, it is back catalogue however it came to the list: under a new number,
                        // or with the list of another series (AudibleSource.SeriesAsinAsync).
                        if (known.Add(e.NumberKey) && !owns(e) && !(e.Year < now.Year - 1))
                        {
                            watch.New.Add(new NewBook { Asin = e.Asin, Sequence = e.Sequence, Number = e.Number, Title = e.Title, Year = e.Year, CoverUrl = e.CoverUrl, FoundUtc = now });
                            found++;
                        }
                    }

                    // Only what is listed now: with the list of another series, the old one's numbers would hide its next books.
                    watch.Released = released.Select(e => e.NumberKey).Distinct().ToList();
                    watch.New.RemoveAll(n => !n.ShownAt(now) || owns(n.ToEntry()));
                }

                _save.MarkDirty();
            }
        }

        return found;
    }

    /// <summary>
    /// The new books in the series the user has started, the newest found first. <paramref name="mine"/>: the user's
    /// books with their progress, when the caller has them already (the home rows).
    /// </summary>
    public List<NewBookDto> For(User user, int limit, IReadOnlyList<(Book Book, ResumePoint Resume)>? mine = null)
    {
        if (!Plugin.Config.ShowNewInSeriesShelf)
        {
            return new List<NewBookDto>();
        }

        var now = DateTime.UtcNow;
        List<(string Key, SeriesWatch Watch, List<NewBook> Fresh)> watched;
        lock (_lock)
        {
            watched = _data.Series
                .Select(w => (w.Key, w.Value, w.Value.New.Where(n => n.ShownAt(now)).ToList()))
                .Where(x => x.Item3.Count > 0)
                .ToList();
        }

        if (watched.Count == 0)
        {
            return new List<NewBookDto>();
        }

        // The user's books by series, as the check grouped them (a book without an author is in the author-less series).
        // Without the caller's list: the books of the watched series that the user can open.
        var libraries = mine is null ? _books.GetUserLibraryIds(user) : null; // throws when Jellyfin can't say: a 503
        var watchedKeys = watched.Select(w => w.Key).ToHashSet(StringComparer.Ordinal);
        var bySeries = (mine ?? _books.Index.GetBooks()
                .Where(b => !string.IsNullOrWhiteSpace(b.Series) && watchedKeys.Contains(KeyOf(b.Series, b.Author)) && _books.CanList(b, user, libraries!)) // ! : read above whenever mine is null
                .Select(b => (Book: b, Resume: _books.GetResume(b, user)))
                .ToList())
            .Where(x => !string.IsNullOrWhiteSpace(x.Book.Series))
            .ToLookup(x => KeyOf(x.Book.Series, x.Book.Author));
        var list = new List<NewBookDto>();
        foreach (var (key, watch, fresh) in watched)
        {
            var books = bySeries[key].ToList();
            if (!books.Any(x => x.Resume.IsListened))
            {
                continue; // a series this user isn't reading
            }

            var owns = SeriesLookup.Owns(books.Select(x => x.Book).ToList());
            list.AddRange(fresh.Where(n => !owns(n.ToEntry())).Select(n => new NewBookDto
            {
                Series = watch.Series, Author = watch.Author, Sequence = n.Sequence, Title = n.Title, Asin = n.Asin, Year = n.Year, CoverUrl = n.CoverUrl, FoundUtc = n.FoundUtc
            }));
        }

        return list.OrderByDescending(n => n.FoundUtc).ThenBy(n => n.Series, StringComparer.OrdinalIgnoreCase).Take(limit).ToList();
    }

    /// <summary>The ASINs of the series' books found new (and still shown). No author: the series' under any author.</summary>
    public HashSet<string> NewAsins(string series, string? author)
    {
        if (!Plugin.Config.ShowNewInSeriesShelf)
        {
            return new HashSet<string>(StringComparer.OrdinalIgnoreCase); // the setting covers the series page's marks too
        }

        var now = DateTime.UtcNow;
        var key = KeyOf(series, author);
        lock (_lock)
        {
            return _data.Series
                .Where(w => author is null ? string.Equals(w.Value.Series.Trim(), series.Trim(), StringComparison.OrdinalIgnoreCase) : w.Key == key)
                .SelectMany(w => w.Value.New.Where(n => n.ShownAt(now)).Select(n => n.Asin))
                .ToHashSet(StringComparer.OrdinalIgnoreCase);
        }
    }

    private bool HasListened(Book book, User user) => _books.GetResume(book, user).IsListened;
}
