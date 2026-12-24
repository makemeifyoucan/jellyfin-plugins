using System;
using System.Collections.Generic;

namespace Jellyfin.Plugin.DogEar.Api;

#pragma warning disable CA2227, CA1002 // DTOs

public sealed class BookDetailDto
{
    public BookSummaryDto Book { get; set; } = new();

    public string? Overview { get; set; }

    public string[] Genres { get; set; } = Array.Empty<string>();

    public List<PersonDto> People { get; set; } = new();

    public List<FileDto> Files { get; set; } = new();

    public List<ChapterDto> Chapters { get; set; } = new();

    public List<BookmarkDto> Bookmarks { get; set; } = new();

    /// <summary>Gets or sets a value indicating whether chapters came from embedded markers rather than one-per-file.</summary>
    public bool HasEmbeddedChapters { get; set; }

    /// <summary>Gets or sets a value indicating whether Jellyfin couldn't read the markers of some of the files just now: those have none here, and saved, the list would replace theirs.</summary>
    public bool ChaptersUnread { get; set; }

    public Dictionary<string, string> ProviderIds { get; set; } = new();

    /// <summary>Gets or sets the next book of the series not yet finished, if any.</summary>
    public NextBookDto? NextBook { get; set; }

    /// <summary>Gets or sets how the user plays this book, on every device.</summary>
    public BookSettingsDto Settings { get; set; } = new();
}
