namespace Jellyfin.Plugin.DogEar.Api;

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
