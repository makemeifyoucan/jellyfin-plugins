using System;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using System.Security.Claims;
using System.Threading.Tasks;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Dto;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.Session;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// sessions-hardware, on the server alone (not reported). A user who isn't an administrator listing sessions
/// (GET /Sessions: jellyfin-web's cast menu, the apps' remote control) sets the hardware acceleration of their own
/// transcodes to none for everyone: SessionManager.GetSessions (Emby.Server.Implementations/Session/SessionManager.cs
/// 2161-2170, Jellyfin 12.4) hides it from them with r.TranscodingInfo.HardwareAccelerationType = none on the live
/// session's TranscodingInfo, which ToSessionInfoDto (1275) hands on as the same object. So the dashboard, an
/// administrator's own GET /Sessions and plugins reading ISessionManager.Sessions (Server Control Interface's Sessions
/// page) show none until the transcode's next progress report brings a new TranscodingInfo (TranscodeManager.cs 351):
/// a few seconds, or for good once the transcode is throttled or done. GetSessions has no other caller.
/// Here, an MVC action filter on that endpoint alone (SessionController.GetSessions, put there by <see cref="Register"/>): for a user who isn't an administrator
/// (administrators and API keys carry the Administrator role, and Jellyfin leaves their listings alone), every live
/// TranscodingInfo whose type isn't none is noted before the action; after it, the answer's entries holding a noted
/// one get a copy of it as Jellyfin left it (none, as Jellyfin means them to see), and once the last listing in flight
/// is past that, the noted type is put back on those same objects where it is none, before any answer is written.
/// Nothing else sets a noted one to none: a new type comes with a new object. While GetSessions runs, other readers can
/// still see none.
/// Checking: a plain listing (no deviceId, controllableByUserId or activeWithinSeconds, so all the user's own sessions
/// are in it) with a transcode of theirs whose type isn't none: none after the action is the bug (and it is put back, as
/// always); the same object with its type kept is a clean pass. Watching (off): the bug brings the fix back on, and the type is put back.
/// Both recorded with the device from the listing's sign-in, as a device's report would be. Stepped in counts a device's
/// listings that cleared a type, once a minute: jellyfin-web asks again each time its cast menu opens.
/// </summary>
public sealed class SessionsHardwareFilter : IAsyncActionFilter
{
    public const string FixId = "sessions-hardware";

    // Jellyfin.Api's UserRoles.Administrator, the role its authentication gives administrators and API keys.
    private const string Administrator = "Administrator";

    // Stepped in: a device's listings count once in this long (its cast menu opened again and again).
    private static readonly TimeSpan CountEvery = TimeSpan.FromMinutes(1);

    // What a copy of a TranscodingInfo takes: every public property it can read and write (strings, enums, numbers).
    private static readonly PropertyInfo[] Copied = typeof(TranscodingInfo).GetProperties(BindingFlags.Public | BindingFlags.Instance)
        .Where(p => p.CanRead && p.CanWrite && p.GetIndexParameters().Length == 0).ToArray();

    private readonly ILogger<SessionsHardwareFilter> _logger;
    private readonly object _lock = new();

    // Every live TranscodingInfo noted by the listings in flight, with its type as it was before the first of them.
    private readonly Dictionary<TranscodingInfo, HardwareAccelerationType> _noted = new(ReferenceEqualityComparer.Instance); // under _lock
    private int _listings; // under _lock: listings in flight

    public SessionsHardwareFilter(ILogger<SessionsHardwareFilter> logger)
    {
        _logger = logger;
    }

    /// <summary>Puts the filter on Jellyfin's GetSessions alone, so other actions don't pay for it.</summary>
    /// <param name="options">The MVC options, as the plugin's services configure them.</param>
    public static void Register(MvcOptions options) => options.Conventions.Add(new OnAction(typeof(SessionsHardwareFilter), "Session", "GetSessions"));

    public Task OnActionExecutionAsync(ActionExecutingContext context, ActionExecutionDelegate next)
    {
        return Plugin.Config.FixSessionsHardware
            && !context.HttpContext.User.IsInRole(Administrator)
            ? Listing(context, next)
            : next();
    }

    private static TranscodingInfo Copy(TranscodingInfo from)
    {
        var to = new TranscodingInfo();
        foreach (var p in Copied)
        {
            p.SetValue(to, p.GetValue(from));
        }

        return to;
    }

    private async Task Listing(ActionExecutingContext context, ActionExecutionDelegate next)
    {
        if (FixRetirement.ModeNow(FixId) is not { } mode || context.HttpContext.RequestServices.GetService<ISessionManager>() is not { } sessions)
        {
            await next().ConfigureAwait(false); // retired
            return;
        }

        List<Noted> mine;
        try
        {
            mine = Note(sessions);
        }
        catch (Exception ex)
        {
            // The listing goes on as Jellyfin answers it.
            _logger.LogError(ex, "Web Client Fixes: could not note the sessions' hardware acceleration before listing them");
            await next().ConfigureAwait(false);
            return;
        }

        ActionExecutedContext? done = null;
        try
        {
            done = await next().ConfigureAwait(false);
        }
        finally
        {
            Answered(context.HttpContext, done, mine, mode);
        }
    }

    // Before the action: every live transcode with a type (one a listing in flight cleared already stays noted as it was).
    private List<Noted> Note(ISessionManager sessions)
    {
        lock (_lock)
        {
            var mine = new List<Noted>();
            foreach (var session in sessions.Sessions)
            {
                if (session.TranscodingInfo is { HardwareAccelerationType: { } type } info && type != HardwareAccelerationType.none)
                {
                    _noted.TryAdd(info, type);
                    mine.Add(new Noted(session, info));
                }
            }

            _listings++;
            return mine;
        }
    }

    // After the action: the answer given copies, what it did to the user's own transcodes, then, after the last listing
    // in flight, every noted type put back. Should the copies fail, nothing is put back: the answer holds the live objects.
    private void Answered(HttpContext http, ActionExecutedContext? done, List<Noted> mine, FixMode mode)
    {
        var copied = false;
        int cleared = 0, kept = 0;
        try
        {
            lock (_lock)
            {
                if (done?.Result is ObjectResult { Value: IEnumerable<SessionInfoDto> answer })
                {
                    foreach (var dto in answer)
                    {
                        if (dto.TranscodingInfo is { } info && _noted.ContainsKey(info))
                        {
                            dto.TranscodingInfo = Copy(info);
                        }
                    }
                }

                copied = true;

                // A clean pass needs every session of the user's in the listing: no filter by device, by who may control
                // it or by activity (a paused transcode can be left out, and so left alone).
                var query = http.Request.Query;
                var known = Guid.TryParse(http.User.FindFirstValue(Claims.UserId), out var userId) && userId != Guid.Empty;
                var plain = known && !query.ContainsKey("deviceId") && !query.ContainsKey("controllableByUserId") && !query.ContainsKey("activeWithinSeconds");
                foreach (var n in mine)
                {
                    if (n.Info.HardwareAccelerationType == HardwareAccelerationType.none)
                    {
                        // Only a listing sets a noted one to none: other users' too, for a user who may control theirs.
                        cleared++;
                    }
                    else if (plain && (n.Session.UserId.Equals(Guid.Empty) || n.Session.ContainsUser(userId)) && ReferenceEquals(n.Session.TranscodingInfo, n.Info))
                    {
                        kept++; // the user's own, the same object Jellyfin listed, left as it was
                    }
                }
            }

            Report(http, mode, cleared, kept);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not look at a listing of the sessions");
        }
        finally
        {
            PutBack(copied);
        }
    }

    private void PutBack(bool copied)
    {
        lock (_lock)
        {
            if (--_listings > 0)
            {
                return; // another listing's answer isn't copied yet: it puts them back
            }

            if (copied)
            {
                foreach (var (info, type) in _noted)
                {
                    if (info.HardwareAccelerationType == HardwareAccelerationType.none)
                    {
                        info.HardwareAccelerationType = type;
                    }
                }
            }

            _noted.Clear();
        }
    }

    private static void Report(HttpContext http, FixMode mode, int cleared, int kept)
    {
        if (cleared == 0)
        {
            if (kept > 0 && mode == FixMode.Checking)
            {
                FixRetirement.Current?.Record(FixId, CheckResult.Clean, http.User.FindFirstValue(Claims.DeviceId), http.User.FindFirstValue(Claims.Device), "Jellyfin kept a transcode's hardware acceleration as a user who isn't an administrator listed sessions");
            }

            return;
        }

        var user = http.User;
        var deviceId = user.FindFirstValue(Claims.DeviceId);
        var device = user.FindFirstValue(Claims.Device);
        if (mode != FixMode.Active)
        {
            // Watching, this brings the fix back on; the type is put back either way.
            FixRetirement.Current?.Record(FixId, CheckResult.Bug, deviceId, device, "listing sessions as a user who isn't an administrator set a transcode's hardware acceleration to none for everyone");
        }

        var now = (http.RequestServices.GetService<TimeProvider>() ?? TimeProvider.System).GetUtcNow().UtcDateTime;
        var what = cleared == 1 ? "a transcode's hardware acceleration" : $"the hardware acceleration of {cleared} transcodes";
        http.RequestServices.GetService<FixLog>()?.RecordSpaced(FixId, deviceId, device, user.FindFirstValue(Claims.Client), $"put back {what}, which listing sessions had set to none for everyone", CountEvery, now);
    }

    // A live transcode a listing noted: its session and its TranscodingInfo.
    private sealed record Noted(SessionInfo Session, TranscodingInfo Info);
}
