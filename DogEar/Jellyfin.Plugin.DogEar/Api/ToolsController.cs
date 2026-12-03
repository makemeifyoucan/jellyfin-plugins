using System;
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.DogEar.Combine;
using Jellyfin.Plugin.DogEar.Library;
using Jellyfin.Plugin.DogEar.Metadata;
using MediaBrowser.Common.Api;
using MediaBrowser.Controller.Library;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Book = Jellyfin.Plugin.DogEar.Library.Book;

namespace Jellyfin.Plugin.DogEar.Api;

/// <summary>
/// Library tools: the health report, missing books of a series, and combining a book's files into one m4b.
/// Also under /Audiobooks.
/// </summary>
public sealed class ToolsController : AudiobooksControllerBase
{
    private readonly LibraryHealth _health;
    private readonly SeriesLookup _series;
    private readonly NewInSeries _newInSeries;
    private readonly M4bCombiner _combiner;

    public ToolsController(BookService books, LibraryHealth health, SeriesLookup series, NewInSeries newInSeries, M4bCombiner combiner, IUserManager users)
        : base(books, users)
    {
        _health = health;
        _series = series;
        _newInSeries = newInSeries;
        _combiner = combiner;
    }

    /// <summary>Books that need attention (admins).</summary>
    [HttpGet("Health")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public ActionResult<List<HealthIssueDto>> GetHealth() => _health.Check();

    /// <summary>Books of a series that aren't in the library, from Audible; the ones out since it was first looked at are new.</summary>
    [HttpGet("Series/Missing")]
    public async Task<ActionResult<List<MissingBookDto>>> GetMissing([FromQuery] string series, [FromQuery] string? author, CancellationToken ct)
    {
        var user = CurrentUser();
        if (user is null)
        {
            return Unauthorized();
        }

        if (string.IsNullOrWhiteSpace(series))
        {
            return new List<MissingBookDto>();
        }

        var missing = await _series.MissingAsync(user, series, author, ct).ConfigureAwait(false);
        var fresh = _newInSeries.NewAsins(series, author);
        missing.ForEach(m => m.IsNew = m.Asin is not null && fresh.Contains(m.Asin));
        return missing;
    }

    /// <summary>Starts combining a multi-file book into one m4b (admins).</summary>
    [HttpPost("Books/{id}/Combine")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public ActionResult<CombineStatusDto> StartCombine([FromRoute] Guid id)
    {
        var (_, book, error) = Resolve(id);
        if (error is not null)
        {
            return error;
        }

        if (_combiner.Start(book!) is { } why)
        {
            return BadRequest(new CombineStatusDto { State = "failed", Message = why });
        }

        return Info(book!);
    }

    /// <summary>Whether the book can be combined, the progress of a running job, and any originals kept aside.</summary>
    [HttpGet("Books/{id}/Combine")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public ActionResult<CombineStatusDto> GetCombine([FromRoute] Guid id)
    {
        var (_, book, error) = Resolve(id);
        return error is not null ? error : Info(book!);
    }

    private CombineStatusDto Info(Book book)
    {
        var s = _combiner.Status(book.Id);
        var (files, bytes) = M4bCombiner.Originals(book);
        return new CombineStatusDto
        {
            State = s.State,
            Percent = s.Percent,
            Message = s.Message,
            OutputPath = s.OutputPath,
            CannotCombine = M4bCombiner.CannotCombine(book),
            FileCount = book.Files.Count,
            OriginalFiles = files,
            OriginalBytes = bytes
        };
    }

    /// <summary>Deletes the original files kept after combining (admins).</summary>
    [HttpDelete("Books/{id}/Originals")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public ActionResult DeleteOriginals([FromRoute] Guid id)
    {
        var (_, book, error) = Resolve(id);
        if (error is not null)
        {
            return error;
        }

        return _combiner.DeleteOriginals(book!) ? NoContent() : NotFound();
    }
}
