namespace Jellyfin.Plugin.DogEar.Api;

/// <summary>
/// A user's speed and voice boost for a book, kept on the server so every device plays it the same way. Null: not set
/// (the player then uses <see cref="DefaultSpeed"/>).
/// </summary>
public sealed class BookSettingsDto
{
    public double? Speed { get; set; }

    /// <summary>Gets or sets the user's speed for books without their own.</summary>
    public double? DefaultSpeed { get; set; }

    public bool? Boost { get; set; }

    /// <summary>Gets or sets the user's last sleep timer (any book): minutes, or "chapter".</summary>
    public string? SleepTimer { get; set; }

    /// <summary>Gets or sets the hour from which starting a book also starts that timer, until 6:00 (null: off).</summary>
    public int? BedtimeHour { get; set; }
}
