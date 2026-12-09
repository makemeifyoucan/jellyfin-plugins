using System;
using Microsoft.AspNetCore.Mvc.Abstractions;
using Microsoft.AspNetCore.Mvc.ActionConstraints;
using Microsoft.AspNetCore.Mvc.ApplicationModels;
using Microsoft.AspNetCore.Routing;

namespace Jellyfin.Plugin.DogEar.Api;

/// <summary>
/// The controller's actions answer only in the copy of the plugin Jellyfin runs. With two copies loaded (see the
/// remarks on <see cref="Plugin"/>) both copies' controllers have the same routes, which ASP.NET Core would refuse as
/// ambiguous (a 500); a copy that stands aside has its actions left out when the request's endpoint is chosen, and out
/// of Jellyfin's API description, whose generator would refuse the same routes twice (the API docs, a 500). On
/// <see cref="DogEarControllerBase"/>, so every controller has it.
/// </summary>
[AttributeUsage(AttributeTargets.Class, Inherited = true)]
public sealed class CurrentCopyAttribute : ActionMethodSelectorAttribute, IControllerModelConvention
{
    public override bool IsValidForRequest(RouteContext routeContext, ActionDescriptor action) => !Plugin.StandsAside;

    // Applied as ASP.NET Core first builds the controllers, after Jellyfin has created the plugins. Each action too:
    // [ApiController] has already made each one visible, which outranks the controller.
    public void Apply(ControllerModel controller)
    {
        if (Plugin.StandsAside)
        {
            controller.ApiExplorer.IsVisible = false;
            foreach (var action in controller.Actions)
            {
                action.ApiExplorer.IsVisible = false;
            }
        }
    }
}
