using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using MediaBrowser.Common.Api;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace Jellyfin.Plugin.WebClientFixes.Api;

/// <summary>The device script, devices' reports, and the status for the settings page.</summary>
[ApiController]
[Route("WebClientFixes")]
public sealed class FixesController : ControllerBase
{
    private readonly FixLog _log;
    private readonly FixRetirement _retirement;

    public FixesController(FixLog log, FixRetirement retirement)
    {
        _log = log;
        _retirement = retirement;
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
        var ok = _log.Record(report.Fix, User.FindFirst(Claims.Device)?.Value, User.FindFirst(Claims.Client)?.Value, report.Detail, null, report.Count ?? 1);
        return ok ? NoContent() : BadRequest();
    }

    /// <summary>A device checking a fix after a Jellyfin upgrade reports what it saw.</summary>
    [HttpPost("Checked")]
    [Authorize]
    public ActionResult Checked([FromBody] CheckedReport report)
    {
        if (report is null || string.IsNullOrEmpty(report.Fix) || string.IsNullOrEmpty(report.Result))
        {
            return BadRequest();
        }

        var ok = _retirement.Record(report.Fix, report.Result, User.FindFirst(Claims.DeviceId)?.Value, User.FindFirst(Claims.Device)?.Value, report.Detail);
        return ok ? NoContent() : BadRequest();
    }

    /// <summary>An admin turns a watched or retired fix back on.</summary>
    [HttpPost("Restore")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public ActionResult Restore([FromQuery] string fix)
    {
        return !string.IsNullOrEmpty(fix) && _retirement.Restore(fix) ? NoContent() : BadRequest();
    }

    [HttpGet("Status")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public ActionResult<IReadOnlyList<FixStatus>> Status()
    {
        return Ok(Combine(_log.Status(), _retirement));
    }

    /// <summary>The log's view of each fix with retirement's. Pure, for tests.</summary>
    public static IReadOnlyList<FixStatus> Combine(IReadOnlyList<FixStatus> log, FixRetirement retirement)
    {
        var states = retirement.Snapshot();
        var version = retirement.JellyfinVersion;
        var auto = Plugin.Config.AutoRetire;
        return log.Select(f => states.TryGetValue(f.Id, out var s)
            ? f with
            {
                Mode = (auto ? s.Mode : FixMode.Active).ToString(),
                Since = s.Since,
                Until = s.Until,
                Clean = s.Clean,
                CleanDays = s.CleanDays.Count,
                CleanDevices = s.LastCleanByDevice.Count,
                Reason = s.Reason,
                Checks = FixCatalog.Find(f.Id)?.Checks,
                JellyfinVersion = version,
                AutoRetire = auto
            }
            : f with { JellyfinVersion = version, AutoRetire = auto }).ToList();
    }
}

/// <summary>Jellyfin's own claim names (Jellyfin.Api's InternalClaimTypes, which plugins don't reference).</summary>
internal static class Claims
{
    public const string DeviceId = "Jellyfin-DeviceId";
    public const string Device = "Jellyfin-Device";
    public const string Client = "Jellyfin-Client";
}

public sealed class AppliedReport
{
    public string Fix { get; set; } = string.Empty;

    /// <summary>Gets or sets the latest detail.</summary>
    public string? Detail { get; set; }

    /// <summary>Gets or sets how many times the fix stepped in since the device's last report (0.11; none means once).</summary>
    public int? Count { get; set; }
}

public sealed class CheckedReport
{
    public string Fix { get; set; } = string.Empty;

    /// <summary>Gets or sets one of clean, bug, native, jellyfin-own.</summary>
    public string Result { get; set; } = string.Empty;

    public string? Detail { get; set; }
}
