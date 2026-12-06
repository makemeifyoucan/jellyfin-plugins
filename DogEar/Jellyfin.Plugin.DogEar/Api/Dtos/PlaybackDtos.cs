using System;

namespace Jellyfin.Plugin.DogEar.Api;

#pragma warning disable CA2227, CA1002 // DTOs

public sealed class PlayPlanDto
{
    public Guid BookId { get; set; }

    public Guid[] ItemIds { get; set; } = Array.Empty<Guid>();

    public int StartIndex { get; set; }

    public long StartPositionTicks { get; set; }

    /// <summary>Gets or sets a value indicating whether the server already sent the play command to the caller's session.</summary>
    public bool Sent { get; set; }

    public string? Error { get; set; }
}

public sealed class DiagnosticsRequest
{
    public string? Reason { get; set; }

    public string? UserAgent { get; set; }

    public string[]? Events { get; set; }
}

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

public sealed class ControlRequest
{
    /// <summary>Gets or sets one of: Seek, Stop, Pause, Unpause, PlayPause, NextTrack, PreviousTrack.</summary>
    public string Command { get; set; } = string.Empty;

    public long? PositionTicks { get; set; }
}

/// <summary>Changes to a book's settings; what is left out (null) stays as it is.</summary>
public sealed class BookSettingsRequest
{
    public double? Speed { get; set; }

    public double? DefaultSpeed { get; set; }

    public bool? Boost { get; set; }

    /// <summary>Gets or sets the sleep timer picked (the user's, for every book): minutes, or "chapter".</summary>
    public string? SleepTimer { get; set; }

    /// <summary>Gets or sets the bedtime hour (0 to 23), or -1 to turn bedtime off.</summary>
    public int? BedtimeHour { get; set; }
}

public sealed class BookmarkRequest
{
    public int FileIndex { get; set; }

    public long PositionTicks { get; set; }

    public string? Note { get; set; }
}

public sealed class PositionRequest
{
    public long BookPositionTicks { get; set; }
}
