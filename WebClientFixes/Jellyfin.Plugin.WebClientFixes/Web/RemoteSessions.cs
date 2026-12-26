using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Linq;
using System.Reflection;
using System.Runtime.CompilerServices;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Data;
using Jellyfin.Data.Events;
using Jellyfin.Database.Implementations.Entities;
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
                services[i] = new ServiceDescriptor(
                    typeof(IWebSocketListener),
                    sp => RemoteSessionsListener.Before((IWebSocketListener)ActivatorUtilities.CreateInstance(sp, type), ActivatorUtilities.CreateInstance<ControllableSessions>(sp)),
                    own.Lifetime);
            }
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
        _sessions.Dispose();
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
        }

        return targetMethod!.Invoke(_own, BindingFlags.DoNotWrapExceptions, null, args, null); // an interface's call always names its method
    }
}

/// <summary>A connection as Jellyfin has it, but for the Sessions messages sent to it.</summary>
public class RemoteSessionsConnection : DispatchProxy
{
    // Set as it is made (Before).
    private IWebSocketConnection _own = null!;
    private ControllableSessions _sessions = null!;
    private int _reported; // 1: a message with nothing left out; 2: one with something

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
            if (_sessions.With(listed, _own.AuthorizationInfo, First) is not { } all)
            {
                return Task.CompletedTask;
            }

            args[0] = new OutboundWebSocketMessage<IEnumerable<SessionInfoDto>> { MessageType = message.MessageType, ServerId = message.ServerId, MessageId = message.MessageId, Data = all };
        }

        return targetMethod!.Invoke(_own, BindingFlags.DoNotWrapExceptions, null, args, null); // as RemoteSessionsListener's
    }

    // Whether this is the connection's first message with sessions left out, or its first without.
    private bool First(bool leftOut)
    {
        var kind = leftOut ? 2 : 1;
        return (Interlocked.Or(ref _reported, kind) & kind) == 0;
    }
}

/// <summary>The sessions of others that a user may control, and the Sessions messages with them added.</summary>
public sealed class ControllableSessions : IDisposable
{
    private readonly ISessionManager _sessions;
    private readonly IUserManager _users;
    private readonly IDeviceManager _devices;
    private readonly FixLog _log;
    private readonly ILogger<ControllableSessions> _logger;

    // The users as they are now, a connection's own being from when it was made. GetUserById reads the database, and a
    // message goes out several times a second: read once, then as Jellyfin says a user's policy was saved.
    private readonly ConcurrentDictionary<Guid, User> _current = new();

    public ControllableSessions(ISessionManager sessions, IUserManager users, IDeviceManager devices, FixLog log, ILogger<ControllableSessions> logger)
    {
        _sessions = sessions;
        _users = users;
        _devices = devices;
        _log = log;
        _logger = logger;
        _users.OnUserUpdated += OnUserUpdated;
    }

    public void Dispose() => _users.OnUserUpdated -= OnUserUpdated;

    /// <summary>The sessions of a Sessions message, with those its user may control.</summary>
    /// <param name="listed">The sessions Jellyfin sends, to a user who isn't an administrator.</param>
    /// <param name="to">Whose connection it sends them to.</param>
    /// <param name="first">Whether the connection had none like it before, with sessions left out or without.</param>
    /// <returns>The sessions to send; null, should they fail to be worked out, for no message: one without the device being controlled would end the remote control, and the next comes within a second.</returns>
    public IEnumerable<SessionInfoDto>? With(IEnumerable<SessionInfoDto> listed, AuthorizationInfo to, Func<bool, bool> first)
    {
        if (!Plugin.Config.FixRemoteSessions || FixRetirement.ModeNow(RemoteSessions.FixId) is not { } mode)
        {
            return listed;
        }

        try
        {
            var others = Controllable(to.UserId);
            if (others.Count == 0)
            {
                return listed;
            }

            var all = listed.ToList();
            var ids = all.Select(s => s.Id).ToHashSet(StringComparer.Ordinal);
            var left = others.Where(s => !ids.Contains(s.Id)).ToList();
            all.AddRange(left.Select(Dto));
            if (first(left.Count > 0))
            {
                Report(to, mode, left.Count > 0);
            }

            return all;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not add the sessions a user may control");
            return null;
        }
    }

    private void OnUserUpdated(object? sender, GenericEventArgs<User> e) => _current[e.Argument.Id] = e.Argument;

    // The sessions not the user's own that SessionManager.GetSessions lists as theirs to control (2117-2153).
    private List<SessionInfo> Controllable(Guid userId)
    {
        if (!_current.TryGetValue(userId, out var user))
        {
            if (_users.GetUserById(userId) is not { } read)
            {
                return [];
            }

            user = _current.GetOrAdd(userId, read); // one saved meanwhile stays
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

    private void Report(AuthorizationInfo by, FixMode mode, bool leftOut)
    {
        if (leftOut)
        {
            if (mode != FixMode.Active)
            {
                FixRetirement.Current?.Record(RemoteSessions.FixId, CheckResult.Bug, by.DeviceId, by.Device, "Jellyfin left sessions a user may control out of the ones it keeps their remote control up to date with");
            }

            _log.Record(RemoteSessions.FixId, by.Device, by.Client, "sent a user who isn't an administrator the sessions of others they may control, which Jellyfin had left out");
        }
        else if (mode == FixMode.Checking)
        {
            FixRetirement.Current?.Record(RemoteSessions.FixId, CheckResult.Clean, by.DeviceId, by.Device, "Jellyfin sent a user who isn't an administrator the sessions of others they may control");
        }
    }
}
