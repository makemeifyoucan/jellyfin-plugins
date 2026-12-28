using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json.Serialization;
using Jellyfin.Plugin.DogEar.Metadata;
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
    /// Gets or sets the match picked in Identify, which goes on an item Jellyfin makes again under the edit, saved after
    /// it (a pick forgets the edit before it). Null for a book matched by itself: it is matched anew, as renaming its
    /// folder is how a wrong match of that kind is put right. Null too for one picked in 0.12.0.0 or earlier.
    /// </summary>
    public PickedMatch? Match { get; set; }

    /// <summary>
    /// Gets or sets when (UTC) a match picked in Identify started this record: the book may have an earlier one, left at the
    /// path it had (<see cref="Joined"/>). Null for one that anything else started.
    /// </summary>
    public DateTime? StartedByPick { get; set; }

    /// <summary>Gets or sets when (UTC) an admin last changed anything of the record. Null when that was in 0.12.0.0 or earlier.</summary>
    public DateTime? ChangedAt { get; set; }

    /// <summary>
    /// Gets or sets the file name of the copy kept of an uploaded cover (or of one from an address, when it was owed to the
    /// item: <see cref="Owed"/>), in the plugin's covers folder
    /// (<see cref="BookOverrides.CoverCopy"/> finds it). Records of 0.11.0.0 and earlier have its whole path there.
    /// </summary>
    public string? CoverFile { get; set; }

    public string? CoverUrl { get; set; }

    /// <summary>
    /// Gets or sets an id of the cover, another each time one is set or taken away: the same address set again looks the
    /// same in <see cref="CoverUrl"/>, and can give another image. The match's cover counts, when the book has none of
    /// its own (<see cref="CoverAddress"/>). Null for a cover set in 0.11.0.0 or earlier.
    /// </summary>
    public Guid? CoverId { get; set; }

    /// <summary>Gets whether the book has a cover of its own (uploaded, or picked from a URL).</summary>
    [JsonIgnore]
    public bool HasOwnCover => CoverFile is not null || CoverUrl is not null;

    /// <summary>Gets the address to ask for the book's cover: its own, or the picked match's when it has none of its own.</summary>
    [JsonIgnore]
    public string? CoverAddress => CoverUrl ?? (CoverFile is null ? Match?.CoverUrl : null);

    /// <summary>
    /// Gets or sets since when (UTC) the match, the edit and the cover are owed to the book's item in Jellyfin: Jellyfin
    /// has made the item again (a rename, a move, a convert), and they have still to be put on the new one, or they were saved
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
    /// Gets a value indicating whether the edit is still owed to the item: also when only the match under it is, which
    /// is written over it.
    /// </summary>
    [JsonIgnore]
    public bool EditOwed => HasItemEdits && (Owed.HasFlag(RecordParts.Edit) || OwedMatch is not null);

    /// <summary>Gets the picked match while it is still owed to the item, else null.</summary>
    [JsonIgnore]
    public PickedMatch? OwedMatch => Owed.HasFlag(RecordParts.Match) ? Match : null;

    /// <summary>Gets a value indicating whether <see cref="OwedDetails"/> has any.</summary>
    [JsonIgnore]
    public bool DetailsOwed => EditOwed || OwedMatch is not null;

    /// <summary>
    /// Gets the details the item will have once what is owed is on it: until then the book's page and dialog show them
    /// from here (BookOverrides.ItemEdit). Null when none are owed.
    /// </summary>
    [JsonIgnore]
    public ItemDetails? OwedDetails =>
        EditOwed ? new(Overview, Genres ?? Array.Empty<string>(), Publisher, null, Narrators ?? Array.Empty<string>(), Asin)
        : OwedMatch?.Details();

    /// <summary>
    /// Notes that Jellyfin has made the book's item again: what the old one carried of this record (the edit of its
    /// details, a cover of its own, a match picked in Identify) is owed to the new one from now on. Nothing, when it
    /// carried none.
    /// </summary>
    /// <param name="match">Whether the match is owed too.</param>
    public void ItemMadeAgain(bool match = true)
    {
        NothingOwed();
        match &= Match is not null;
        if (HasItemEdits || HasOwnCover || match)
        {
            Owe(RecordParts.Edit | (HasOwnCover || match ? RecordParts.Cover : RecordParts.None) | (match ? RecordParts.Match : RecordParts.None));
        }
    }

    /// <summary>
    /// Notes a match picked in Identify, saved on the item: the edit of its details goes (the layout fields stay), and
    /// so does the cover when the match brought one (<see cref="PickedMatch.CoverUrl"/>); otherwise it is still the book's.
    /// </summary>
    /// <param name="match">The match.</param>
    /// <param name="owed">Whether Jellyfin may still save an older copy of the item over it.</param>
    public void Pick(PickedMatch match, bool owed)
    {
        Match = match;
        ChangedAt = DateTime.UtcNow;
        HasItemEdits = false;
        Overview = null;
        OverviewEmptied = false;
        Genres = null;
        GenresEmptied = false;
        Narrators = null;
        Publisher = null;
        Asin = null;
        if (match.CoverUrl is not null)
        {
            CoverFile = null;
            CoverUrl = null;
        }

        if (!HasOwnCover)
        {
            CoverId = Guid.NewGuid(); // the match's: one of an earlier match, being downloaded now, isn't put on over it
        }

        var saved = RecordParts.Match | (match.CoverUrl is not null ? RecordParts.Cover : RecordParts.None);
        Owed = (Owed & ~(saved | RecordParts.Edit)) | (owed ? saved : RecordParts.None);
        PutBackSince = Owed == RecordParts.None ? null : DateTime.UtcNow; // a new mark, as Owe makes
    }

    /// <summary>
    /// The one record of a book that has two, as what an admin changed at its new path started another before the first had
    /// followed it there: the one changed last, with what it would have had, had the first followed at once. Null when they
    /// stay apart: one is of a file the book hasn't, or it can't be told that both are the book's own (another copy's, an
    /// edit that started a record over an edit).
    /// </summary>
    /// <param name="a">One of them.</param>
    /// <param name="b">The other.</param>
    /// <param name="book">The book where it is now.</param>
    /// <param name="unusedCover">The cover's copy (<see cref="CoverFile"/>) that no record keeps any more, or null.</param>
    public static BookOverride? Joined(BookOverride a, BookOverride b, Book book, out string? unusedCover)
    {
        unusedCover = null;
        var (newer, older) = Nullable.Compare(a.ChangedAt, b.ChangedAt) > 0 ? (a, b) : (b, a);
        if (newer.ChangedAt is null || !new[] { a, b }.All(o => o.FirstFile is { } first && book.Has(first)))
        {
            return null;
        }

        if (older.IsOnlyPick) // then edited, given a cover or chapters, or picked again
        {
            newer = newer.Copy();
            newer.Match ??= older.Match;
            return newer;
        }

        if (newer.Match is null || !(newer.StartedByPick is { } picked && !(older.ChangedAt > picked)))
        {
            return null;
        }

        newer = newer.Copy();
        unusedCover = newer.TakeOver(older);
        return newer;
    }

    // Whether the record has a picked match and nothing else.
    private bool IsOnlyPick => Match is not null && !HasItemEdits && !HasOwnCover && !HasLayout && Chapters is not { IsEmpty: false };

    private bool HasLayout => Title is not null || Author is not null || Series is not null || SeriesIndex is not null || Year is not null;

    // Fills in what a pick leaves of the book's earlier record. Returns the cover's copy that no record keeps any more, or null.
    private string? TakeOver(BookOverride before)
    {
        // One of these set, or an edit since the pick, says what they all are, by what it leaves out too (BookService.Edited).
        if (!HasItemEdits && !HasLayout)
        {
            (Title, Author, Series, SeriesIndex, Year) = (before.Title, before.Author, before.Series, before.SeriesIndex, before.Year);
        }

        Chapters ??= before.Chapters;
        if (HasOwnCover || Match?.CoverUrl is not null || !before.HasOwnCover)
        {
            return before.CoverFile;
        }

        (CoverFile, CoverUrl, CoverId) = (before.CoverFile, before.CoverUrl, before.CoverId);
        return null;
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

    /// <summary>Gets a value indicating whether the record says nothing of the book.</summary>
    [JsonIgnore]
    public bool IsEmpty => !HasLayout && !HasItemEdits && !HasOwnCover && Match is null && Chapters is not { IsEmpty: false };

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

    /// <summary>The cover, uploaded, from an address or the match's.</summary>
    Cover = 2,

    /// <summary>The match picked in Identify, but for its cover.</summary>
    Match = 4
}

/// <summary>A match picked in Identify: all of it that goes on the book's item. Replaced, never changed.</summary>
public sealed class PickedMatch
{
    private ItemDetails? _details; // once for every reader: the book list asks for each owed book's

    public string Source { get; init; } = string.Empty;

    public string Id { get; init; } = string.Empty;

    public string Title { get; init; } = string.Empty;

    public string[] Authors { get; init; } = Array.Empty<string>();

    public string[] Narrators { get; init; } = Array.Empty<string>();

    public string? Description { get; init; }

    public int? Year { get; init; }

    public DateTime? ReleaseDate { get; init; }

    public string? Publisher { get; init; }

    public string[] Genres { get; init; } = Array.Empty<string>();

    /// <summary>
    /// Gets the address of the cover it brought. Null when it has none, or it wasn't saved on the item (its download
    /// failed): the book kept the cover it had, and a put-back doesn't ask for one the book never had.
    /// </summary>
    public string? CoverUrl { get; init; }

    public string? Asin { get; init; }

    public string? Isbn { get; init; }

    public static PickedMatch Of(BookCandidate c, bool coverSaved) => new()
    {
        Source = c.Source,
        Id = c.Id,
        Title = c.Title,
        Authors = c.Authors.ToArray(),
        Narrators = c.Narrators.ToArray(),
        Description = c.Description,
        Year = c.Year,
        ReleaseDate = c.ReleaseDate,
        Publisher = c.Publisher,
        Genres = c.Genres.ToArray(),
        CoverUrl = coverSaved ? c.CoverUrl : null,
        Asin = c.Asin,
        Isbn = c.Isbn
    };

    /// <summary>Whether an item with this id (<see cref="ProviderKeys.Match"/>) has this match.</summary>
    public bool IsId(string? matchId) => string.Equals(matchId, Source + ":" + Id, StringComparison.OrdinalIgnoreCase);

    /// <summary>The match as Identify had it, to be written as Identify writes one.</summary>
    public BookCandidate ToCandidate() => new()
    {
        Source = Source,
        Id = Id,
        Title = Title,
        Authors = Authors.ToList(),
        Narrators = Narrators.ToList(),
        Description = Description,
        Year = Year,
        ReleaseDate = ReleaseDate,
        Publisher = Publisher,
        Genres = Genres.ToList(),
        CoverUrl = CoverUrl,
        Asin = Asin,
        Isbn = Isbn
    };

    /// <summary>What the book's item shows of the match once it is written.</summary>
    public ItemDetails Details() => _details ??= new(
        Description,
        Genres.Distinct(StringComparer.OrdinalIgnoreCase).ToArray(),
        Publisher,
        BookMetadataService.Credited(Authors).ToArray(),
        BookMetadataService.Credited(Narrators).ToArray(),
        Asin);
}

/// <summary>The details owed to a book's item (<see cref="BookOverride.OwedDetails"/>). Authors null: those the item has.</summary>
public sealed record ItemDetails(string? Overview, string[] Genres, string? Publisher, string[]? Authors, string[] Narrators, string? Asin);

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
