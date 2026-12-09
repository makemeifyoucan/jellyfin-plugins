using System;
using System.Collections.Generic;
using System.Security.Claims;
using System.Threading.Tasks;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.Session;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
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
/// Here each GET /Sessions notes every live TranscodingInfo whose type isn't none before Jellyfin answers it, and once
/// the last listing in flight has answered (its answer written: a user who isn't an administrator still gets none, as
/// Jellyfin means), puts the noted type back on those same objects where it is none. Nothing else sets a noted one to
/// none: a new type comes with a new object. While a listing is in flight (a few ms), other readers can still see none.
/// The switch is read on every request; while it is on, a request costs a look at its method and path.
/// Checking: a plain listing (no deviceId or controllableByUserId, so all the user's own sessions are in it) by a user
/// who isn't an administrator, with a transcode of theirs whose type isn't none: none after it is the bug (and it is
/// put back, as always); the type kept is a clean pass. Watching (off): the bug brings the fix back on, and the type is
/// put back. Both recorded with the device from the listing's sign-in, as a device's report would be. Stepped in counts
/// a device's listings that cleared a type, once a minute: jellyfin-web asks again each time its cast menu opens.
/// </summary>
public sealed class SessionsHardwareStartupFilter : IStartupFilter
{
    public const string FixId = "sessions-hardware";

    // Jellyfin.Api's UserRoles.Administrator, the role its authentication gives administrators and API keys.
    private const string Administrator = "Administrator";

    // Stepped in: a device's listings count once in this long (its cast menu opened again and again).
    private static readonly TimeSpan CountEvery = TimeSpan.FromMinutes(1);

    private readonly ILogger<SessionsHardwareStartupFilter> _logger;
    private readonly object _lock = new();

    // Every live TranscodingInfo noted by the listings in flight, with its type as it was before the first of them.
    private readonly Dictionary<TranscodingInfo, HardwareAccelerationType> _noted = new(ReferenceEqualityComparer.Instance); // under _lock
    private int _listings; // under _lock: listings in flight

    public SessionsHardwareStartupFilter(ILogger<SessionsHardwareStartupFilter> logger)
    {
        _logger = logger;
    }

    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next)
    {
        return app =>
        {
            app.Use(Watch);
            next(app);
        };
    }

    // Outside Jellyfin's base URL (a startup filter's middleware comes first), so the path ends with it rather than is it.
    private static bool IsListing(HttpRequest request)
    {
        if (!HttpMethods.IsGet(request.Method))
        {
            return false;
        }

        var path = request.Path.Value.AsSpan().TrimEnd('/');
        return path.EndsWith("/Sessions", StringComparison.OrdinalIgnoreCase);
    }

    private Task Watch(HttpContext context, RequestDelegate next)
    {
        return Plugin.Config.FixSessionsHardware && IsListing(context.Request) ? Listing(context, next) : next(context);
    }

    private async Task Listing(HttpContext context, RequestDelegate next)
    {
        var mode = FixRetirement.ModeNow(FixId);
        List<Noted>? mine = null;
        if (mode is not null && context.RequestServices.GetService<ISessionManager>() is { } sessions)
        {
            try
            {
                mine = Note(sessions);
            }
            catch (Exception ex)
            {
                // The listing goes on as Jellyfin answers it.
                _logger.LogError(ex, "Web Client Fixes: could not note the sessions' hardware acceleration before {Path}", context.Request.Path);
            }
        }

        try
        {
            await next(context).ConfigureAwait(false);
        }
        finally
        {
            if (mine is not null)
            {
                Answered(context, mine, mode!.Value);
            }
        }
    }

    // Before Jellyfin answers: every live transcode with a type, as the listings in flight first saw it (one of them may
    // have set it to none already).
    private List<Noted> Note(ISessionManager sessions)
    {
        lock (_lock)
        {
            var mine = new List<Noted>();
            foreach (var session in sessions.Sessions)
            {
                if (session.TranscodingInfo is not { } info)
                {
                    continue;
                }

                var had = info.HardwareAccelerationType;
                if (!_noted.TryGetValue(info, out var type))
                {
                    if (had is not { } now || now == HardwareAccelerationType.none)
                    {
                        continue;
                    }

                    type = now;
                }

                mine.Add(new Noted(session, info, type, had is { } h && h != HardwareAccelerationType.none));
            }

            foreach (var n in mine)
            {
                _noted.TryAdd(n.Info, n.Type);
            }

            _listings++;
            return mine;
        }
    }

    // Once Jellyfin has answered: what this listing did to the user's own transcodes, then, after the last listing in
    // flight, every noted type put back.
    private void Answered(HttpContext context, List<Noted> mine, FixMode mode)
    {
        int cleared = 0, kept = 0;
        try
        {
            var user = context.User;
            var plain = !context.Request.Query.ContainsKey("deviceId") && !context.Request.Query.ContainsKey("controllableByUserId");
            if (Guid.TryParse(user.FindFirstValue(Claims.UserId), out var userId) && userId != Guid.Empty && !user.IsInRole(Administrator))
            {
                lock (_lock)
                {
                    foreach (var n in mine)
                    {
                        if (!n.WasSet || !(n.Session.UserId.Equals(Guid.Empty) || n.Session.ContainsUser(userId)))
                        {
                            continue;
                        }

                        if (n.Info.HardwareAccelerationType == HardwareAccelerationType.none)
                        {
                            cleared++;
                        }
                        else if (plain && ReferenceEquals(n.Session.TranscodingInfo, n.Info))
                        {
                            kept++; // the same object Jellyfin listed, left as it was
                        }
                    }
                }
            }

            Report(context, mode, cleared, kept);
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not look at a listing of the sessions ({Path})", context.Request.Path);
        }
        finally
        {
            PutBack();
        }
    }

    private void PutBack()
    {
        lock (_lock)
        {
            if (--_listings > 0)
            {
                return; // another listing's answer may still be written: it puts them back
            }

            foreach (var (info, type) in _noted)
            {
                if (info.HardwareAccelerationType == HardwareAccelerationType.none)
                {
                    info.HardwareAccelerationType = type;
                }
            }

            _noted.Clear();
        }
    }

    private static void Report(HttpContext context, FixMode mode, int cleared, int kept)
    {
        if (cleared == 0 && kept == 0)
        {
            return;
        }

        var user = context.User;
        var deviceId = user.FindFirstValue(Claims.DeviceId);
        var device = user.FindFirstValue(Claims.Device);
        if (cleared == 0)
        {
            if (mode == FixMode.Checking)
            {
                FixRetirement.Current?.Record(FixId, CheckResult.Clean, deviceId, device, "Jellyfin kept a transcode's hardware acceleration as a user who isn't an administrator listed sessions");
            }

            return;
        }

        if (mode != FixMode.Active)
        {
            // Watching, this brings the fix back on; the type is put back either way.
            FixRetirement.Current?.Record(FixId, CheckResult.Bug, deviceId, device, "listing sessions as a user who isn't an administrator set a transcode's hardware acceleration to none for everyone");
        }

        var now = (context.RequestServices.GetService<TimeProvider>() ?? TimeProvider.System).GetUtcNow().UtcDateTime;
        var what = cleared == 1 ? "a transcode's hardware acceleration" : $"the hardware acceleration of {cleared} transcodes";
        context.RequestServices.GetService<FixLog>()?.RecordSpaced(FixId, deviceId, device, user.FindFirstValue(Claims.Client), $"put back {what}, which listing sessions had set to none for everyone", CountEvery, now);
    }

    // A live transcode a listing noted: its session, its TranscodingInfo, the type to put back, and whether it had one
    // as this listing began (not cleared by another listing in flight).
    private sealed record Noted(SessionInfo Session, TranscodingInfo Info, HardwareAccelerationType Type, bool WasSet);
}
