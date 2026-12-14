using System;
using System.Linq;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.ApplicationModels;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// Puts a server fix's MVC action filter on one of Jellyfin's actions alone (its controller's and action's names), so no
/// other action pays for it. The filter comes from the services (registered as a singleton), one instance for every
/// request.
/// </summary>
internal sealed class OnAction : IApplicationModelConvention
{
    private readonly Type _filter;
    private readonly string _controller;
    private readonly string _action;

    public OnAction(Type filter, string controller, string action)
    {
        _filter = filter;
        _controller = controller;
        _action = action;
    }

    public void Apply(ApplicationModel application)
    {
        foreach (var action in application.Controllers.Where(c => c.ControllerName == _controller).SelectMany(c => c.Actions).Where(a => a.ActionName == _action))
        {
            action.Filters.Add(new ServiceFilterAttribute(_filter));
        }
    }
}
