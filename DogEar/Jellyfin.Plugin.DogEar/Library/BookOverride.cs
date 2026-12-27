using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json.Serialization;
using MediaBrowser.Model.Entities;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Edits to the fields that normally come from the folder layout. Null means "not overridden";
/// an empty Series means "not part of a series".
/// </summary>
public sealed class BookOverride
{
    /// <summary>The <see cref="SeriesIndex"/> of an edit that emptied the number the folders give.</summary>
    public const decimal NoNumber = -1m;

    public string? Title { get; set; }

    public string? Author { get; set; }

    public string? Series { get; set; }

    /// <summary>Gets or sets the book's number in its series from an edit: <see cref="NoNumber"/> when the edit emptied one the folders give.</summary>
    public decimal? SeriesIndex { get; set; }

    /// <summary>Gets or sets the year from an edit: 0 when the edit emptied it, over the year Jellyfin has.</summary>
    public int? Year { get; set; }

    // The rest of the edit, kept so it can be re-applied when a rename re-creates the Jellyfin item.
    public bool HasItemEdits { get; set; }

    public string? Overview { get; set; }

    /// <summary>
    /// Gets or sets a value indicating whether the edit emptied the description the book's files give: a book of several
    /// files shows its first file's where its own item has none (BookService.OverviewOf). Not in records of 0.11.0.0
    /// and earlier, whose dialog showed that description as empty: theirs still shows.
    /// </summary>
    public bool OverviewEmptied { get; set; }

    public string[]? Genres { get; set; }

    /// <summary>Gets or sets a value indicating whether the edit emptied the genres the book's files give, as <see cref="OverviewEmptied"/>.</summary>
    public bool GenresEmptied { get; set; }

    public string[]? Narrators { get; set; }

    public string? Publisher { get; set; }

    public string? Asin { get; set; }

    /// <summary>
    /// Gets or sets the file name of the copy kept of an uploaded cover (or of one from an address, when it was owed to the
    /// item: <see cref="Owed"/>), in the plugin's covers folder
    /// (<see cref="BookOverrides.CoverCopy"/> finds it). Records of 0.11.0.0 and earlier have its whole path there.
    /// </summary>
    public string? CoverFile { get; set; }

    public string? CoverUrl { get; set; }

    /// <summary>
    /// Gets or sets an id of the cover, another each time one is set or taken away: the same address set again looks the
    /// same in <see cref="CoverUrl"/>, and can give another image. Null for a cover set in 0.11.0.0 or earlier.
    /// </summary>
    public Guid? CoverId { get; set; }

    /// <summary>Gets whether the book has a cover of its own (uploaded, or picked from a URL).</summary>
    [JsonIgnore]
    public bool HasOwnCover => CoverFile is not null || CoverUrl is not null;

    /// <summary>
    /// Gets or sets since when (UTC) the edit and the cover are owed to the book's item in Jellyfin: Jellyfin has made
    /// the item again (a rename, a move, a convert), and they have still to be put on the new one, or they were saved
    /// while Jellyfin may still save an older copy of the item over them (BookService.OverwriteMayCome), and are put on it
    /// again after that (BookService.ReapplyAsync, which says for how long it is tried). Null: nothing is owed.
    /// </summary>
    public DateTime? PutBackSince { get; set; }

    /// <summary>
    /// Gets or sets what of the record is owed to the item (<see cref="PutBackSince"/>). Not always all of it: the edit
    /// doesn't wait for a cover whose address doesn't answer, and of a save during a scan only what was saved is owed, as
    /// the item can have another cover or description since, set in Jellyfin's own pages, and the record's would go over it.
    /// </summary>
    public RecordParts Owed { get; set; }

    /// <summary>
    /// Gets a value indicating whether the edit is still owed to the item: until it is there, the book's page and dialog
    /// show it from here (BookOverrides.ItemEdit).
    /// </summary>
    [JsonIgnore]
    public bool EditOwed => HasItemEdits && Owed.HasFlag(RecordParts.Edit);

    /// <summary>
    /// Notes that Jellyfin has made the book's item again: what the old one carried of this record (the edit of its
    /// details, a cover of its own) is owed to the new one from now on. Nothing, when it carried none.
    /// </summary>
    public void ItemMadeAgain()
    {
        NothingOwed();
        if (HasItemEdits || HasOwnCover)
        {
            Owe(RecordParts.Edit | RecordParts.Cover);
        }
    }

    /// <summary>Notes that this is owed to the item, with what is owed already.</summary>
    public void Owe(RecordParts part)
    {
        Owed |= part;
        PutBackSince = DateTime.UtcNow; // a new mark each time: a put-back under way clears only the one it read
    }

    /// <summary>Notes that the item has all of the record.</summary>
    public void NothingOwed()
    {
        Owed = RecordParts.None;
        PutBackSince = null;
    }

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
    /// The admin's chapters while they fit the book: its files are the ones they were set on, in any order (a new version
    /// of DogEar can order a book's files better), by size and name, or by size in the same order (a renamed file still
    /// fits). A file added, removed or replaced since: they don't (markers kept by file number would land on another file).
    /// </summary>
    public ChapterEdit? ChaptersFor(Book book) => Chapters?.For(book.FileKeys());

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

/// <summary>The parts of a book's record that can be owed to its item (<see cref="BookOverride.Owed"/>).</summary>
[Flags]
public enum RecordParts
{
    None = 0,

    /// <summary>The edit of its details.</summary>
    Edit = 1,

    /// <summary>The cover, uploaded or from an address.</summary>
    Cover = 2
}

/// <summary>An admin's chapters for a book, by file index.</summary>
public sealed class ChapterEdit
{
    /// <summary>Gets or sets the book's files (size and name) when its chapters were edited, in order.</summary>
    public List<FileKey?> Files { get; set; } = new();

    /// <summary>Gets or sets the edited files' markers, in order. A file's list is replaced, never changed.</summary>
    public Dictionary<int, IReadOnlyList<ChapterMark>>? Marks { get; set; }

    /// <summary>Gets or sets titles for the files of a book whose chapters are its files.</summary>
    public Dictionary<int, string>? Titles { get; set; }

    [JsonIgnore]
    public bool IsEmpty => Marks is not { Count: > 0 } && Titles is not { Count: > 0 };

    /// <summary>
    /// These chapters on a book of these files; null when they aren't the files the chapters were set on: by size and name
    /// in any order (files of equal size are common, and their names tell which is where now), or by size in the same
    /// order (renamed).
    /// </summary>
    public ChapterEdit? For(IReadOnlyList<FileKey?> keys)
    {
        var now = keys.ToList();
        var at = Files.Select(k => k is null ? -1 : now.IndexOf(k)).ToList();
        if (at.Count == now.Count && !at.Contains(-1) && at.Distinct().Count() == at.Count)
        {
            return Moved(now, at);
        }

        return Files.Select(k => k?.Size).SequenceEqual(now.Select(k => k?.Size)) ? Moved(now, Enumerable.Range(0, now.Count).ToList()) : null;
    }

    /// <summary>These chapters on the same files in another order, or made anew: the old file i is number at[i] now.</summary>
    public ChapterEdit Moved(IReadOnlyList<FileKey?> keys, IReadOnlyList<int> at) => new()
    {
        Files = keys.ToList(),
        Marks = Marks?.ToDictionary(kv => at[kv.Key], kv => kv.Value),
        Titles = Titles?.ToDictionary(kv => at[kv.Key], kv => kv.Value)
    };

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
