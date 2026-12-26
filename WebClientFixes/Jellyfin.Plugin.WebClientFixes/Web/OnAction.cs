using System.Linq;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.ApplicationModels;
using Microsoft.AspNetCore.Mvc.Filters;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// Puts a server fix's MVC action filter on one of Jellyfin's actions alone (its controller's and action's names), so no
/// other action pays for it. The filter comes from the services (registered as a singleton), one instance for every
/// request. Matched by name, as Jellyfin's own controllers are named: a Jellyfin that renames the action leaves the fix
/// on no action, and another plugin's controller and action of the same names get it too.
/// </summary>
/// <typeparam name="TFilter">The fix's filter.</typeparam>
internal sealed class OnAction<TFilter> : IApplicationModelConvention
    where TFilter : class, IAsyncActionFilter
{
    private readonly string _controller;
    private readonly string _action;
    private readonly int _order;

    // order: among the action's filters, the highest runs next to the action.
    public OnAction(string controller, string action, int order = 0)
    {
        _controller = controller;
        _action = action;
        _order = order;
    }

    public void Apply(ApplicationModel application)
    {
        foreach (var action in application.Controllers.Where(c => c.ControllerName == _controller).SelectMany(c => c.Actions).Where(a => a.ActionName == _action))
        {
            action.Filters.Add(new ServiceFilterAttribute(typeof(TFilter)) { Order = _order });
        }
    }
}
