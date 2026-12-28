// A stand-in for the part of Jellyfin's UserLibraryController that LatestRows goes by: its full name, its two actions' names,
// their routes and arguments (UserLibraryController.cs v12.4 lines 527-541 and 619-635), and another action beside them.
// Jellyfin.Api isn't on NuGet, so the names themselves are checked on a real server, in the live check.
using Jellyfin.Data.Enums;
using MediaBrowser.Model.Dto;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace Jellyfin.Api.Controllers;

[ApiController]
[AllowAnonymous]
public class UserLibraryController : ControllerBase
{
    // What Jellyfin's newest items are, given how many are asked for.
    public static Func<int, IEnumerable<BaseItemDto>> Newest { get; set; } = _ => [];

    [HttpGet("Items/Latest")]
    public ActionResult<IEnumerable<BaseItemDto>> GetLatestMedia([FromQuery] Guid? userId, [FromQuery] Guid? parentId, [FromQuery] BaseItemKind[] includeItemTypes, [FromQuery] bool? isPlayed, [FromQuery] int limit = 20) =>
        Ok(Newest(limit).ToList().AsEnumerable());

    [HttpGet("Users/{userId}/Items/Latest")]
    public ActionResult<IEnumerable<BaseItemDto>> GetLatestMediaLegacy([FromRoute] Guid userId, [FromQuery] Guid? parentId, [FromQuery] BaseItemKind[] includeItemTypes, [FromQuery] bool? isPlayed, [FromQuery] int limit = 20) =>
        GetLatestMedia(userId, parentId, includeItemTypes, isPlayed, limit);

    [HttpGet("Items/{itemId}/Intros")]
    public ActionResult<IEnumerable<BaseItemDto>> GetIntros([FromRoute] Guid itemId, [FromQuery] Guid? parentId, [FromQuery] int limit = 1) => Ok(Newest(limit).ToList().AsEnumerable());
}
