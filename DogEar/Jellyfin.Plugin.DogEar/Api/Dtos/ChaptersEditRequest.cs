using System.Collections.Generic;

namespace Jellyfin.Plugin.DogEar.Api;

#pragma warning disable CA2227, CA1002 // DTOs

/// <summary>The book's whole chapter list after an edit (see <see cref="Library.BookService.EditChapters"/>).</summary>
public sealed class ChaptersEditRequest
{
    public List<ChapterEditDto> Chapters { get; set; } = new();
}
