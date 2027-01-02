using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading.Tasks;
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
/// While maintenance mode is on, gives no sign-in to anyone but an administrator. It sits on the actions declared to
/// answer with a sign-in, Jellyfin's own and other plugins', so it goes by the request as Jellyfin read it, and by the
/// user in the answer. Should it ever miss one, little is lost: the gate (<see cref="MaintenanceStartupFilter"/>)
/// refuses what is asked with that sign-in. With maintenance off, a sign-in costs one check of a flag, and no other
/// action has the filter.
/// </summary>
public sealed class SignInFilter : IAsyncActionFilter
{
    private readonly MaintenanceService _maintenance;
    private readonly IUserManager _users;
    private readonly IAuthorizationContext _auth;
    private readonly IEventManager _events;
    private readonly ISessionManager _sessions;

    public SignInFilter(MaintenanceService maintenance, IUserManager users, IAuthorizationContext auth, IEventManager events, ISessionManager sessions)
    {
        _maintenance = maintenance;
        _users = users;
        _auth = auth;
        _events = events;
        _sessions = sessions;
    }

    public async Task OnActionExecutionAsync(ActionExecutingContext context, ActionExecutionDelegate next)
    {
        if (!_maintenance.IsOn || Plugin.StandsAside)
        {
            await next().ConfigureAwait(false);
            return;
        }

        context.Result = await AnswerAsync(context).ConfigureAwait(false);
        if (context.Result is not null)
        {
            return;
        }

        // Quick Connect, whose request names nobody, another plugin's sign-in, and an administrator whom a sign-in plugin no
        // longer makes one.
        var done = await next().ConfigureAwait(false);
        if (done.Result is ObjectResult { Value: AuthenticationResult { User: { } user } } && _maintenance.Refuses(_users.GetUserById(user.Id)))
        {
            done.Result = Refusal(context.HttpContext);
        }
    }

    // The answer to a sign-in with a password, or null for Jellyfin's own. Whose it is, Jellyfin's password check says: the
    // name alone doesn't tell, unless it is an administrator's (a sign-in plugin can know a user by another name, or make one
    // an administrator as they sign in).
    // - A viewer's is refused before Jellyfin gives it a new token, which would end the one the device has (12.4's
    //   SessionManager.cs:1786-1807) and leave it signed out.
    // - An administrator's gets its token from Jellyfin here, without a second check: a one-time code works once.
    // - With a wrong password it gets the answer Jellyfin gives, and is counted and recorded as a failed sign-in, as with
    //   maintenance off.
    private async Task<IActionResult?> AnswerAsync(ActionExecutingContext context)
    {
        // Another plugin's sign-in is its own to check (it can ask for a code too), and judged by its answer: nothing tells
        // whose it is before. A viewer's has then ended the sign-in that device had, as Quick Connect's has.
        var asks = context.HttpContext.Request;
        if (!MaintenanceRules.IsSignIn(asks.Method, asks.Path))
        {
            return null;
        }

        var (name, password) = Asked(context.ActionArguments);
        if (string.IsNullOrWhiteSpace(name) || MaintenanceService.IsAdministrator(_users.GetUserByName(name)))
        {
            return null; // (Jellyfin's lookup throws on a blank name: 12.4's UserManager.cs:156)
        }

        var app = await _auth.GetAuthorizationInfo(asks).ConfigureAwait(false);
        if (string.IsNullOrEmpty(app.Client) || string.IsNullOrEmpty(app.DeviceId) || string.IsNullOrEmpty(app.Device) || string.IsNullOrEmpty(app.Version))
        {
            return null; // Jellyfin refuses it before it looks at who it is (SessionManager.cs:1720-1723)
        }

        var request = new AuthenticationRequest
        {
            Username = name,
            App = app.Client,
            AppVersion = app.Version,
            DeviceId = app.DeviceId,
            DeviceName = app.Device,
            RemoteEndPoint = context.HttpContext.GetNormalizedRemoteIP().ToString()
        };

        try
        {
            // The password null too, as Jellyfin passes it. A name nobody has throws, as it would from Jellyfin's sign-in. Asked as
            // for a session, so that the user's last sign-in is noted: Jellyfin notes it so for one it refuses next, too.
            if (await _users.AuthenticateUser(name, password!, request.RemoteEndPoint, true).ConfigureAwait(false) is not { } user)
            {
                await _events.PublishAsync(new AuthenticationRequestEventArgs(request)).ConfigureAwait(false);
                throw new AuthenticationException("Invalid username or password entered."); // Jellyfin's own (SessionManager.cs:1745)
            }

            if (_maintenance.Refuses(user))
            {
                return Refusal(context.HttpContext);
            }

            request.UserId = user.Id;
            return new ObjectResult(await _sessions.AuthenticateDirect(request).ConfigureAwait(false));
        }
        catch (SecurityException ex)
        {
            throw new SecurityException($"[{request.RemoteEndPoint}] {ex.Message}", ex); // as 12.4's UserController.cs:231-235
        }
    }

    // The name and password a sign-in is asked with: by the user's id (UserController's AuthenticateUser, which goes on with
    // that user's name; its lookup throws on the empty id: 12.4's UserManager.cs:125), or by name (AuthenticateUserByName,
    // whose request is a type no package of Jellyfin's has).
    private (string? Name, string? Password) Asked(IDictionary<string, object?> arguments)
    {
        if (arguments.TryGetValue("userId", out var id) && id is Guid userId)
        {
            return (userId == Guid.Empty ? null : _users.GetUserById(userId)?.Username, arguments.TryGetValue("pw", out var pw) ? pw as string : null);
        }

        var request = arguments.Values.FirstOrDefault(a => a?.GetType().GetProperty("Username") is not null);
        string? Of(string property) => request?.GetType().GetProperty(property)?.GetValue(request) as string;
        return (Of("Username"), Of("Pw"));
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
