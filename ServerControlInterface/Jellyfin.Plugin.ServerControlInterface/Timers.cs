using System;
using System.Threading;

namespace Jellyfin.Plugin.ServerControlInterface;

/// <summary>The services' timers (restart, maintenance mode, health alerts).</summary>
public static class Timers
{
    /// <summary>Stops a timer. A tick queued as the server shuts down can find it disposed: it is stopped then anyway.</summary>
    public static void Stop(Timer? timer)
    {
        try
        {
            timer?.Change(Timeout.Infinite, Timeout.Infinite);
        }
        catch (ObjectDisposedException)
        {
        }
    }
}
