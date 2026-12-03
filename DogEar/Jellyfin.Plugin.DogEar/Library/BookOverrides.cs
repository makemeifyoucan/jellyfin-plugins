using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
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

    /// <summary>Gets or sets the size of the book's first file (follows renames and moves).</summary>
    public long? FirstFileSize { get; set; }

    public string? FirstFileName { get; set; }

    public FileKey? FirstFile => FirstFileSize is > 0 && FirstFileName is not null ? new FileKey(FirstFileSize.Value, FirstFileName) : null;

    /// <summary>Gets or sets how many files the book had when its chapters were edited: with another count they no longer fit.</summary>
    public int? ChapterFiles { get; set; }

    /// <summary>Gets or sets chapters an admin edited, by file index: the file's markers, in order.</summary>
    public Dictionary<int, List<ChapterMark>>? ChapterEdits { get; set; }

    /// <summary>Gets or sets titles an admin gave the files of a book whose chapters are its files, by file index.</summary>
    public Dictionary<int, string>? FileTitles { get; set; }

    /// <summary>Whether the chapter edits fit a book with this many files (a file added or removed since: they don't).</summary>
    public bool ChaptersFit(int fileCount) => ChapterFiles == fileCount;

    /// <summary>A copy to change: the stored ones are only replaced, under the store's lock.</summary>
    public BookOverride Copy()
    {
        var c = (BookOverride)MemberwiseClone();
        c.Genres = Genres?.ToArray();
        c.Narrators = Narrators?.ToArray();
        c.ChapterEdits = ChapterEdits?.ToDictionary(e => e.Key, e => e.Value.Select(m => new ChapterMark { Start = m.Start, Title = m.Title }).ToList());
        c.FileTitles = FileTitles is null ? null : new Dictionary<int, string>(FileTitles);
        return c;
    }
}

/// <summary>A chapter marker an admin set: where it starts in its file, and its title.</summary>
public sealed class ChapterMark
{
    public long Start { get; set; }

    public string Title { get; set; } = string.Empty;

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
                && !value.HasItemEdits && value.CoverFile is null && value.CoverUrl is null
                && value.ChapterEdits is not { Count: > 0 } && value.FileTitles is not { Count: > 0 };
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

    public List<KeyValuePair<string, BookOverride>> All()
    {
        lock (_lock)
        {
            return _items.Select(kv => KeyValuePair.Create(kv.Key, kv.Value.Copy())).ToList();
        }
    }

    /// <summary>Moves an override to a new book path (after the folder was renamed or moved).</summary>
    public void Rekey(string from, string to)
    {
        lock (_lock)
        {
            if (_items.Remove(from, out var o) && !_items.ContainsKey(to))
            {
                _items[to] = o;
            }

            Save();
        }
    }

    /// <summary>Gets the folder for copies of uploaded covers.</summary>
    public string CoverDirectory { get; }

    // Called under the lock, so writes happen in the order of the changes.
    private void Save() => _file.Write(JsonSerializer.Serialize(_items));
}
