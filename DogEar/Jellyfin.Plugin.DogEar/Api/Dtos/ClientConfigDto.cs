using System;

namespace Jellyfin.Plugin.DogEar.Api;

public sealed class ClientConfigDto
{
    public int SkipBackSeconds { get; set; }

    public int SkipForwardSeconds { get; set; }

    public int ResumeRewindSeconds { get; set; }

    /// <summary>Smart rewind's steps, as [from seconds away, seconds back] (see <see cref="Playback.SmartRewind.Steps"/>).</summary>
    public int[][] SmartRewindSteps { get; set; } = Array.Empty<int[]>();

    public int PreviousChapterThresholdSeconds { get; set; }

    public bool ShowHomeShelf { get; set; }

    public bool ShowDetailButtons { get; set; }

    public bool AlwaysShowNativeStopButton { get; set; }

    public int HomeShelfLimit { get; set; }

    /// <summary>Gets or sets the card size relative to Jellyfin's own (1 = the same).</summary>
    public double CardScale { get; set; } = 1;

    /// <summary>Gets or sets the text size relative to Jellyfin's own (1 = the same).</summary>
    public double TextScale { get; set; } = 1;

    /// <summary>Gets or sets the name of the audiobook library, when there is exactly one (for "Recently Added in …").</summary>
    public string? LibraryName { get; set; }

    public bool ShowRecentlyAddedShelf { get; set; }

    public bool ShowListenAgainShelf { get; set; }

    public bool ShowNewInSeriesShelf { get; set; }

    public bool SmartRewind { get; set; }

    public bool SkipCredits { get; set; }

    public bool AutoPlayNextInSeries { get; set; }

    public int AutoPlayCountdownSeconds { get; set; }

    public bool EnableVoiceBoost { get; set; }

    public bool NowPlayingBarChapters { get; set; }

    public bool HideNativeContinueListening { get; set; }

    public bool OpenLibrariesInBrowser { get; set; }

    public Guid[] LibraryIds { get; set; } = Array.Empty<Guid>();

    public bool IsAdmin { get; set; }

    public string Version { get; set; } = string.Empty;
}
