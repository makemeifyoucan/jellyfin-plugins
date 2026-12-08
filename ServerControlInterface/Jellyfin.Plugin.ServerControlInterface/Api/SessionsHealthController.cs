using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.ServerControlInterface.Health;
using Jellyfin.Plugin.ServerControlInterface.Sessions;
using MediaBrowser.Common.Api;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace Jellyfin.Plugin.ServerControlInterface.Api;

/// <summary>The Sessions and Server health pages' data and actions, under /ServerControlInterface. Administrators only.</summary>
[ApiController]
[CurrentCopy]
[Route("ServerControlInterface")]
[Authorize(Policy = Policies.RequiresElevation)]
public sealed class SessionsHealthController : ControllerBase
{
    public const int MaxMessage = 500;

    private readonly SessionsService _sessions;
    private readonly HealthService _health;

    public SessionsHealthController(SessionsService sessions, HealthService health)
    {
        _sessions = sessions;
        _health = health;
    }

    /// <summary>Who is signed in, what they play and how, and how hard the server works.</summary>
    [HttpGet("Sessions")]
    public async Task<ActionResult<SessionsSnapshot>> Sessions()
    {
        Response.Headers.CacheControl = "no-store";
        return await _sessions.SnapshotAsync().ConfigureAwait(false);
    }

    /// <summary>Shows a message on the given sessions, or on every active one.</summary>
    [HttpPost("Sessions/Message")]
    public async Task<ActionResult> Message([FromBody] MessageRequest request, CancellationToken ct)
    {
        var text = (request.Text ?? string.Empty).Trim();
        if (text.Length == 0 || text.Length > MaxMessage)
        {
            return BadRequest($"The message must be 1 to {MaxMessage} characters.");
        }

        var sent = await _sessions.MessageAsync(text, request.SessionIds, ct).ConfigureAwait(false);
        return Ok(new { Sent = sent });
    }

    /// <summary>Stops playback on a session, with a message first when one is given.</summary>
    [HttpPost("Sessions/{sessionId}/Stop")]
    public async Task<ActionResult> Stop([FromRoute] string sessionId, [FromBody] StopRequest? request, CancellationToken ct)
    {
        var message = request?.Message?.Trim();
        if (message is { Length: > MaxMessage })
        {
            return BadRequest($"The message must be at most {MaxMessage} characters.");
        }

        return await _sessions.StopAsync(sessionId, message, ct).ConfigureAwait(false) ? NoContent() : NotFound();
    }

    /// <summary>The server's health: disks, library folders, plugins, tasks, ffmpeg, crashes and the log's errors.</summary>
    [HttpGet("Health")]
    public async Task<ActionResult<HealthReport>> Health()
    {
        Response.Headers.CacheControl = "no-store";
        return await _health.CheckAsync().ConfigureAwait(false);
    }
}

public sealed class MessageRequest
{
    public string? Text { get; set; }

    /// <summary>Gets or sets the sessions to message; empty or absent for every active session.</summary>
    public List<string>? SessionIds { get; set; }
}

public sealed class StopRequest
{
    public string? Message { get; set; }
}
