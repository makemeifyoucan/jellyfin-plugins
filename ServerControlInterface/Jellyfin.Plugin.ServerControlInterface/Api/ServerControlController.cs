using System;
using Jellyfin.Plugin.ServerControlInterface.Health;
using Jellyfin.Plugin.ServerControlInterface.Maintenance;
using Jellyfin.Plugin.ServerControlInterface.Restart;
using Jellyfin.Plugin.ServerControlInterface.Web;
using MediaBrowser.Common.Api;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;

namespace Jellyfin.Plugin.ServerControlInterface.Api;

/// <summary>The page script, the server's state, and restarting. All under /ServerControlInterface.</summary>
[ApiController]
[CurrentCopy]
[Route("ServerControlInterface")]
public sealed class ServerControlController : ControllerBase
{
    // The 409's reason, once a restart is under way or Jellyfin stops: neither a restart now nor a plan is taken then.
    private const string Refused = "Jellyfin is restarting or shutting down.";

    private readonly RestartService _restart;
    private readonly MaintenanceService _maintenance;
    private readonly HealthService _health;

    public ServerControlController(RestartService restart, MaintenanceService maintenance, HealthService health)
    {
        _restart = restart;
        _maintenance = maintenance;
        _health = health;
    }

    /// <summary>
    /// The page script, stripped and compressed once (<see cref="PageScript"/>), in the coding the device takes. Asked for
    /// with ?v=&lt;version&gt;, so a copy never changes; without it by a page opened while Jellyfin starts, so that no copy
    /// is used.
    /// </summary>
    [HttpGet("sci.js")]
    [AllowAnonymous]
    public ActionResult GetScript()
    {
        var script = PageScript.Get();
        if (script is null)
        {
            return NotFound();
        }

        var (body, encoding) = script.For(Request.Headers.AcceptEncoding);
        Response.Headers.CacheControl = Request.Query.ContainsKey("v") ? "public, max-age=31536000, immutable" : "no-cache";
        Response.Headers.Vary = "Accept-Encoding";
        if (encoding is not null)
        {
            Response.Headers.ContentEncoding = encoding;
        }

        return File(body, "application/javascript; charset=utf-8");
    }

    /// <summary>
    /// This start's id, asked for every second while a page follows a restart. Anonymous, so it answers whatever became
    /// of the page's sign-in; it tells nothing about the server but that it restarted. While Jellyfin starts, its own
    /// startup page answers 503 instead.
    /// </summary>
    [HttpGet("Ping")]
    [AllowAnonymous]
    public ActionResult Ping()
    {
        Response.Headers.CacheControl = "no-store";
        return Ok(new { bootId = _restart.BootId, ready = _restart.ReadyUtc is not null });
    }

    /// <summary>What is happening on the server: streams, tasks, plugins waiting for a restart, the scheduled restart, the last restarts, maintenance mode, the health alerts.</summary>
    [HttpGet("Status")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public ActionResult<ServerSnapshot> Status()
    {
        Response.Headers.CacheControl = "no-store";
        var snapshot = _restart.Snapshot();
        snapshot.Maintenance = _maintenance.Line();
        snapshot.Alerts = Plugin.Config.HealthAlerts ? _health.Alerts : null;
        return snapshot;
    }

    /// <summary>Restarts now, or schedules a restart: when nobody is watching, in some minutes, or at a time.</summary>
    [HttpPost("Restart")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public ActionResult Restart([FromBody] RestartRequest request)
    {
        var by = Requester.NameOf(User);
        var now = DateTime.UtcNow;
        var message = (request.Message ?? Plugin.Config.ViewerMessage ?? string.Empty).Trim();
        if (message.Length > 500)
        {
            message = message[..500];
        }

        switch ((request.Mode ?? string.Empty).ToLowerInvariant())
        {
            case "now":
                return _restart.RestartSoon(by, "now") ? NoContent() : Conflict(Refused);
            case "idle":
                return Scheduled(RestartPlan.Idle(now, by));
            case "countdown":
                if (request.Minutes is not (>= 1 and <= 1440))
                {
                    return BadRequest("Minutes must be 1 to 1440.");
                }

                return Scheduled(RestartPlan.Countdown(now, request.Minutes.Value, message, by));
            case "at":
                if (request.At is not { } at || at.UtcDateTime <= now || at.UtcDateTime > now.AddDays(1))
                {
                    return BadRequest("The time must be in the next 24 hours.");
                }

                return Scheduled(RestartPlan.At(now, at.UtcDateTime, message, by));
            default:
                return BadRequest("Mode must be now, idle, countdown or at.");
        }
    }

    // A restart already under way (or Jellyfin stopping) takes no plan: 409, saying why.
    private ActionResult Scheduled(RestartPlan plan) =>
        _restart.Schedule(plan) ? Ok(PlanLine.From(_restart.Plan)) : Conflict(Refused);

    /// <summary>Shuts Jellyfin down now, noting who asked (the Shut down dialog; Jellyfin's own /System/Shutdown notes nobody).</summary>
    [HttpPost("Shutdown")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public ActionResult Shutdown()
    {
        return _restart.ShutdownSoon(Requester.NameOf(User)) ? NoContent() : Conflict(Refused);
    }

    /// <summary>Cancels the scheduled restart, or dismisses one that was missed (with missed=true, only that).</summary>
    [HttpDelete("Restart")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public ActionResult CancelRestart([FromQuery] bool missed = false)
    {
        return _restart.Cancel(missed) ? NoContent() : StatusCode(StatusCodes.Status404NotFound);
    }
}

public sealed class RestartRequest
{
    /// <summary>Gets or sets "now", "idle", "countdown" or "at".</summary>
    public string? Mode { get; set; }

    public int? Minutes { get; set; }

    /// <summary>Gets or sets the time of an "at" restart, with its offset (the browser's local time).</summary>
    public DateTimeOffset? At { get; set; }

    /// <summary>Gets or sets the message for viewers' screens, after the time left; the settings' message when absent.</summary>
    public string? Message { get; set; }
}
