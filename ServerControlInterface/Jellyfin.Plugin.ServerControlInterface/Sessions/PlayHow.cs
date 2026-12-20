namespace Jellyfin.Plugin.ServerControlInterface.Sessions;

/// <summary>How a session plays its item. Sent by name (Jellyfin's API writes enums as strings: JsonDefaults in 12.4).</summary>
public enum PlayHow
{
    DirectPlay,
    DirectStream,

    /// <summary>Repackaged, nothing converted.</summary>
    Remux,

    /// <summary>Only the audio converted.</summary>
    AudioTranscode,

    /// <summary>The video converted.</summary>
    Transcode
}
