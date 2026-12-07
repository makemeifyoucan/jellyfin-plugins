using System;
using Microsoft.AspNetCore.Mvc.Abstractions;
using Microsoft.AspNetCore.Mvc.ActionConstraints;
using Microsoft.AspNetCore.Routing;

namespace Jellyfin.Plugin.WebClientFixes.Api;

/// <summary>
/// The controller's actions answer only in the copy of the plugin Jellyfin runs. With two copies loaded (see the remarks
/// on <see cref="Plugin"/>) both copies' controllers have the same routes, which ASP.NET Core would refuse as
/// ambiguous (a 500); a copy that stands aside has its actions left out when the request's endpoint is chosen.
/// </summary>
[AttributeUsage(AttributeTargets.Class, Inherited = true)]
public sealed class CurrentCopyAttribute : ActionMethodSelectorAttribute
{
    public override bool IsValidForRequest(RouteContext routeContext, ActionDescriptor action) => !Plugin.StandsAside;
}
