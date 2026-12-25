using System;
using System.IO;
using System.Threading.Tasks;
using Jellyfin.Plugin.ServerControlInterface.Backups;
using MediaBrowser.Common.Api;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.ServerControlInterface.Api;

/// <summary>
/// The Settings backups page's data, under /ServerControlInterface/Backups. Administrators only: a copy can hold
/// passwords and API keys.
/// </summary>
[ApiController]
[CurrentCopy]
[Route("ServerControlInterface")]
[Authorize(Policy = Policies.RequiresElevation)]
public sealed class SettingsBackupsController : ControllerBase
{
    // The largest zip taken, as base64.
    private const long MaxBody = (SettingsBackupUpload.MaxZip + 2L) / 3 * 4;

    private readonly SettingsBackupService _backups;
    private readonly SettingsPutBackService _putBack;
    private readonly ILogger<SettingsBackupsController> _logger;

    public SettingsBackupsController(SettingsBackupService backups, SettingsPutBackService putBack, ILogger<SettingsBackupsController> logger)
    {
        _backups = backups;
        _putBack = putBack;
        _logger = logger;
    }

    /// <summary>The copies, newest first.</summary>
    [HttpGet("Backups")]
    public ActionResult<SettingsBackupsReport> List()
    {
        Response.Headers.CacheControl = "no-store";
        return _backups.Report();
    }

    /// <summary>Copies the settings now, also when nothing changed, and answers with the copies.</summary>
    [HttpPost("Backups")]
    public async Task<ActionResult<SettingsBackupsReport>> Make()
    {
        try
        {
            // To its end, whether or not the page still waits for it.
            await _backups.MakeAsync(SettingsBackupManifest.Hand, null, Requester.NameOf(User), default).ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Server Control Interface: couldn't copy the settings");
            return Problem("The settings couldn't be copied.", statusCode: 500);
        }

        return List();
    }

    /// <summary>
    /// Adds a copy downloaded before, sent as its zip in base64, and answers with the copies; or why it isn't added
    /// (<see cref="SettingsUploadRefusal"/>), a 413 when it is too large. In base64 because jellyfin-web's own requests send
    /// nothing but text (jellyfin-apiclient 1.11.0's ajax), as its images are.
    /// </summary>
    [HttpPost("Backups/Upload")]
    public async Task<ActionResult<SettingsBackupsReport>> Upload()
    {
        SettingsUploadRefusal? refusal;
        try
        {
            // A body with a length over the limit isn't read: Jellyfin's web server would refuse a larger one with an error
            // of its own, which Jellyfin answers as a 500 (12.4's ExceptionMiddleware.cs).
            var zip = Request.ContentLength > MaxBody ? null : await SettingsBackupUpload.ReceiveAsync(Request.Body, HttpContext.RequestAborted).ConfigureAwait(false);

            // To its end, whether or not the page still waits for it.
            refusal = zip is null ? new SettingsUploadRefusal { Why = SettingsUploadRefusal.Large } : await _backups.AddAsync(zip, Requester.NameOf(User), default).ConfigureAwait(false);
        }
        catch (BadHttpRequestException ex)
        {
            return StatusCode(ex.StatusCode); // the body never came in full, say
        }
        catch (FormatException)
        {
            refusal = new SettingsUploadRefusal { Why = SettingsUploadRefusal.Other };
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogError(ex, "Server Control Interface: couldn't add the uploaded settings copy");
            return Problem("The copy couldn't be added.", statusCode: 500);
        }

        return refusal is null ? List() : StatusCode(refusal.Why == SettingsUploadRefusal.Large ? 413 : 400, refusal);
    }

    /// <summary>A copy's zip.</summary>
    [HttpGet("Backups/{id}/File")]
    public ActionResult Download([FromRoute] string id)
    {
        Response.Headers.CacheControl = "no-store";
        if (_backups.FileOf(id) is not { } file)
        {
            return NotFound();
        }

        try
        {
            return File(new FileStream(file, FileMode.Open, FileAccess.Read, FileShare.Read | FileShare.Delete), "application/zip", Path.GetFileName(file));
        }
        catch (FileNotFoundException)
        {
            return NotFound(); // deleted meanwhile
        }
    }

    /// <summary>What of a copy can be put back now.</summary>
    [HttpGet("Backups/{id}/Parts")]
    public async Task<ActionResult<SettingsBackupChoices>> Parts([FromRoute] string id)
    {
        Response.Headers.CacheControl = "no-store";
        return await _putBack.ChoicesAsync(id, HttpContext.RequestAborted).ConfigureAwait(false) is { } choices ? choices : NotFound();
    }

    /// <summary>Has files of a copy put back at Jellyfin's next stop, and answers with the copies and what waits.</summary>
    [HttpPost("Backups/{id}/PutBack")]
    public async Task<ActionResult<SettingsBackupsReport>> PutBack([FromRoute] string id, [FromBody] string[] files)
        => await _putBack.AskAsync(id, files, Requester.NameOf(User), HttpContext.RequestAborted).ConfigureAwait(false) switch
        {
            SettingsPutBackAnswer.Waits => List(),
            SettingsPutBackAnswer.NoCopy => NotFound(),
            SettingsPutBackAnswer.AnotherWaits => Conflict(),
            SettingsPutBackAnswer.Refused => BadRequest(),
            _ => Problem("The request couldn't be saved.", statusCode: 500)
        };

    /// <summary>Cancels what waits to be put back, or forgets what the last one came to.</summary>
    [HttpDelete("Backups/PutBack/{id}")]
    public ActionResult Forget([FromRoute] string id, [FromQuery] bool done)
    {
        try
        {
            return _putBack.Forget(id, done) ? NoContent() : Conflict();
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _logger.LogError(ex, "Server Control Interface: couldn't cancel putting settings back");
            return Problem("It couldn't be cancelled.", statusCode: 500);
        }
    }

    /// <summary>Deletes a copy, unless something waits to be put back from it.</summary>
    [HttpDelete("Backups/{id}")]
    public ActionResult Delete([FromRoute] string id)
    {
        try
        {
            return _backups.Delete(id) switch
            {
                SettingsBackupService.Deletion.Deleted => NoContent(),
                SettingsBackupService.Deletion.Waits => Conflict(),
                _ => NotFound()
            };
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _logger.LogError(ex, "Server Control Interface: couldn't delete the settings copy {Id}", id);
            return Problem("The copy couldn't be deleted.", statusCode: 500);
        }
    }
}
