using System;
using System.Security.Claims;
using System.Threading.Tasks;
using MediaBrowser.Controller.Events;
using MediaBrowser.Controller.Library;
using Microsoft.AspNetCore.Http;

namespace Jellyfin.Plugin.ServerControlInterface.Maintenance;

/// <summary>
/// Tells maintenance mode which sign-in each session plays with. Jellyfin's session doesn't hold its token, only the client,
/// device and user that a request names, so it is read where Jellyfin is told of the playback: each report (a start, and
/// progress every few seconds) comes with the token of the sign-in that plays. A Chromecast's too: it reports as a device
/// of its own, with the token of the phone or browser that spoke to it last (jellyfin-chromecast's maincontroller.ts:311),
/// so a session can have several for one item. Noted with maintenance mode off as well, so that turning it on finds them, and
/// forgotten as the playback ends.
/// </summary>
public sealed class PlayingSignIns : IEventConsumer<PlaybackStartEventArgs>, IEventConsumer<PlaybackProgressEventArgs>, IEventConsumer<PlaybackStopEventArgs>
{
    private readonly MaintenanceService _maintenance;
    private readonly IHttpContextAccessor _requests;

    public PlayingSignIns(MaintenanceService maintenance, IHttpContextAccessor requests)
    {
        _maintenance = maintenance;
        _requests = requests;
    }

    public Task OnEvent(PlaybackStartEventArgs eventArgs) => NoteAsync(eventArgs);

    public Task OnEvent(PlaybackProgressEventArgs eventArgs) => NoteAsync(eventArgs);

    public Task OnEvent(PlaybackStopEventArgs eventArgs)
    {
        if (eventArgs.Session is { } session)
        {
            _maintenance.ForgetSignIns(session);
        }

        return Task.CompletedTask;
    }

    // Jellyfin's events are raised while it handles the report's request (12.4's SessionManager.cs, OnPlaybackStart and
    // OnPlaybackProgress). Between reports it raises progress of its own (IsAutomated), which no request asked for.
    private Task NoteAsync(PlaybackProgressEventArgs report)
    {
        if (Plugin.StandsAside || report.IsAutomated || report.Session is not { } session || _requests.HttpContext?.User is not { } who)
        {
            return Task.CompletedTask;
        }

        // The session's own report: by what Jellyfin finds the session by (RequestHelpers.GetSession), not one that other
        // code made for this session while it handled someone else's request.
        if (Of(who, "Token") is { Length: > 0 } token && Guid.TryParse(Of(who, "UserId"), out var userId)
            && userId == session.UserId && Of(who, "DeviceId") == session.DeviceId && Of(who, "Client") == session.Client)
        {
            _maintenance.NoteSignIn(session, token, report.PlaySessionId);
        }

        return Task.CompletedTask;
    }

    // What Jellyfin's authentication noted of the request (12.4's CustomAuthenticationHandler.cs:60-71; the names are in its
    // InternalClaimTypes, which no package has). Asking IAuthorizationContext would look the sign-in up once more.
    private static string? Of(ClaimsPrincipal who, string what) => who.FindFirst("Jellyfin-" + what)?.Value;
}
