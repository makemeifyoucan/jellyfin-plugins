using System;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.ApplicationModels;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// Puts <see cref="LatestRows"/> on the two actions that answer Jellyfin's Recently Added rows (Items/Latest and its older
/// route Users/{userId}/Items/Latest, UserLibraryController.cs v12.4 lines 529 and 623), and on nothing else: no other
/// request passes through it. A plugin has only their names to go by. Under other names in a later Jellyfin, the audiobook
/// libraries are in its Recently Added again, and nothing else changes.
/// </summary>
public sealed class LatestRowsConvention : IActionModelConvention
{
    public void Apply(ActionModel action)
    {
        ArgumentNullException.ThrowIfNull(action);
        if (action.Controller.ControllerType.FullName == "Jellyfin.Api.Controllers.UserLibraryController"
            && action.ActionMethod.Name is ("GetLatestMedia" or "GetLatestMediaLegacy"))
        {
            action.Filters.Add(new ServiceFilterAttribute(typeof(LatestRows)));
        }
    }
}
