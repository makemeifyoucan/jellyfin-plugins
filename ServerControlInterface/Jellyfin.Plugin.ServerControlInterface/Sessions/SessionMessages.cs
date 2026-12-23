using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Session;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.ServerControlInterface.Sessions;

/// <summary>A message on a session's screen, as every part of the plugin sends one.</summary>
public static class SessionMessages
{
    /// <summary>
    /// The sessions in use, as Jellyfin has it, less one whose connection is being disposed of: asked then, its controller
    /// throws (WebSocketController.cs:43 in 12.4), and nobody else would be listed or told.
    /// </summary>
    public static List<SessionInfo> Active(ISessionManager sessions) => sessions.Sessions.Where(IsActive).ToList();

    /// <summary>
    /// Whether a session has a connection open to take a message or a command: with none, Jellyfin sends it nowhere and says
    /// nothing (its SessionManager.cs:1325-1334 in 12.4).
    /// </summary>
    public static bool CanReach(SessionInfo session) => Ask(() => session.SessionControllers.Any(c => c.IsSessionActive));

    /// <summary>Whether a session takes commands (Stop, Pause).</summary>
    public static bool TakesCommands(SessionInfo session) => Ask(() => session.SupportsRemoteControl);

    private static bool IsActive(SessionInfo session) => Ask(() => session.IsActive);

    // False for a session whose connection is being disposed of (Active).
    private static bool Ask(Func<bool> asked)
    {
        try
        {
            return asked();
        }
        catch (ObjectDisposedException)
        {
            return false;
        }
    }

    /// <summary>
    /// Shows a message on a session's screen, from no controlling session (Jellyfin's ISessionManager is
    /// <c>#nullable disable</c>, so null needs no <c>!</c>). False when it couldn't: a client with no connection open to
    /// take one (<see cref="CanReach"/>), or one that has just gone, misses it, and the caller goes on with the others.
    /// Never with a request's token: closing the page that asked would cancel it, and every session after it would be
    /// skipped.
    /// </summary>
    public static async Task<bool> SendAsync(ISessionManager sessions, SessionInfo session, string header, string text, int timeoutMs, ILogger logger)
    {
        try
        {
            if (!CanReach(session))
            {
                logger.LogDebug("Server Control Interface: {Device} has no connection open to show the {Header} message", session.DeviceName, header);
                return false;
            }

            await sessions.SendMessageCommand(null, session.Id, new MessageCommand { Header = header, Text = text, TimeoutMs = timeoutMs }, CancellationToken.None).ConfigureAwait(false);
            return true;
        }
        catch (Exception ex)
        {
            logger.LogDebug(ex, "Server Control Interface: couldn't show the {Header} message on {Device}", header, session.DeviceName);
            return false;
        }
    }
}
