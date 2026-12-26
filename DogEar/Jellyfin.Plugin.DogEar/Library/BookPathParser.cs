using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Text.RegularExpressions;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Parses library paths into authors, series and titles. Pure and side-effect free so it can be unit tested.
/// </summary>
public static partial class BookPathParser
{
    // Digits that are parsed are [0-9], never \d: .NET's \d takes any Unicode digit (full-width, Arabic-Indic), which
    // int.Parse and decimal.Parse with InvariantCulture refuse, and one folder's name threw out the whole book index.

    // "Disc 1", "CD 02", "Disk1" sub-folders fold into the book above them.
    [GeneratedRegex(@"^(cd|dis[ck])[\s._-]*\d+\b.*$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex DiscFolderRegex();

    // "Book 3 - Title", "Vol. 2 - Title", "#4 - Title", "03 - Title", "3. Title", "1.5 - Title". A dot followed by digits
    // is part of a number, not a separator: "4.50 from Paddington" is not book 4.
    [GeneratedRegex(@"^\s*(?:(?:book|bk|vol(?:ume)?|part|no)\.?\s*|#)?(?<idx>[0-9]{1,3}(?:\.[0-9]{1,2})?)\s*(?:[-–—:_)]|\.(?!\s*[0-9]))\s*(?<rest>.+)$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex LeadingIndexRegex();

    // A dash between two short numbers: "11-22-63", "9-11 Commission Report". Not after a zero in front ("01-12 Rules for
    // Life").
    [GeneratedRegex(@"^[1-9][0-9]{0,2}-[0-9]{1,3}(?![0-9])(?<more>-[0-9])?", RegexOptions.CultureInvariant)]
    private static partial Regex DashedNumberRegex();

    // Not "part" or "no", which can belong to the title: "No. 1 Ladies' Detective Agency".
    private const string BookLabel = @"(?:(?:book|bk|vol(?:ume)?)\.?\s*|#)?";

    // The label of a number after a title ("Title, Part 2"), where "part" is the book's.
    private const string NumberLabel = @"(?:book|bk|vol(?:ume)?|part|#)\.?\s*";

    // "7 Harry Potter and the Deathly Hallows", "Book 3 Title", "#3 Title" - a number and a space. Only used inside a series
    // folder. A half step has one decimal ("1.5 Novella"): "4.50 from Paddington" is a title. Not "Book 1 & 2".
    [GeneratedRegex(@"^\s*" + BookLabel + @"(?<idx>[0-9]{1,3}(?:\.[0-9])?)\s+(?<rest>(?!(?:and|to|&)\s*[0-9])[^0-9\s(\[].*)$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex SpacedIndexRegex();

    // "Title - Book 3", "Title (Book 3)", "Title, Book 3". Taken off the title only inside a series folder, which keeps the
    // number: "It, Part 1" and "It, Part 2" side by side would both be "It".
    [GeneratedRegex(@"^(?<rest>.+?)\s*(?:[-–—,]\s*|\(\s*|\[\s*)" + NumberLabel + @"(?<idx>[0-9]{1,3}(?:\.[0-9]{1,2})?)\s*[)\]]?\s*$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex TrailingIndexRegex();

    // Only a book's number, after its series' name or alone, with or without a note: "Discworld 10", "Book 10",
    // "10 [Stephen Fry]", "Book 2 of 3". The name stays the title. Not a bracket with a number of its own, which is the
    // book's ("13 (Book 2)") or a part's, each a book here ("Book 3 (Part 1)"): TrailingIndexRegex reads it at the name's
    // end, and elsewhere the name gives no number. Nor "2 Of Mice and Men".
    [GeneratedRegex("^" + BookLabel + @"(?<idx>[0-9]{1,3}(?:\.[0-9]{1,2})?)(?:\s*[(\[](?!\s*" + NumberLabel + @"[0-9]).*|\s+(?:(?-i:of)\s.*|of\s+[0-9]+\b.*))?$", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex OnlyIndexRegex();

    // "(2004)" or "[2004]" anywhere, or a leading "2004 - "
    [GeneratedRegex(@"[\(\[]\s*(?<year>(?:1[5-9]|20)[0-9]{2})\s*[\)\]]", RegexOptions.CultureInvariant)]
    private static partial Regex BracketYearRegex();

    [GeneratedRegex(@"^\s*(?<year>(?:1[5-9]|20)[0-9]{2})\s*(?:[-–—_]|\.(?!\s*[0-9]))\s*(?<rest>.+)$", RegexOptions.CultureInvariant)]
    private static partial Regex LeadingYearRegex();

    // Tags that release groups like to append: "(Unabridged)", "[MP3]", "{128k}"
    [GeneratedRegex(@"\s*[\(\[\{]\s*(unabridged|abridged|mp3|m4b|aac|audiobook|retail|[0-9]{2,3}\s?k(bps)?)\s*[\)\]\}]", RegexOptions.IgnoreCase | RegexOptions.CultureInvariant)]
    private static partial Regex NoiseTagRegex();

    [GeneratedRegex(@"\s{2,}", RegexOptions.CultureInvariant)]
    private static partial Regex MultiSpaceRegex();

    /// <summary>
    /// Works out which book a file belongs to.
    /// </summary>
    /// <param name="libraryRoot">The library location the file lives under.</param>
    /// <param name="filePath">Full path of the audio file.</param>
    /// <returns>The parsed location.</returns>
    public static BookLocation Parse(string libraryRoot, string filePath)
    {
        ArgumentException.ThrowIfNullOrEmpty(filePath);
        var fileDir = Path.GetDirectoryName(filePath) ?? string.Empty;
        var parts = SplitRelative(libraryRoot, fileDir);

        // Drop trailing "Disc N" folders so multi-disc rips become one book.
        while (parts.Count > 1 && DiscFolderRegex().IsMatch(parts[^1]))
        {
            parts.RemoveAt(parts.Count - 1);
        }

        var result = new BookLocation();
        string rawTitle;

        if (parts.Count <= 1)
        {
            // Loose file in the library root or directly inside an author folder: the file is the book.
            result.Author = parts.Count == 1 ? CleanName(parts[0]) : null;
            result.BookFolderPath = null;
            result.Key = filePath;
            rawTitle = Path.GetFileNameWithoutExtension(filePath);
        }
        else if (parts.Count == 2)
        {
            // Author/Book
            result.Author = CleanName(parts[0]);
            result.BookFolderPath = Combine(libraryRoot, parts, 2);
            result.Key = result.BookFolderPath;
            rawTitle = parts[1];
        }
        else
        {
            // Author/Series/Book[/anything deeper folds into the book]
            result.Author = CleanName(parts[0]);
            result.Series = CleanName(parts[1]);
            result.BookFolderPath = Combine(libraryRoot, parts, 3);
            result.Key = result.BookFolderPath;
            rawTitle = parts[2];
        }

        ParseTitle(rawTitle, result.Series, out var title, out var index, out var year);
        result.Title = title;
        result.SeriesIndex = result.Series is null ? null : index;
        result.Year = year;
        return result;
    }

    /// <summary>
    /// Cleans a folder or file name into a display title and pulls out a series index and year if present.
    /// </summary>
    public static void ParseTitle(string raw, string? series, out string title, out decimal? seriesIndex, out int? year)
    {
        seriesIndex = null;
        year = null;
        series = string.IsNullOrWhiteSpace(series) ? null : series;
        var s = NoiseTagRegex().Replace(raw ?? string.Empty, string.Empty).Replace('_', ' ').Trim();

        var ym = BracketYearRegex().Match(s);
        if (ym.Success)
        {
            year = int.Parse(ym.Groups["year"].Value, CultureInfo.InvariantCulture);
            s = s.Remove(ym.Index, ym.Length).Trim();
        }
        else
        {
            var ly = LeadingYearRegex().Match(s);
            if (ly.Success && HasLetters(ly))
            {
                year = int.Parse(ly.Groups["year"].Value, CultureInfo.InvariantCulture);
                s = ly.Groups["rest"].Value.Trim();
            }
        }

        if (series is not null)
        {
            // What follows a repeated series name: "The Expanse 03 - Abaddon's Gate", "Mistborn - 1 - The Final Empire"
            var named = s.StartsWith(series, StringComparison.OrdinalIgnoreCase) && s.Length > series.Length && !char.IsLetter(s[series.Length]);
            var rest = named ? s[series.Length..].TrimStart(' ', '-', '–', '—', ':', ',', '.') : s;
            if (OnlyIndexRegex().Match(rest) is { Success: true } only && (named || !s.All(char.IsDigit))) // "300" alone can be a title
            {
                seriesIndex = IndexOf(only);
                title = s;
                return;
            }

            if (named && (LeadingIndexRegex().IsMatch(rest) || SpacedIndexRegex().IsMatch(rest)))
            {
                s = rest;
            }
        }

        if (NumberIn(s, series is not null) is { } numbered)
        {
            seriesIndex = IndexOf(numbered);
            s = numbered.Groups["rest"].Value.Trim();
        }

        s = MultiSpaceRegex().Replace(s.Trim(' ', '-', '–', '—', '.', ','), " ");
        title = s.Length == 0 ? (raw ?? string.Empty).Trim() : s;
    }

    private static decimal IndexOf(Match m) => decimal.Parse(m.Groups["idx"].Value, CultureInfo.InvariantCulture);

    // What follows a leading number is a title only if it has letters: "1984 - 2" is not a book called "2". After a book
    // number, a title of three digits or more is one too ("Book 2 - 2010", "3 - 2061", "1 - 11.22.63").
    private static bool HasLetters(Match m) => m.Groups["rest"].Value.Any(char.IsLetter);

    // The number a name starts with, or in a series folder ends with too, and the title without it; null: none.
    private static Match? NumberIn(string s, bool inSeriesFolder)
    {
        var leading = LeadingIndexRegex().Match(s);
        if (leading.Success && (HasLetters(leading) || leading.Groups["rest"].Value.Count(char.IsDigit) >= 3) && !DashInTitle(s, inSeriesFolder))
        {
            return leading;
        }

        return !inSeriesFolder ? null
            : SpacedIndexRegex().Match(s) is { Success: true } spaced ? spaced
            : TrailingIndexRegex().Match(s) is { Success: true } trailing ? trailing
            : null;
    }

    // Whether the dash after a leading number is the title's own: "11-22-63", "1-2-3 Magic", and outside a series folder
    // "9-11 Commission Report" too (in one, "14-61 Hours" is book 14).
    private static bool DashInTitle(string s, bool inSeriesFolder) =>
        DashedNumberRegex().Match(s) is { Success: true } dashed && (!inSeriesFolder || dashed.Groups["more"].Success);

    /// <summary>
    /// The title to search the metadata sources by: outside a series folder, without the number the folder's title kept, as
    /// the sources name the book without it.
    /// </summary>
    public static string SearchTitle(string title, bool inSeriesFolder) =>
        !inSeriesFolder && TrailingIndexRegex().Match(title) is { Success: true } m ? m.Groups["rest"].Value.Trim() : title;

    /// <summary>
    /// Light clean-up for author and series folder names.
    /// </summary>
    public static string CleanName(string raw)
    {
        var s = NoiseTagRegex().Replace(raw, string.Empty).Replace('_', ' ');
        return MultiSpaceRegex().Replace(s, " ").Trim();
    }

    /// <summary>The folders from the library root down to <paramref name="dir"/>; none when it isn't below the root.</summary>
    public static List<string> SplitRelative(string libraryRoot, string dir)
    {
        if (string.IsNullOrEmpty(libraryRoot))
        {
            return new List<string>();
        }

        // Outside the root, the first part is ".." itself (a folder named "...Author" is inside it).
        var rel = Path.GetRelativePath(libraryRoot, dir);
        var parts = rel.Split(new[] { Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar }, StringSplitOptions.RemoveEmptyEntries);
        if (Path.IsPathRooted(rel) || parts.Length == 0 || parts[0] == "." || parts[0] == "..")
        {
            return new List<string>();
        }

        return new List<string>(parts);
    }

    private static string Combine(string root, List<string> parts, int count)
    {
        var path = root;
        for (var i = 0; i < count && i < parts.Count; i++)
        {
            path = Path.Combine(path, parts[i]);
        }

        return path;
    }
}
