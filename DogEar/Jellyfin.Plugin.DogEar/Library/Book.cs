using System;
using System.Collections.Generic;
using System.Linq;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Model.Entities;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// One audiobook: either a single AudioBook item, or a folder of chapter files.
/// </summary>
public sealed class Book
{
    // Files never change for a Book (a library change builds new Book objects), so the sum is taken once.
    private long _duration = -1;

    public required string Key { get; init; }

    /// <summary>Gets the id clients use for this book: the AudioBook item for single-file books, otherwise the book folder.</summary>
    public required Guid Id { get; init; }

    public required Guid LibraryId { get; init; }

    public required BaseItem Representative { get; init; }

    public required IReadOnlyList<BaseItem> Files { get; init; }

    public required string Title { get; init; }

    public string? Author { get; init; }

    public string? Series { get; init; }

    public decimal? SeriesIndex { get; init; }

    public int? Year { get; init; }

    public string? FolderPath { get; init; }

    /// <summary>Gets when the newest file of the book was added to the library.</summary>
    public DateTime DateAdded { get; init; }

    /// <summary>Gets path-independent keys of the files, in the same order as <see cref="Files"/> (null when unknown).</summary>
    public IReadOnlyList<FileKey?> Keys { get; init; } = Array.Empty<FileKey?>();

    /// <summary>Gets the title as derived from the folder, before any edit.</summary>
    public string FolderTitle { get; init; } = string.Empty;

    /// <summary>Gets the author as the folders (or the files' tags) give it, before any edit.</summary>
    public string? FolderAuthor { get; init; }

    /// <summary>Gets the series as the folders (or the files' tags) give it, before any edit (null: none).</summary>
    public string? FolderSeries { get; init; }

    /// <summary>Gets a value indicating whether <see cref="FolderSeries"/> comes from the folders, not the item's own series.</summary>
    public bool SeriesFromFolders { get; init; }

    /// <summary>Gets the number in the series as the folder gives it, before any edit.</summary>
    public decimal? FolderSeriesIndex { get; init; }

    public long DurationTicks => _duration >= 0 ? _duration : _duration = Files.Sum(f => f.RunTimeTicks ?? 0);

    /// <summary>Gets the item whose cover the book shows: the representative item, else the first file with one.</summary>
    public BaseItem? CoverItem => new[] { Representative }.Concat(Files).FirstOrDefault(i => i.HasImage(ImageType.Primary, 0));

    /// <summary>The path-independent key of the file at <paramref name="index"/>, if known.</summary>
    public FileKey? KeyAt(int index) => index >= 0 && index < Keys.Count ? Keys[index] : null;

    /// <summary>The path-independent keys of all its files, in order (null where unknown).</summary>
    public List<FileKey?> FileKeys() => Enumerable.Range(0, Files.Count).Select(KeyAt).ToList();

    /// <summary>
    /// The file that what is stored for the book is tied to, as it is now: <paramref name="stored"/>, its first file when
    /// that was saved, found by its size (renamed) or its name (its tags changed: the first of that
    /// name, as each disc's folder can have its own 01), or its first file now when none was
    /// saved. One that isn't in the book any more stays as it was: its files may have been moved, others left behind.
    /// </summary>
    public FileKey? TiedFile(FileKey? stored)
    {
        if (stored is null || stored == KeyAt(0))
        {
            return KeyAt(0); // the usual case, at every index rebuild
        }

        var sameSize = Keys.Where(k => k?.Size == stored.Size).Take(2).ToList();
        return sameSize.Count == 1 ? sameSize[0] : Keys.FirstOrDefault(k => k?.Name == stored.Name) ?? stored;
    }

    /// <summary>
    /// The number of the file with this name (a <see cref="FileKey"/>'s) that had the number <paramref name="was"/>: that
    /// one still, as each disc's folder can have its own 01, or the only one with the name; null when neither.
    /// </summary>
    public int? Named(string name, int was)
    {
        if (KeyAt(was)?.Name == name)
        {
            return was;
        }

        int? found = null;
        for (var i = 0; i < Keys.Count; i++)
        {
            if (string.Equals(Keys[i]?.Name, name, StringComparison.Ordinal))
            {
                if (found is not null)
                {
                    return null;
                }

                found = i;
            }
        }

        return found;
    }

    /// <summary>Where the file at <paramref name="index"/> starts in the book, in ticks.</summary>
    public long StartOf(int index) => Files.Take(index).Sum(f => f.RunTimeTicks ?? 0);

    /// <summary>The file a place in the book falls in, and where in that file (within its length); past the end, the last file.</summary>
    public (int Index, long Position) Locate(long bookTicks)
    {
        long start = 0;
        for (var i = 0; i < Files.Count; i++)
        {
            var length = Files[i].RunTimeTicks ?? 0;
            if (bookTicks < start + length || i == Files.Count - 1)
            {
                return (i, Math.Clamp(bookTicks - start, 0, length));
            }

            start += length;
        }

        return (0, 0);
    }

    /// <summary>Orders books in reading order: by series number (unnumbered last), then by title.</summary>
    public static IOrderedEnumerable<T> InSeriesOrder<T>(IEnumerable<T> items, Func<T, Book> book) =>
        items.OrderBy(x => book(x).SeriesIndex ?? decimal.MaxValue).ThenBy(x => book(x).Title, NaturalStringComparer.Instance);

    /// <summary>
    /// The next book to listen to after the one at <paramref name="at"/>, of a series in reading order
    /// (<see cref="InSeriesOrder"/>): the first that isn't finished, nor another edition or copy of the same number.
    /// </summary>
    public static T? NextInSeries<T>(IReadOnlyList<T> ordered, int at, Func<T, Book> book, Func<T, bool> finished)
    {
        var number = book(ordered[at]).SeriesIndex;
        return ordered.Skip(at + 1).FirstOrDefault(x => (number is null || book(x).SeriesIndex != number) && !finished(x));
    }

    public int IndexOf(Guid fileId)
    {
        for (var i = 0; i < Files.Count; i++)
        {
            if (Files[i].Id.Equals(fileId))
            {
                return i;
            }
        }

        return -1;
    }
}
