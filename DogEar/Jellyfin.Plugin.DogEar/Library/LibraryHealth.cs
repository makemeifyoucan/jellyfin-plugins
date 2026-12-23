using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;
using Jellyfin.Plugin.DogEar.Api;
using Jellyfin.Plugin.DogEar.Metadata;
using MediaBrowser.Controller.Chapters;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// An admin report of books that need attention: no metadata match or cover, folders that don't follow the layout,
/// duplicates, missing part numbers, files Jellyfin hasn't measured, and long single files without chapters.
/// Everything except the chapter check works from the in-memory index.
/// </summary>
public sealed partial class LibraryHealth
{
    private static readonly TimeSpan LongBook = TimeSpan.FromHours(2);
    private static readonly string[] Order = { "layout", "duplicate", "gap", "unprobed", "nomatch", "nocover", "nochapters" };
    private readonly BookIndex _index;
    private readonly IChapterManager _chapters;
    private readonly ILogger<LibraryHealth> _logger;

    public LibraryHealth(BookIndex index, IChapterManager chapters, ILogger<LibraryHealth> logger)
    {
        _index = index;
        _chapters = chapters;
        _logger = logger;
    }

    [GeneratedRegex(@"\d+", RegexOptions.CultureInvariant)]
    private static partial Regex NumberRegex();

    public List<HealthIssueDto> Check()
    {
        var books = _index.GetListedBooks(); // an index never built has no books to look at, not a library with no issues
        var issues = new List<HealthIssueDto>();
        void Add(Book b, string kind, string detail) => issues.Add(new HealthIssueDto
        {
            Kind = kind,
            BookId = b.Id,
            Title = b.Title,
            Author = b.Author,
            Detail = detail,
            Path = b.FolderPath ?? b.Files[0].Path
        });

        foreach (var b in books)
        {
            CheckBook(b, Add);
        }

        CheckFoldersInside(books, Add);
        CheckDuplicates(books, Add);
        return issues
            .OrderBy(i => Array.IndexOf(Order, i.Kind))
            .ThenBy(i => i.Author, StringComparer.OrdinalIgnoreCase)
            .ThenBy(i => i.Title, NaturalStringComparer.Instance)
            .ToList();
    }

    private void CheckBook(Book b, Action<Book, string, string> add)
    {
        var rep = b.Representative;
        if (!rep.HasProviderId(ProviderKeys.Match) && !rep.HasProviderId(ProviderKeys.Audible))
        {
            add(b, "nomatch", "No online metadata match");
        }

        if (b.CoverItem is null)
        {
            add(b, "nocover", "No cover");
        }

        if (b.FolderPath is null)
        {
            add(b, "layout", b.Author is null ? "Loose file in the library folder; move it to Author/Book/" : "Loose file in the author folder; move it to its own book folder");
        }
        else if (b.Series is not null && b.SeriesIndex is null)
        {
            add(b, "layout", "In a series folder but the folder name has no book number (e.g. \"01 - Title\")");
        }

        var unprobed = b.Files.Count(f => (f.RunTimeTicks ?? 0) <= 0);
        if (unprobed > 0)
        {
            add(b, "unprobed", unprobed == 1 && b.Files.Count == 1 ? "Jellyfin hasn't read the file's length yet" : $"{unprobed} of {b.Files.Count} files have no length yet");
        }

        if (b.Files.Count > 1 && Gaps(b) is { Length: > 0 } gaps)
        {
            add(b, "gap", "Missing part numbers: " + gaps);
        }

        if (b.Files.Count == 1 && TimeSpan.FromTicks(b.DurationTicks) > LongBook && ChapterCount(b) <= 1)
        {
            add(b, "nochapters", $"One {TimeSpan.FromTicks(b.DurationTicks).TotalHours:0.#} h file without chapters");
        }
    }

    private static void CheckFoldersInside(IReadOnlyList<Book> books, Action<Book, string, string> add)
    {
        // Audio files sitting next to other book folders: the outer folder became a book too. Sorted by path, a
        // folder's sub-folders come straight after it, so each only needs comparing with its neighbour.
        var folders = books.Where(b => b.FolderPath is not null)
            .Select(b => (Book: b, Path: PathUtil.WithSeparator(b.FolderPath!))) // ! : those without one are left out above
            .OrderBy(f => f.Path, StringComparer.Ordinal)
            .ToList();
        for (var i = 0; i + 1 < folders.Count; i++)
        {
            if (folders[i + 1].Path.StartsWith(folders[i].Path, StringComparison.Ordinal) && folders[i + 1].Path.Length > folders[i].Path.Length)
            {
                add(folders[i].Book, "layout", $"Has audio files next to another book's folder ({folders[i + 1].Book.Title})");
            }
        }
    }

    private static void CheckDuplicates(IReadOnlyList<Book> books, Action<Book, string, string> add)
    {
        // Duplicates: the same Audible book, or the same author, title and number.
        var reported = new HashSet<Guid>();
        foreach (var g in books.Where(b => b.Representative.GetProviderId(ProviderKeys.Audible) is { Length: > 0 })
                     .GroupBy(b => b.Representative.GetProviderId(ProviderKeys.Audible)!, StringComparer.OrdinalIgnoreCase) // ! : those without one are left out above
                     .Concat(books.GroupBy(b => TextMatch.Normalise(b.Author) + "|" + TextMatch.Normalise(b.Title) + "|" + b.SeriesIndex, StringComparer.Ordinal))
                     .Where(g => g.Count() > 1))
        {
            foreach (var b in g)
            {
                var others = g.Where(o => o != b).Select(o => o.FolderPath ?? o.Files[0].Path).Distinct().ToList();
                if (reported.Add(b.Id))
                {
                    add(b, "duplicate", "Same book as " + string.Join(", ", others));
                }
            }
        }
    }

    // Part numbers per folder (disc folders restart their numbering); only when most files are numbered.
    internal static string Gaps(Book b)
    {
        var missing = new List<string>();
        foreach (var dir in b.Files.GroupBy(f => Path.GetDirectoryName(f.Path) ?? string.Empty))
        {
            var numbers = dir.Select(f => NumberRegex().Matches(Path.GetFileNameWithoutExtension(f.Path) ?? string.Empty)
                    .Select(m => int.TryParse(m.Value, out var n) ? n : -1)
                    .LastOrDefault(n => n >= 0 && n < 10000, -1))
                .ToList();
            var numbered = numbers.Where(n => n >= 0).ToList();
            if (numbered.Count < 3 || numbered.Count < dir.Count() * 0.8 || numbered.Distinct().Count() != numbered.Count)
            {
                continue;
            }

            var set = numbered.ToHashSet();
            var lo = Math.Min(numbered.Min(), 1);
            var gaps = Enumerable.Range(lo, numbered.Max() - lo + 1).Where(n => n > 0 && !set.Contains(n)).ToList();
            if (gaps.Count > 0 && gaps.Count <= 20)
            {
                missing.Add(string.Join(", ", gaps));
            }
        }

        return string.Join("; ", missing);
    }

    private int ChapterCount(Book b)
    {
        try
        {
            return _chapters.GetChapters(b.Files[0].Id).Count;
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "No chapters for {Id}", b.Files[0].Id);
            return 0;
        }
    }
}
