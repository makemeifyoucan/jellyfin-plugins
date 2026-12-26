using System;
using System.Collections.Generic;
using System.Linq;
using System.Net;
using System.Net.WebSockets;
using System.Runtime.CompilerServices;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Data;
using Jellyfin.Database.Implementations.Enums;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using MediaBrowser.Controller.Devices;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Net;
using MediaBrowser.Controller.Net.WebSocketMessages;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Dto;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.Session;
using Microsoft.AspNetCore.Http;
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
/// hands it each connection as a <see cref="RemoteSessionsConnection"/>, whose messages pass through here.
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

    /// <summary>Puts <see cref="RemoteSessionsListener"/> before Jellyfin's own listener, registered before the plugins' services.</summary>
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

    // A Jellyfin whose interfaces have more members than the classes here fails as they are made: its own listener then.
    private static IWebSocketListener Before(IWebSocketListener own, IServiceProvider services)
    {
        try
        {
            return Create(own, services);
        }
        catch (Exception ex)
        {
            services.GetRequiredService<ILogger<PluginServiceRegistrator>>().LogError(ex, "Web Client Fixes: remote-sessions can't work with this Jellyfin");
            return own;
        }
    }

    [MethodImpl(MethodImplOptions.NoInlining)] // so that failing to load is Before's to catch
    private static IWebSocketListener Create(IWebSocketListener own, IServiceProvider services)
    {
        RuntimeHelpers.RunClassConstructor(typeof(RemoteSessionsConnection).TypeHandle);
        return ActivatorUtilities.CreateInstance<RemoteSessionsListener>(services, own);
    }
}

/// <summary>Jellyfin's Sessions listener, given each signed-in user's connection as a <see cref="RemoteSessionsConnection"/>.</summary>
public sealed class RemoteSessionsListener : IWebSocketListener, IAsyncDisposable
{
    private readonly IWebSocketListener _own;
    private readonly ISessionManager _sessions;
    private readonly IUserManager _users;
    private readonly IDeviceManager _devices;
    private readonly FixLog _log;
    private readonly ILogger<RemoteSessionsListener> _logger;

    // One each: Jellyfin's listener finds the connection to stop sending to by reference.
    private readonly ConditionalWeakTable<IWebSocketConnection, RemoteSessionsConnection> _connections = new();

    public RemoteSessionsListener(IWebSocketListener own, ISessionManager sessions, IUserManager users, IDeviceManager devices, FixLog log, ILogger<RemoteSessionsListener> logger)
    {
        _own = own;
        _sessions = sessions;
        _users = users;
        _devices = devices;
        _log = log;
        _logger = logger;
    }

    public Task ProcessMessageAsync(WebSocketMessageInfo message)
    {
        if (message.MessageType is not (SessionMessageType.SessionsStart or SessionMessageType.SessionsStop)
            || message.Connection.AuthorizationInfo is not { User: not null, IsApiKey: false })
        {
            return _own.ProcessMessageAsync(message);
        }

        // Another message: Jellyfin hands this one to its other listeners too.
        return _own.ProcessMessageAsync(new WebSocketMessageInfo
        {
            MessageType = message.MessageType,
            ServerId = message.ServerId,
            Data = message.Data,
            Connection = _connections.GetValue(message.Connection, c => new RemoteSessionsConnection(c, this))
        });
    }

    public Task ProcessWebSocketConnectedAsync(IWebSocketConnection connection, HttpContext httpContext) => _own.ProcessWebSocketConnectedAsync(connection, httpContext);

    public async ValueTask DisposeAsync()
    {
        if (_own is IAsyncDisposable own)
        {
            await own.DisposeAsync().ConfigureAwait(false);
        }
    }

    /// <summary>The sessions of a Sessions message, with those its user may control; as they are when nothing is to be added.</summary>
    /// <param name="listed">The sessions Jellyfin sends.</param>
    /// <param name="to">The connection it sends them to.</param>
    /// <returns>The sessions to send.</returns>
    internal IEnumerable<SessionInfoDto> WithControllable(IEnumerable<SessionInfoDto> listed, RemoteSessionsConnection to)
    {
        if (!Plugin.Config.FixRemoteSessions || FixRetirement.ModeNow(RemoteSessions.FixId) is not { } mode)
        {
            return listed;
        }

        try
        {
            var others = Controllable(to.AuthorizationInfo.UserId);
            if (others.Count == 0)
            {
                return listed;
            }

            var all = listed.ToList();
            var ids = all.Select(s => s.Id).ToHashSet(StringComparer.Ordinal);
            var left = others.Where(s => !ids.Contains(s.Id)).ToList();
            all.AddRange(left.Select(Dto));
            Report(to, mode, left.Count);
            return all;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not add the sessions a user may control");
            return listed;
        }
    }

    // The sessions not the user's own that SessionManager.GetSessions lists as theirs to control (2117-2153). None for an
    // administrator: Jellyfin sends them all.
    private List<SessionInfo> Controllable(Guid userId)
    {
        if (_users.GetUserById(userId) is not { } user || user.HasPermission(PermissionKind.IsAdministrator))
        {
            return [];
        }

        var others = user.HasPermission(PermissionKind.EnableRemoteControlOfOtherUsers);
        var shared = user.HasPermission(PermissionKind.EnableSharedDeviceControl);
        return !others && !shared
            ? []
            : _sessions.Sessions.Where(s => s.SupportsRemoteControl
                && !s.ContainsUser(userId)
                && (s.UserId.Equals(Guid.Empty) ? shared : others)
                && (string.IsNullOrWhiteSpace(s.DeviceId) || _devices.CanAccessDevice(user, s.DeviceId))).ToList();
    }

    private SessionInfoDto Dto(SessionInfo session)
    {
        var dto = _sessions.ToSessionInfoDto(session);
        if (dto.TranscodingInfo is { } info)
        {
            dto.TranscodingInfo = SessionsHardwareFilter.Copy(info);
            dto.TranscodingInfo.HardwareAccelerationType = HardwareAccelerationType.none;
        }

        return dto;
    }

    private void Report(RemoteSessionsConnection to, FixMode mode, int left)
    {
        if (!to.First(left > 0))
        {
            return;
        }

        var by = to.AuthorizationInfo;
        if (left == 0)
        {
            if (mode == FixMode.Checking)
            {
                FixRetirement.Current?.Record(RemoteSessions.FixId, CheckResult.Clean, by.DeviceId, by.Device, "Jellyfin sent a user who isn't an administrator the sessions of others they may control");
            }

            return;
        }

        if (mode != FixMode.Active)
        {
            FixRetirement.Current?.Record(RemoteSessions.FixId, CheckResult.Bug, by.DeviceId, by.Device, "Jellyfin left sessions a user may control out of the ones it keeps their remote control up to date with");
        }

        _log.Record(RemoteSessions.FixId, by.Device, by.Client, "sent a user who isn't an administrator the sessions of others they may control, which Jellyfin had left out");
    }
}

/// <summary>A connection as Jellyfin has it, but for the Sessions messages sent to it (<see cref="RemoteSessionsListener.WithControllable"/>).</summary>
public sealed class RemoteSessionsConnection : IWebSocketConnection
{
    private readonly IWebSocketConnection _own;
    private readonly RemoteSessionsListener _listener;
    private int _reported; // 1: a message with nothing left out; 2: one with something

    public RemoteSessionsConnection(IWebSocketConnection own, RemoteSessionsListener listener)
    {
        _own = own;
        _listener = listener;
    }

    public event EventHandler<EventArgs>? Closed
    {
        add => _own.Closed += value;
        remove => _own.Closed -= value;
    }

    public DateTime LastActivityDate => _own.LastActivityDate;

    public DateTime LastKeepAliveDate
    {
        get => _own.LastKeepAliveDate;
        set => _own.LastKeepAliveDate = value;
    }

    public Func<WebSocketMessageInfo, Task>? OnReceive
    {
        get => _own.OnReceive;
        set => _own.OnReceive = value;
    }

    public WebSocketState State => _own.State;

    public AuthorizationInfo AuthorizationInfo => _own.AuthorizationInfo;

    public IPAddress? RemoteEndPoint => _own.RemoteEndPoint;

    public Task SendAsync(OutboundWebSocketMessage message, CancellationToken cancellationToken) => _own.SendAsync(message, cancellationToken);

    public Task SendAsync<T>(OutboundWebSocketMessage<T> message, CancellationToken cancellationToken) =>
        message is OutboundWebSocketMessage<IEnumerable<SessionInfoDto>> { MessageType: SessionMessageType.Sessions, Data: { } listed } sessions
            ? _own.SendAsync(
                new OutboundWebSocketMessage<IEnumerable<SessionInfoDto>>
                {
                    MessageType = sessions.MessageType,
                    ServerId = sessions.ServerId,
                    MessageId = sessions.MessageId,
                    Data = _listener.WithControllable(listed, this)
                },
                cancellationToken)
            : _own.SendAsync(message, cancellationToken);

    public Task ReceiveAsync(CancellationToken cancellationToken = default) => _own.ReceiveAsync(cancellationToken);

    public void ApplyRequestCulture() => _own.ApplyRequestCulture();

    public void Dispose() => _own.Dispose();

    public ValueTask DisposeAsync() => _own.DisposeAsync();

    /// <summary>Whether this is the connection's first message of its kind.</summary>
    /// <param name="leftOut">Whether Jellyfin left sessions out of it.</param>
    /// <returns>True once for each kind.</returns>
    internal bool First(bool leftOut)
    {
        var kind = leftOut ? 2 : 1;
        return (Interlocked.Or(ref _reported, kind) & kind) == 0;
    }
}
