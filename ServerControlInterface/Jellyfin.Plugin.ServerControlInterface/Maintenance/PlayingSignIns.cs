using System;
using System.Threading.Tasks;
using MediaBrowser.Controller.Events;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Net;
using Microsoft.AspNetCore.Http;

namespace Jellyfin.Plugin.ServerControlInterface.Maintenance;

/// <summary>
/// Tells maintenance mode which sign-in each session plays with. Jellyfin's session doesn't hold its token, only the client,
/// device and user that a request names, so it is read where Jellyfin is told of the playback: each report (a start, and
/// progress every few seconds) comes with the token of the sign-in that plays. A Chromecast's too: it reports as a device
/// of its own, with the token of the phone that started it (jellyfin-chromecast's jellyfinApi.ts, setServerInfo). Noted
/// with maintenance mode off as well, so that turning it on finds them: one lookup for each report.
/// </summary>
public sealed class PlayingSignIns : IEventConsumer<PlaybackStartEventArgs>, IEventConsumer<PlaybackProgressEventArgs>
{
    private readonly MaintenanceService _maintenance;
    private readonly IHttpContextAccessor _requests;
    private readonly IAuthorizationContext _auth;

    public PlayingSignIns(MaintenanceService maintenance, IHttpContextAccessor requests, IAuthorizationContext auth)
    {
        _maintenance = maintenance;
        _requests = requests;
        _auth = auth;
    }

    public Task OnEvent(PlaybackStartEventArgs eventArgs) => NoteAsync(eventArgs);

    public Task OnEvent(PlaybackProgressEventArgs eventArgs) => NoteAsync(eventArgs);

    // Jellyfin's events are raised while it handles the report's request (12.4's SessionManager.cs, OnPlaybackStart and
    // OnPlaybackProgress). Between reports it raises progress of its own (IsAutomated), which no request asked for.
    private async Task NoteAsync(PlaybackProgressEventArgs report)
    {
        if (report.IsAutomated || report.Session is not { } session || _requests.HttpContext is not { } request)
        {
            return;
        }

        var who = await _auth.GetAuthorizationInfo(request).ConfigureAwait(false);

        // The session's own report, as Jellyfin finds the session (RequestHelpers.GetSession): not one that other code
        // made for this session while it handled someone else's request.
        if (who.IsAuthenticated && who.Token is { Length: > 0 } token && who.UserId == session.UserId
            && string.Equals(who.DeviceId, session.DeviceId, StringComparison.Ordinal) && string.Equals(who.Client, session.Client, StringComparison.Ordinal))
        {
            _maintenance.NoteSignIn(session, token);
        }
    }
}
