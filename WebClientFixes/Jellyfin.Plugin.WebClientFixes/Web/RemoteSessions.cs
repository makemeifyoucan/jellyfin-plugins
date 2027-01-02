using System;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Data;
using Jellyfin.Database.Implementations.Enums;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using MediaBrowser.Controller.Net;
using MediaBrowser.Controller.Net.WebSocketMessages;
using MediaBrowser.Model.Dto;
using MediaBrowser.Model.Session;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// remote-sessions, on the server alone (jellyfin #18286). A user who isn't an administrator but may control other
/// users' devices ("Allow remote control of other users") picks one in the cast menu and plays something: it plays
/// there, but the remote control is gone within seconds, and Pause, Next or the volume act on nothing. The menu's list
/// (SessionManager.GetSessions, Jellyfin 12.4, 2117-2153) holds every session the user may control; the messages that
/// keep it up to date (SessionInfoWebSocketListener.GetDataToSendForConnection, 62-76) only the user's own, and
/// jellyfin-web lets go of a device that isn't in one (sessionPlayer/plugin.js v12.4 175-179). The same for a device
/// nobody is signed in on ("Allow remote control of shared devices").
/// Here the sessions Jellyfin's list would hold, and the message leaves out, are added to each Sessions message as it is
/// sent to such a user: <see cref="RemoteSessionsListener"/> stands before Jellyfin's listener, which does all else, and
/// hands it each such connection as a <see cref="RemoteSessionsConnection"/>, whose messages pass through here. Both are
/// made as the server starts (DispatchProxy) and pass every other call on. A class written out here for an interface
/// Jellyfin later adds a member to would turn the whole plugin off (PluginManager.cs v12.4 166-176).
/// GetSessions itself isn't asked: it sets the live transcodes' hardware acceleration to none for everyone
/// (sessions-hardware). A session added here has it as none on a copy, as in that list.
/// Checking: a message to such a user, with sessions of others they may control: one left out is the bug (and it is added, as
/// always), none left out a clean pass. Watching (off), the bug brings the fix back on. Each is recorded once a connection.
/// </summary>
public static class RemoteSessions
{
    public const string FixId = "remote-sessions";

    // Jellyfin's listener, in an assembly plugins can't be built against (Jellyfin.Api).
    private const string Listener = "SessionInfoWebSocketListener";

    /// <summary>Puts a <see cref="RemoteSessionsListener"/> before Jellyfin's own listener, registered before the plugins' services.</summary>
    /// <param name="services">The server's services.</param>
    public static void Register(IServiceCollection services)
    {
        for (var i = 0; i < services.Count; i++)
        {
            if (services[i] is { IsKeyedService: false, ImplementationType: { Name: Listener } type } own && own.ServiceType == typeof(IWebSocketListener))
            {
                services[i] = new ServiceDescriptor(typeof(IWebSocketListener), sp => Before((IWebSocketListener)ActivatorUtilities.CreateInstance(sp, type), sp), own.Lifetime);
            }
        }
    }

    // Should it fail (a service a later Jellyfin has changed), Jellyfin's own listener: failing here would end every web
    // socket on the server.
    private static IWebSocketListener Before(IWebSocketListener own, IServiceProvider services)
    {
        try
        {
            return RemoteSessionsListener.Before(own, ActivatorUtilities.CreateInstance<ControllableSessions>(services));
        }
        catch (Exception ex)
        {
            services.GetRequiredService<ILogger<PluginServiceRegistrator>>().LogError(ex, "Web Client Fixes: remote-sessions can't work with this Jellyfin");
            return own;
        }
    }
}

/// <summary>Jellyfin's Sessions listener, given each connection of a user who isn't an administrator as a <see cref="RemoteSessionsConnection"/>.</summary>
public class RemoteSessionsListener : DispatchProxy, IAsyncDisposable
{
    // One each: Jellyfin's listener finds the connection to stop sending to by reference.
    private readonly ConditionalWeakTable<IWebSocketConnection, IWebSocketConnection> _connections = new();

    // Set as it is made (Before): a DispatchProxy's constructor takes nothing.
    private IWebSocketListener _own = null!;
    private ControllableSessions _sessions = null!;

    public static IWebSocketListener Before(IWebSocketListener own, ControllableSessions sessions)
    {
        var made = Create<IWebSocketListener, RemoteSessionsListener>();
        var listener = (RemoteSessionsListener)made;
        listener._own = own;
        listener._sessions = sessions;
        return made;
    }

    public async ValueTask DisposeAsync()
    {
        GC.SuppressFinalize(this);
        if (_own is IAsyncDisposable own)
        {
            await own.DisposeAsync().ConfigureAwait(false);
        }
    }

    protected override object? Invoke(MethodInfo? targetMethod, object?[]? args)
    {
        // An administrator's messages hold every session, by the user the connection was made with (as Jellyfin's listener looks).
        if (args is [WebSocketMessageInfo { MessageType: SessionMessageType.SessionsStart or SessionMessageType.SessionsStop, Connection: { AuthorizationInfo: { User: { } user, IsApiKey: false } } connection } message]
            && !user.HasPermission(PermissionKind.IsAdministrator))
        {
            // Another message: Jellyfin hands this one to its other listeners too.
            args =
            [
                new WebSocketMessageInfo
                {
                    MessageType = message.MessageType,
                    ServerId = message.ServerId,
                    Data = message.Data,
                    Connection = _connections.GetValue(connection, c => RemoteSessionsConnection.Before(c, _sessions))
                }
            ];
            if (message.MessageType == SessionMessageType.SessionsStart && Plugin.Config is { UseFixes: true, FixRemoteSessions: true })
            {
                return Start(message.Connection.AuthorizationInfo, (WebSocketMessageInfo)args[0]!);
            }
        }

        return targetMethod!.Invoke(_own, BindingFlags.DoNotWrapExceptions, null, args, null); // an interface's call always names its method
    }

    // A remote control begins: one message without the device would end it, so the user is read before the first. Only
    // this connection waits, and its next message (a Stop) comes after (WebSocketConnection.cs v12.4 244).
    private async Task Start(AuthorizationInfo by, WebSocketMessageInfo message)
    {
        await _sessions.ReadNow(by).ConfigureAwait(false);
        await _own.ProcessMessageAsync(message).ConfigureAwait(false);
    }
}

/// <summary>A connection as Jellyfin has it, but for the Sessions messages sent to it.</summary>
public class RemoteSessionsConnection : DispatchProxy
{
    // Set as it is made (Before).
    private IWebSocketConnection _own = null!;
    private ControllableSessions _sessions = null!;

    // Jellyfin's listener sends its messages one after another.
    private bool _failed;
    private bool _toldLeftOut;
    private bool _toldAllThere;

    public static IWebSocketConnection Before(IWebSocketConnection own, ControllableSessions sessions)
    {
        var made = Create<IWebSocketConnection, RemoteSessionsConnection>();
        var connection = (RemoteSessionsConnection)(object)made;
        connection._own = own;
        connection._sessions = sessions;
        return made;
    }

    protected override object? Invoke(MethodInfo? targetMethod, object?[]? args)
    {
        if (args is [OutboundWebSocketMessage<IEnumerable<SessionInfoDto>> { MessageType: SessionMessageType.Sessions, Data: { } listed } message, CancellationToken])
        {
            args[0] = new OutboundWebSocketMessage<IEnumerable<SessionInfoDto>> { MessageType = message.MessageType, ServerId = message.ServerId, MessageId = message.MessageId, Data = WithOthers(listed) };
        }

        return targetMethod!.Invoke(_own, BindingFlags.DoNotWrapExceptions, null, args, null); // as RemoteSessionsListener's
    }

    // Jellyfin's sessions for a user who isn't an administrator, with the others they may control.
    private IEnumerable<SessionInfoDto> WithOthers(IEnumerable<SessionInfoDto> listed)
    {
        if (!Plugin.Config.FixRemoteSessions || FixRetirement.ModeNow(RemoteSessions.FixId) is not { } mode || Others() is not { Count: > 0 } others)
        {
            return listed;
        }

        var all = listed.ToList();
        var ids = all.Select(s => s.Id).ToHashSet(StringComparer.Ordinal);
        var left = others.Where(s => !ids.Contains(s.Id)).ToList();
        all.AddRange(left);
        ref var told = ref left.Count > 0 ? ref _toldLeftOut : ref _toldAllThere;
        if (!told)
        {
            told = true;
            _sessions.Report(_own.AuthorizationInfo, mode, left.Count > 0);
        }

        return all;
    }

    private List<SessionInfoDto> Others()
    {
        try
        {
            return _sessions.Of(_own.AuthorizationInfo);
        }
        catch (Exception ex)
        {
            // Nothing in it reads the disk or waits: a Jellyfin it wasn't made for. Said once a connection.
            if (!_failed)
            {
                _failed = true;
                _sessions.Failed(ex, "work out the sessions a user may control");
            }

            return [];
        }
    }
}
