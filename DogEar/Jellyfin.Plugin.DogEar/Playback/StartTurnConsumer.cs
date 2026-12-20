using System;
using System.Threading.Tasks;
using MediaBrowser.Controller.Events;
using MediaBrowser.Controller.Library;
using Microsoft.AspNetCore.Http;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// Gives each start event its number (DeviceTurns), where PlaybackMonitor reads it: Jellyfin awaits its consumers inside
/// the start's request, with the args object it then raises its event with (SessionManager.cs 12.4 lines 802-834). A
/// start the filter numbered keeps that number; any other (no request, as a plugin's own call; a request the filter
/// couldn't number; no accessor) takes the next one now, under its session's key.
/// </summary>
public sealed class StartTurnConsumer : IEventConsumer<PlaybackStartEventArgs>
{
    private readonly DeviceTurns _turns;
    private readonly IHttpContextAccessor? _accessor;

    // The accessor is optional: Jellyfin builds its consumers outside its try/catch (EventManager.cs 12.4 line 52), so a
    // service it lacks would fail every start. Jellyfin registers it (Startup.cs line 67).
    public StartTurnConsumer(DeviceTurns turns, IHttpContextAccessor? accessor = null)
    {
        _turns = turns;
        _accessor = accessor;
    }

    public Task OnEvent(PlaybackStartEventArgs eventArgs)
    {
        var config = Plugin.Config;
        if ((!config.AutoResumeSingleFile && !config.AutoResumeMultiFile) || Plugin.StandsAside)
        {
            return Task.CompletedTask;
        }

        if (_accessor?.HttpContext?.Items.TryGetValue(DeviceTurnsFilter.ItemsKey, out var numbered) == true && numbered is Turn turn)
        {
            _turns.Tie(eventArgs, turn);
        }
        else if (eventArgs.Session is { } session && session.UserId != Guid.Empty)
        {
            _turns.Tie(eventArgs, _turns.Alone(DeviceTurns.KeyOf(session.Client, session.DeviceId, session.UserId)));
        }

        return Task.CompletedTask;
    }
}
