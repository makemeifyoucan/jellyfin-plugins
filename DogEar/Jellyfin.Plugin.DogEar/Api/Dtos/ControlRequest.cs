namespace Jellyfin.Plugin.DogEar.Api;

public sealed class ControlRequest
{
    /// <summary>Gets or sets one of: Seek, Stop, Pause, Unpause, PlayPause, NextTrack, PreviousTrack.</summary>
    public string Command { get; set; } = string.Empty;

    public long? PositionTicks { get; set; }
}
