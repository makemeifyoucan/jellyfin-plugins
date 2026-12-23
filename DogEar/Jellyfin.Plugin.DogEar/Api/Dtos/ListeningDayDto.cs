namespace Jellyfin.Plugin.DogEar.Api;

public sealed class ListeningDayDto
{
    /// <summary>Gets or sets the day, yyyy-MM-dd.</summary>
    public string Date { get; set; } = string.Empty;

    public long Seconds { get; set; }
}
