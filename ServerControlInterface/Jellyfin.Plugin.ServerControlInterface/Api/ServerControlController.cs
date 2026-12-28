using System;
using System.Threading.Tasks;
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
    /// The page script (<see cref="PageScript.SendAsync"/>).
    /// </summary>
    [HttpGet("sci.js")]
    [AllowAnonymous]
    public Task GetScriptAsync() => PageScript.SendAsync(HttpContext);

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
        if (request.BootId is not null && request.BootId != _restart.BootId)
        {
            return StatusCode(StatusCodes.Status412PreconditionFailed); // Jellyfin has restarted since: once more may not be wanted
        }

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

    /// <summary>
    /// Cancels the scheduled restart, or dismisses one that was missed: with <paramref name="plan"/>, that one alone (done
    /// too when it is gone already, or another has taken its place), else whichever there is (404 when there is none).
    /// 409 once Jellyfin restarts or stops: the plan may be gone because its restart is under way. <paramref
    /// name="missed"/>, a missed plan alone, is asked by the page script of 0.6.0.0, in a tab still open since.
    /// </summary>
    [HttpDelete("Restart")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public ActionResult CancelRestart([FromQuery] string? plan = null, [FromQuery] bool missed = false)
    {
        if (missed)
        {
            plan = _restart.Plan is { Missed: true } gone ? gone.Id : string.Empty; // no plan's id
        }

        if (_restart.Cancel(plan))
        {
            return NoContent();
        }

        if (_restart.IsRestarting)
        {
            return Conflict(Refused);
        }

        return plan is null ? StatusCode(StatusCodes.Status404NotFound) : NoContent();
    }
}

public sealed class RestartRequest
{
    /// <summary>
    /// Gets or sets the start (<see cref="RestartService.BootId"/>) the asker was shown, or null: asked of another start,
    /// nothing is done, and the answer is 412.
    /// </summary>
    public string? BootId { get; set; }

    /// <summary>Gets or sets "now", "idle", "countdown" or "at".</summary>
    public string? Mode { get; set; }

    public int? Minutes { get; set; }

    /// <summary>Gets or sets the time of an "at" restart, with its offset (the browser's local time).</summary>
    public DateTimeOffset? At { get; set; }

    /// <summary>Gets or sets the message for viewers' screens, after the time left; the settings' message when absent.</summary>
    public string? Message { get; set; }
}
