using System;
using System.Collections.Generic;
using System.Diagnostics.CodeAnalysis;
using System.Linq;
using System.Net.Http;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.DogEar.Library;
using Jellyfin.Plugin.DogEar.Metadata;
using MediaBrowser.Common.Api;
using MediaBrowser.Controller.Library;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;

namespace Jellyfin.Plugin.DogEar.Api;

/// <summary>
/// Admins' editing: metadata, covers, and identifying a book against the online sources.
/// </summary>
public sealed class EditController : DogEarControllerBase
{
    private readonly BookMetadataService _metadata;

    public EditController(BookService books, IUserManager users, BookMetadataService metadata)
        : base(books, users)
    {
        _metadata = metadata;
    }

    [HttpGet("Books/{id}/Edit")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public ActionResult<EditInfoDto> GetEdit([FromRoute] Guid id)
    {
        return TryResolve(id, out _, out var book, out var error) ? Ok(Books.GetEditInfo(book)) : error;
    }

    [HttpPost("Books/{id}/Edit")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public async Task<ActionResult> SaveEditAsync([FromRoute] Guid id, [FromBody] EditRequest request, CancellationToken ct)
    {
        if (!TryResolveToEdit(id, out _, out var book, out var error))
        {
            return error;
        }

        await Books.EditAsync(book, request, ct).ConfigureAwait(false);
        return Saved();
    }

    /// <summary>Saves the book's chapters as edited on its page: the whole list (renamed, added, moved, deleted).</summary>
    [HttpPost("Books/{id}/Chapters")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public ActionResult SaveChapters([FromRoute] Guid id, [FromBody] ChaptersEditRequest request)
    {
        if (!TryResolveToEdit(id, out _, out var book, out var error))
        {
            return error;
        }

        return Books.EditChapters(book, request.Chapters ?? new List<ChapterEditDto>(), request.From) is { } why ? BadRequest(why) : Saved();
    }

    /// <summary>Uploads a cover: send the bytes of a JPEG, PNG, GIF or WebP image as the body.</summary>
    [HttpPost("Books/{id}/Image")]
    [Authorize(Policy = Policies.RequiresElevation)]
    [RequestSizeLimit(25_000_000)]
    public async Task<ActionResult> UploadImageAsync([FromRoute] Guid id, CancellationToken ct)
    {
        if (!TryResolveToEdit(id, out _, out var book, out var error))
        {
            return error;
        }

        // Streamed to the cover's kept copy as it arrives (the size limit applies while reading). Its bytes say whether it
        // is an image, and of which type. The Content-Type isn't read: a browser names a picked file by its
        // extension (an image named cover.bin isn't an image to it), and any client can name an image over text.
        try
        {
            return await Books.SaveCoverAsync(book, Request.Body, ct).ConfigureAwait(false) ? Saved() : BadRequest("Send a JPEG, PNG, GIF or WebP image");
        }
        catch (BadHttpRequestException ex) when (ex.StatusCode == StatusCodes.Status413PayloadTooLarge)
        {
            // Thrown by the read past the limit above. Left to Jellyfin, it is a 500 with no reason (seen live on 12.4).
            return StatusCode(ex.StatusCode, "The picture is over 25 MB");
        }
    }

    [HttpPost("Books/{id}/ImageUrl")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public async Task<ActionResult> ImageFromUrlAsync([FromRoute] Guid id, [FromBody] ImageUrlRequest request, CancellationToken ct)
    {
        if (!TryResolveToEdit(id, out _, out var book, out var error))
        {
            return error;
        }

        if (!Uri.TryCreate(request.Url, UriKind.Absolute, out var uri) || (uri.Scheme != Uri.UriSchemeHttps && uri.Scheme != Uri.UriSchemeHttp))
        {
            return BadRequest("Enter an http(s) image address");
        }

        try
        {
            await Books.SaveCoverFromUrlAsync(book, uri.ToString(), ct).ConfigureAwait(false);
        }
        catch (HttpRequestException ex)
        {
            return BadRequest("No image could be read from that address: " + ex.Message);
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            return BadRequest("That address didn't answer in time"); // the download's own timeout (CoverDownloader)
        }

        return Saved();
    }

    /// <summary>Searches every enabled source. Defaults to the book's own title and author.</summary>
    [HttpGet("Books/{id}/Metadata/Search")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public async Task<ActionResult<IEnumerable<SearchResultDto>>> SearchMetadataAsync([FromRoute] Guid id, [FromQuery] string? title, [FromQuery] string? author, CancellationToken ct)
    {
        if (!TryResolveToEdit(id, out _, out var book, out var error, lookup: true))
        {
            return error;
        }

        DownHosts.AskAgain(); // an admin waits for this one
        var results = await _metadata.SearchAsync(
            string.IsNullOrWhiteSpace(title) || title == book.Title ? book.SearchTitle : title, // the dialog opens with the book's own
            string.IsNullOrWhiteSpace(author) ? book.Author : author,
            ct).ConfigureAwait(false);

        return Ok(results.Take(25).Select(c => new SearchResultDto
        {
            Source = c.Source,
            Id = c.Id,
            Title = c.Title,
            Subtitle = c.Subtitle,
            Authors = c.Authors.ToArray(),
            Narrators = c.Narrators.ToArray(),
            Series = c.Series,
            SeriesIndex = c.SeriesIndex,
            Year = c.Year,
            CoverUrl = c.CoverUrl,
            DurationMinutes = c.DurationMinutes,
            Score = Math.Round(c.Score, 3)
        }).ToList());
    }

    /// <summary>Applies a chosen search result to the book (overwrites description, cover, people).</summary>
    [HttpPost("Books/{id}/Metadata/Apply")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public async Task<ActionResult> ApplyMetadataAsync([FromRoute] Guid id, [FromBody] MatchRequest request, CancellationToken ct)
    {
        if (!TryResolveToEdit(id, out _, out var book, out var error, lookup: true))
        {
            return error;
        }

        DownHosts.AskAgain();
        var c = await _metadata.GetByMatchIdAsync(request.Source + ":" + request.Id, ct).ConfigureAwait(false);
        if (c is null)
        {
            return NotFound("That result could not be loaded");
        }

        // The new files of a change get the match the book had at the change: one picked after it would be lost. Asked again
        // once it is saved, as the cover's download can take long.
        const string NotKept = "The book's files are being changed, so the match wasn't kept. Pick it again in a moment.";
        if (Books.FilesChanging(book))
        {
            return Unavailable(NotKept);
        }

        // Once it starts writing, the match goes on whole, as Jellyfin's own Identify does
        // (`Jellyfin.Api/Controllers/ItemLookupController.cs:279`, 12.4): cut off after the people, the item would be
        // changed in memory only, and the book's stored edits would stay to be put back over the match. Only the
        // cover's download stops with the request, as the edit dialog's does (BookService.SaveCoverFromUrlAsync): left
        // to run, it could land over a cover uploaded since, and the upload's kept copy be forgotten below. The match
        // is then saved without its cover.
        await Books.SavePickAsync(book, c, _metadata, ct).ConfigureAwait(false);
        return Books.FilesChanging(book) ? Unavailable(NotKept) : Saved();
    }

    // As TryResolveToChange, for a change to what DogEar keeps for the book: refused too while that may still be with the book
    // it was before a rename (BookService.RecordWaits). A search for a match too, before one is picked.
    private bool TryResolveToEdit(Guid id, [NotNullWhen(true)] out User? user, [NotNullWhen(true)] out Book? book, [NotNullWhen(false)] out ActionResult? error, bool lookup = false) =>
        TryResolveToChange(id, out user, out book, out error, lookup) && (error = Books.RecordWaits(book)
            ? Unavailable("This may be a renamed book, and its files are still being read. Try again in a few minutes, or its earlier edits would be lost.")
            : null) is null;

    // An edit DogEar couldn't write to disk applies until the server restarts, and is then lost: the page says it wasn't
    // saved rather than Saved (dogear-bug-edit-save-ignored). The store tries the write again meanwhile.
    private ActionResult Saved() => Books.EditsUnsaved
        ? StatusCode(500, "DogEar couldn't save the book's edits to disk (see the server log); they apply until the server restarts")
        : NoContent();
}
