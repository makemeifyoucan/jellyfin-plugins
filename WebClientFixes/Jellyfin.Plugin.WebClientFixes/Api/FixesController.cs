using System.Collections.Generic;
using System.Reflection;
using MediaBrowser.Common.Api;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace Jellyfin.Plugin.WebClientFixes.Api;

/// <summary>The device script, devices' reports of a fix stepping in, and the status for the settings page.</summary>
[ApiController]
[Route("WebClientFixes")]
public sealed class FixesController : ControllerBase
{
    private readonly FixLog _log;

    public FixesController(FixLog log)
    {
        _log = log;
    }

    /// <summary>The device-side script. Asked for with ?v=&lt;version&gt;, so a copy never changes.</summary>
    [HttpGet("fixes.js")]
    [AllowAnonymous]
    public ActionResult GetScript()
    {
        var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(typeof(Plugin).Namespace + ".Web.fixes.js");
        if (stream is null)
        {
            return NotFound();
        }

        Response.Headers.CacheControl = Request.Query.ContainsKey("v") ? "public, max-age=31536000, immutable" : "no-cache";
        return File(stream, "application/javascript; charset=utf-8");
    }

    /// <summary>A device reports that a fix stepped in.</summary>
    [HttpPost("Applied")]
    [Authorize]
    public ActionResult Applied([FromBody] AppliedReport report)
    {
        if (report is null || string.IsNullOrEmpty(report.Fix))
        {
            return BadRequest();
        }

        // Device and app from the session's sign-in, not from the report.
        var ok = _log.Record(report.Fix, User.FindFirst("Jellyfin-Device")?.Value, User.FindFirst("Jellyfin-Client")?.Value, report.Detail);
        return ok ? NoContent() : BadRequest();
    }

    [HttpGet("Status")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public ActionResult<IReadOnlyList<FixStatus>> Status()
    {
        return Ok(_log.Status());
    }
}

public sealed class AppliedReport
{
    public string Fix { get; set; } = string.Empty;

    public string? Detail { get; set; }
}
