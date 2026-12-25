using System;
using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Combine;
using Jellyfin.Plugin.DogEar.Library;
using Jellyfin.Plugin.DogEar.Metadata;
using MediaBrowser.Common.Api;
using MediaBrowser.Controller.Library;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.ModelBinding;
using Book = Jellyfin.Plugin.DogEar.Library.Book;

namespace Jellyfin.Plugin.DogEar.Api;

/// <summary>
/// Library tools: the health report, missing books of a series, and combining or converting a book's files.
/// Also under /Audiobooks.
/// </summary>
public sealed class ToolsController : DogEarControllerBase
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
    public ActionResult<List<HealthIssueDto>> GetHealth() => Listed<List<HealthIssueDto>>(() => _health.Check());

    /// <summary>What DogEar can't read just now, its settings and its data files, for the settings page (admins: it names paths).</summary>
    [HttpGet("DataStatus")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public ActionResult<DataStatusDto> GetDataStatus() => new DataStatusDto
    {
        Settings = Plugin.Instance?.SettingsState ?? "read",
        SettingsPath = Plugin.Instance?.ConfigurationFilePath,
        UnreadFiles = Storage.DataHold.UnreadFiles(),
    };

    /// <summary>Books of a series that aren't in the library, from Audible; the ones out since it was first looked at are new.</summary>
    [HttpGet("Series/Missing")]
    public async Task<ActionResult<List<MissingBookDto>>> GetMissingAsync([FromQuery] string series, [FromQuery] string? author, CancellationToken ct)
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

        List<MissingBookDto> missing;
        try
        {
            missing = await _series.MissingAsync(user, series, author, ct).ConfigureAwait(false);
        }
        catch (LibrariesUnreadableException)
        {
            return LibrariesUnreadable();
        }

        var fresh = _newInSeries.NewAsins(series, author);
        missing.ForEach(m => m.IsNew = m.Asin is not null && fresh.Contains(m.Asin));
        return missing;
    }

    /// <summary>Starts combining a book's files into one, converting them to another format, or both (admins).</summary>
    [HttpPost("Books/{id}/Combine")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public async Task<ActionResult<CombineStatusDto>> StartCombineAsync(
        [FromRoute] Guid id,
        [FromBody(EmptyBodyBehavior = EmptyBodyBehavior.Allow)] CombineRequest? request,
        CancellationToken ct)
    {
        if (!TryResolveToChange(id, out _, out var book, out var error))
        {
            return error;
        }

        request ??= new CombineRequest();
        if (AudioFormat.Find(request.Format ?? AudioFormat.Aac.Id) is not { } format)
        {
            return BadRequest(new CombineStatusDto { State = "failed", Message = "The format is aac, opus or mp3." });
        }

        if (await _combiner.StartAsync(book, request.OneFile, format, ct).ConfigureAwait(false) is { } why)
        {
            return BadRequest(new CombineStatusDto { State = "failed", Message = why });
        }

        return await InfoAsync(book, ct).ConfigureAwait(false);
    }

    /// <summary>Whether the book can be combined or converted, its files' codecs, the progress of a running job, and any originals kept aside.</summary>
    [HttpGet("Books/{id}/Combine")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public async Task<ActionResult<CombineStatusDto>> GetCombineAsync([FromRoute] Guid id, CancellationToken ct)
    {
        if (TryResolve(id, out _, out var book, out var error))
        {
            return await InfoAsync(book, ct).ConfigureAwait(false);
        }

        // While its job has the new files listed, Jellyfin has taken the old ones out: for a moment there is no such book.
        return error is NotFoundResult && _combiner.Status(id) is { State: "queued" or "running" or "verifying" } job ? job : error;
    }

    private async Task<CombineStatusDto> InfoAsync(Book book, CancellationToken ct)
    {
        var (files, bytes) = M4bCombiner.Originals(book);
        var s = _combiner.Status(book, files);
        var cannotConvert = _combiner.Stuck() ?? M4bCombiner.CannotConvert(book, files);
        var dto = new CombineStatusDto
        {
            State = s.State,
            Percent = s.Percent,
            Message = s.Message,
            OutputPath = s.OutputPath,
            CannotCombine = M4bCombiner.CannotCombine(book, cannotConvert),
            CannotConvert = cannotConvert,
            FileCount = book.Files.Count,
            OriginalFiles = files,
            OriginalBytes = bytes
        };

        // The format choice needs the codecs; during a job (or just after it) the files are on the move.
        if (dto.CannotConvert is null && s.State is "none" or "failed")
        {
            (dto.Codecs, dto.JoinsInto) = await _combiner.FormatsAsync(book, ct).ConfigureAwait(false);
        }

        return dto;
    }

    /// <summary>Deletes the original files kept after combining or converting (admins).</summary>
    [HttpDelete("Books/{id}/Originals")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public ActionResult DeleteOriginals([FromRoute] Guid id)
    {
        if (!TryResolveToChange(id, out _, out var book, out var error))
        {
            return error;
        }

        // The reason goes to the page, which shows it (audiobooks.js toastWhy): a bare 404 left the admin guessing
        // (dogear-bug-page-server-reasons).
        // A JSON Message: shown whatever its length (a stuck change's reason holds paths).
        if (_combiner.DeleteOriginals(book) is not { } why)
        {
            return NoContent();
        }

        var refusal = new CombineStatusDto { State = "failed", Message = why };
        return why switch
        {
            M4bCombiner.DeleteFailed => StatusCode(500, refusal),
            M4bCombiner.ChangeUnderWay => StatusCode(503, refusal), // try again later: nothing is wrong with the book
            _ => Conflict(refusal)
        };
    }
}
