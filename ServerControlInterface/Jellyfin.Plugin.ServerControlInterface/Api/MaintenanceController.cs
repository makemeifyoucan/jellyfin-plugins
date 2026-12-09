using System;
using System.Threading.Tasks;
using Jellyfin.Plugin.ServerControlInterface.Maintenance;
using MediaBrowser.Common.Api;
using MediaBrowser.Controller.Net;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace Jellyfin.Plugin.ServerControlInterface.Api;

/// <summary>Maintenance mode, under /ServerControlInterface/Maintenance.</summary>
[ApiController]
[CurrentCopy]
[Route("ServerControlInterface")]
public sealed class MaintenanceController : ControllerBase
{
    private readonly MaintenanceService _maintenance;
    private readonly IAuthorizationContext _auth;

    public MaintenanceController(MaintenanceService maintenance, IAuthorizationContext auth)
    {
        _maintenance = maintenance;
        _auth = auth;
    }

    /// <summary>
    /// Whether maintenance mode is on, its message and until when: anonymous, for the maintenance screen and the
    /// sign-in page (it tells no more than viewers are shown anyway).
    /// </summary>
    [HttpGet("Maintenance")]
    [AllowAnonymous]
    public ActionResult<PublicMaintenanceLine> Get()
    {
        Response.Headers.CacheControl = "no-store";
        return _maintenance.PublicLine();
    }

    /// <summary>Turns maintenance mode on, or changes its message or end while on (it keeps the mode it came on with).</summary>
    [HttpPost("Maintenance")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public async Task<ActionResult<MaintenanceLine>> TurnOn([FromBody] MaintenanceRequest request)
    {
        var mode = (request.Mode ?? "now").ToLowerInvariant();
        if (mode is not ("now" or "finish"))
        {
            return BadRequest("Mode is now or finish.");
        }

        if (request.Hours is < 0 || request.Hours > MaintenanceRules.LongestUntil.TotalHours)
        {
            return BadRequest($"Hours is 0 (until turned off) to {MaintenanceRules.LongestUntil.TotalHours:0}.");
        }

        DateTime? until = request.Hours is > 0 ? DateTime.UtcNow.AddHours(request.Hours.Value) : null;
        return await _maintenance.TurnOnAsync(AskedBy(), await UserIdAsync().ConfigureAwait(false), request.Message, mode, until).ConfigureAwait(false);
    }

    /// <summary>Turns maintenance mode off.</summary>
    [HttpDelete("Maintenance")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public async Task<ActionResult<MaintenanceLine>> TurnOff()
    {
        return await _maintenance.TurnOffAsync(AskedBy() ?? "an administrator", await UserIdAsync().ConfigureAwait(false)).ConfigureAwait(false);
    }

    // The name of who asked, or null for an API key: Jellyfin names its requests ""
    // (Jellyfin.Api/Auth/CustomAuthenticationHandler.cs:62, User?.Username ?? string.Empty).
    private string? AskedBy() => User.Identity?.Name is { Length: > 0 } name ? name : null;

    private async Task<Guid> UserIdAsync()
    {
        try
        {
            return (await _auth.GetAuthorizationInfo(Request).ConfigureAwait(false)).UserId;
        }
        catch (Exception)
        {
            return Guid.Empty;
        }
    }
}

public sealed class MaintenanceRequest
{
    public string? Message { get; set; }

    /// <summary>Gets or sets "now" (stop what viewers play) or "finish" (let them finish what they play).</summary>
    public string? Mode { get; set; }

    /// <summary>Gets or sets the hours until it turns off by itself; 0 or none: until turned off.</summary>
    public double? Hours { get; set; }
}
