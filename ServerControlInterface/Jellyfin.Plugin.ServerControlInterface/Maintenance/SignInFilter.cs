using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
using Jellyfin.Database.Implementations.Entities;
using MediaBrowser.Common.Extensions;
using MediaBrowser.Controller.Authentication;
using MediaBrowser.Controller.Events;
using MediaBrowser.Controller.Events.Authentication;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Net;
using MediaBrowser.Controller.Session;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.ApplicationModels;
using Microsoft.AspNetCore.Mvc.Filters;

namespace Jellyfin.Plugin.ServerControlInterface.Maintenance;

/// <summary>
/// While maintenance mode is on, gives no sign-in to anyone but an administrator. It sits on Jellyfin's own sign-in
/// actions, so it goes by the request as Jellyfin read it, and by the user Jellyfin answers with. Should it ever miss one,
/// little is lost: the gate (<see cref="MaintenanceStartupFilter"/>) refuses what is asked with that sign-in. With
/// maintenance off, a sign-in costs one check of a flag, and no other action has the filter.
/// </summary>
public sealed class SignInFilter : IAsyncActionFilter
{
    private readonly MaintenanceService _maintenance;
    private readonly IUserManager _users;
    private readonly IAuthorizationContext _auth;
    private readonly IEventManager _events;

    public SignInFilter(MaintenanceService maintenance, IUserManager users, IAuthorizationContext auth, IEventManager events)
    {
        _maintenance = maintenance;
        _users = users;
        _auth = auth;
        _events = events;
    }

    public async Task OnActionExecutionAsync(ActionExecutingContext context, ActionExecutionDelegate next)
    {
        if (!_maintenance.IsOn || Plugin.StandsAside)
        {
            await next().ConfigureAwait(false);
            return;
        }

        if (await IsViewersAsync(context).ConfigureAwait(false))
        {
            context.Result = Refusal(context.HttpContext);
            return;
        }

        // Quick Connect, whose request names nobody, and a name new to Jellyfin that a sign-in plugin knows.
        var done = await next().ConfigureAwait(false);
        if (done.Result is ObjectResult { Value: AuthenticationResult { User: { } user } } && !MaintenanceService.IsAdministrator(_users.GetUserById(user.Id)))
        {
            done.Result = Refusal(context.HttpContext);
        }
    }

    // A viewer's own sign-in, with the right password: refused before Jellyfin gives it a new token, which would end the one
    // the device has (12.4's SessionManager.cs:1786-1807) and leave it signed out. With a wrong password it gets what
    // Jellyfin answers for a name it doesn't know, and is counted and recorded as a failed sign-in, as with maintenance off.
    private async Task<bool> IsViewersAsync(ActionExecutingContext context)
    {
        var (user, password) = Asked(context.ActionArguments);
        if (user is null || MaintenanceService.IsAdministrator(user))
        {
            return false;
        }

        var app = await _auth.GetAuthorizationInfo(context.HttpContext.Request).ConfigureAwait(false);
        if (string.IsNullOrEmpty(app.Client) || string.IsNullOrEmpty(app.DeviceId) || string.IsNullOrEmpty(app.Device) || string.IsNullOrEmpty(app.Version))
        {
            return false; // Jellyfin refuses it before it looks at who it is (SessionManager.cs:1725-1728)
        }

        var address = context.HttpContext.GetNormalizedRemoteIP().ToString();
        if (await _users.AuthenticateUser(user.Username, password!, address, false).ConfigureAwait(false) is not null) // null too, as Jellyfin passes it
        {
            return true;
        }

        await _events.PublishAsync(new AuthenticationRequestEventArgs(new AuthenticationRequest
        {
            Username = user.Username,
            App = app.Client,
            AppVersion = app.Version,
            DeviceId = app.DeviceId,
            DeviceName = app.Device,
            RemoteEndPoint = address
        })).ConfigureAwait(false);
        throw new AuthenticationException("Invalid username or password entered."); // Jellyfin's own (SessionManager.cs:1752)
    }

    // Who a sign-in with a password is for, or nobody: by the user's id (UserController's AuthenticateUser) or by name
    // (AuthenticateUserByName, whose request is a type no package of Jellyfin's has). The empty id and a blank name are
    // nobody: Jellyfin's lookups throw on them (12.4's UserManager.cs:125 and :156).
    private (User? User, string? Password) Asked(IDictionary<string, object?> arguments)
    {
        if (arguments.TryGetValue("userId", out var id) && id is Guid userId)
        {
            return (userId == Guid.Empty ? null : _users.GetUserById(userId), arguments.TryGetValue("pw", out var pw) ? pw as string : null);
        }

        var request = arguments.Values.FirstOrDefault(a => a?.GetType().GetProperty("Username") is not null);
        string? Of(string property) => request?.GetType().GetProperty(property)?.GetValue(request) as string;
        return Of("Username") is { } name && !string.IsNullOrWhiteSpace(name) ? (_users.GetUserByName(name), Of("Pw")) : (null, null);
    }

    // A plain 403: no ParentalControl, which is for the requests of someone signed in.
    private ContentResult Refusal(HttpContext context)
    {
        MaintenanceStartupFilter.MarkRefusal(context.Response, _maintenance);
        return new ContentResult { StatusCode = StatusCodes.Status403Forbidden, ContentType = MaintenanceStartupFilter.RefusalType, Content = MaintenanceStartupFilter.RefusalText(_maintenance) };
    }

    /// <summary>Puts the filter on every action that answers with a sign-in, told by the type it returns.</summary>
    public sealed class OnSignIns : IApplicationModelConvention
    {
        public void Apply(ApplicationModel application)
        {
            foreach (var action in application.Controllers.SelectMany(c => c.Actions).Where(a => Gives(a.ActionMethod.ReturnType)))
            {
                action.Filters.Add(new ServiceFilterAttribute(typeof(SignInFilter)));
            }
        }

        // AuthenticationResult, or a Task or ActionResult of one.
        private static bool Gives(Type type) => type == typeof(AuthenticationResult) || (type.IsGenericType && type.GetGenericArguments().Any(Gives));
    }
}
