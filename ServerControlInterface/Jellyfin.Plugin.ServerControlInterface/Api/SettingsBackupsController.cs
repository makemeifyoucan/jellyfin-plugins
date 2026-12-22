using System;
using System.IO;
using System.Threading.Tasks;
using Jellyfin.Plugin.ServerControlInterface.Backups;
using MediaBrowser.Common.Api;
using Microsoft.AspNetCore.Authorization;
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
    private readonly SettingsBackupService _backups;
    private readonly ILogger<SettingsBackupsController> _logger;

    public SettingsBackupsController(SettingsBackupService backups, ILogger<SettingsBackupsController> logger)
    {
        _backups = backups;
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

    /// <summary>Deletes a copy.</summary>
    [HttpDelete("Backups/{id}")]
    public ActionResult Delete([FromRoute] string id)
    {
        try
        {
            return _backups.Delete(id) ? NoContent() : NotFound();
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _logger.LogError(ex, "Server Control Interface: couldn't delete the settings copy {Id}", id);
            return Problem("The copy couldn't be deleted.", statusCode: 500);
        }
    }
}
