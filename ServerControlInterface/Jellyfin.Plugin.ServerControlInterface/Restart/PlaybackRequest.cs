namespace Jellyfin.Plugin.ServerControlInterface.Restart;

/// <summary>What a request is to playback, for <see cref="PlaybackThroughRestart"/>.</summary>
public enum PlaybackRequest
{
    /// <summary>Not playback's.</summary>
    None,

    /// <summary>An item's stream, its parts or its subtitles.</summary>
    Stream,

    /// <summary>An item's own file: a download, or an e-book, comic or PDF opened in jellyfin-web.</summary>
    Download,

    /// <summary>How to play an item, asked before its stream, and again when one fails.</summary>
    Info
}
