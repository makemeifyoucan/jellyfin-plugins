using System.Threading.Tasks;
using Jellyfin.Plugin.ServerControlInterface.Restart;
using Jellyfin.Plugin.ServerControlInterface.Updates;
using MediaBrowser.Common.Api;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace Jellyfin.Plugin.ServerControlInterface.Api;

/// <summary>The Updates page's data, under /ServerControlInterface. Administrators only.</summary>
[ApiController]
[CurrentCopy]
[Route("ServerControlInterface")]
[Authorize(Policy = Policies.RequiresElevation)]
public sealed class UpdatesController : ControllerBase
{
    private readonly UpdatesService _updates;
    private readonly RestartService _restart;

    public UpdatesController(UpdatesService updates, RestartService restart)
    {
        _updates = updates;
        _restart = restart;
    }

    /// <summary>Jellyfin's newest version, and each installed plugin's update.</summary>
    [HttpGet("Updates")]
    public async Task<ActionResult<UpdatesReport>> Updates()
    {
        Response.Headers.CacheControl = "no-store";
        var report = await _updates.CheckAsync().ConfigureAwait(false);
        report.BootId = _restart.BootId;
        return report;
    }
}
