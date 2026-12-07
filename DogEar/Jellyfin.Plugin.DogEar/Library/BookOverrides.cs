using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using System.Text.Json.Serialization;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Model.Entities;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Edits to the fields that normally come from the folder layout. Null means "not overridden";
/// an empty Series means "not part of a series".
/// </summary>
public sealed class BookOverride
{
    public string? Title { get; set; }

    public string? Author { get; set; }

    public string? Series { get; set; }

    public decimal? SeriesIndex { get; set; }

    /// <summary>Gets or sets the year from an edit: 0 when the edit emptied it, over the year Jellyfin has.</summary>
    public int? Year { get; set; }

    // The rest of the edit, kept so it can be re-applied when a rename re-creates the Jellyfin item.
    public bool HasItemEdits { get; set; }

    public string? Overview { get; set; }

    public string[]? Genres { get; set; }

    public string[]? Narrators { get; set; }

    public string? Publisher { get; set; }

    public string? Asin { get; set; }

    /// <summary>Gets or sets a copy of an uploaded cover in the plugin's data folder.</summary>
    public string? CoverFile { get; set; }

    public string? CoverUrl { get; set; }

    /// <summary>Gets whether the book has a cover of its own (uploaded, or picked from a URL).</summary>
    [JsonIgnore]
    public bool HasOwnCover => CoverFile is not null || CoverUrl is not null;

    /// <summary>Gets or sets the size of the book's first file (follows renames and moves).</summary>
    public long? FirstFileSize { get; set; }

    public string? FirstFileName { get; set; }

    [JsonIgnore]
    public FileKey? FirstFile => FileKey.Of(FirstFileSize, FirstFileName);

    /// <summary>Ties the override to the book's first file, keeping an earlier tie unless <paramref name="replace"/>.</summary>
    public void TieTo(FileKey? first, bool replace = false)
    {
        FirstFileSize = replace ? first?.Size : FirstFileSize ?? first?.Size;
        FirstFileName = replace ? first?.Name : FirstFileName ?? first?.Name;
    }

    /// <summary>Gets or sets the chapters an admin edited.</summary>
    public ChapterEdit? Chapters { get; set; }

    /// <summary>
    /// The admin's chapters while they fit the book: its files are the ones they were set on, in the same order, by size
    /// (as a rename is followed: a renamed file still fits). A file added, removed or replaced since: they don't (markers
    /// kept by file number would land on another file).
    /// </summary>
    public ChapterEdit? ChaptersFor(Book book) => Chapters is { } c && c.Fits(book.FileKeys()) ? c : null;

    /// <summary>A copy to change: the stored ones are only replaced, under the store's lock.</summary>
    public BookOverride Copy()
    {
        var c = (BookOverride)MemberwiseClone();
        c.Genres = Genres?.ToArray();
        c.Narrators = Narrators?.ToArray();
        c.Chapters = Chapters?.Copy();
        return c;
    }
}

/// <summary>An admin's chapters for a book, by file index.</summary>
public sealed class ChapterEdit
{
    /// <summary>Gets or sets the book's files (size and name) when its chapters were edited, in order; matched by size.</summary>
    public List<FileKey?> Files { get; set; } = new();

    /// <summary>Gets or sets the edited files' markers, in order. A file's list is replaced, never changed.</summary>
    public Dictionary<int, IReadOnlyList<ChapterMark>>? Marks { get; set; }

    /// <summary>Gets or sets titles for the files of a book whose chapters are its files.</summary>
    public Dictionary<int, string>? Titles { get; set; }

    [JsonIgnore]
    public bool IsEmpty => Marks is not { Count: > 0 } && Titles is not { Count: > 0 };

    /// <summary>Whether these are the files the chapters were set on: as many, in the same order, by size.</summary>
    public bool Fits(IReadOnlyList<FileKey?> keys) => Files.Count == keys.Count && Files.Select((k, i) => k?.Size == keys[i]?.Size).All(same => same);

    public ChapterEdit Copy() => new()
    {
        Files = Files.ToList(),
        Marks = Marks is null ? null : new(Marks),
        Titles = Titles is null ? null : new(Titles)
    };
}

/// <summary>A chapter marker an admin set: where it starts in its file, and its title.</summary>
public sealed class ChapterMark
{
    public long Start { get; init; }

    public string Title { get; init; } = string.Empty;

    public ChapterInfo ToInfo() => new() { StartPositionTicks = Start, Name = Title };
}

/// <summary>
/// Persists overrides keyed by the book's folder (or file) path, so they survive library rescans and item id changes.
/// Hands out and takes in copies, so an edit in progress never changes what is being saved on another thread.
/// </summary>
public sealed class BookOverrides
{
    private readonly object _lock = new();
    private readonly Storage.JsonFile _file;
    private readonly Dictionary<string, BookOverride> _items;

    public BookOverrides(IApplicationPaths paths, ILogger<BookOverrides> logger)
    {
        _file = new Storage.JsonFile(paths, "overrides.json", logger);
        _items = new Dictionary<string, BookOverride>(_file.Read<Dictionary<string, BookOverride>>() ?? new(), StringComparer.Ordinal);
        CoverDirectory = Path.Combine(_file.Directory, "covers");
        Directory.CreateDirectory(CoverDirectory);
    }

    public BookOverride? Get(string key)
    {
        lock (_lock)
        {
            return _items.TryGetValue(key, out var o) ? o.Copy() : null;
        }
    }

    public void Set(string key, BookOverride value)
    {
        lock (_lock)
        {
            var empty = value.Title is null && value.Author is null && value.Series is null && value.SeriesIndex is null && value.Year is null
                && !value.HasItemEdits && !value.HasOwnCover
                && value.Chapters is not { IsEmpty: false };
            if (empty)
            {
                _items.Remove(key);
            }
            else
            {
                _items[key] = value.Copy();
            }

            Save();
        }
    }

    /// <summary>Copies of the edits of the book paths <paramref name="include"/> picks.</summary>
    public List<KeyValuePair<string, BookOverride>> All(Func<string, bool>? include = null)
    {
        lock (_lock)
        {
            return _items.Where(kv => include?.Invoke(kv.Key) ?? true).Select(kv => KeyValuePair.Create(kv.Key, kv.Value.Copy())).ToList();
        }
    }

    /// <summary>
    /// Moves an override to a new book path (after the folder was renamed or moved). A path that has its own edits keeps
    /// them, and the moved ones stay where they were.
    /// </summary>
    public void Rekey(string from, string to)
    {
        lock (_lock)
        {
            if (!_items.ContainsKey(to) && _items.Remove(from, out var o))
            {
                _items[to] = o;
                Save();
            }
        }
    }

    /// <summary>Gets the folder for copies of uploaded covers.</summary>
    public string CoverDirectory { get; }

    // Called under the lock, so writes happen in the order of the changes.
    private void Save() => _file.Write(JsonSerializer.Serialize(_items));
}
