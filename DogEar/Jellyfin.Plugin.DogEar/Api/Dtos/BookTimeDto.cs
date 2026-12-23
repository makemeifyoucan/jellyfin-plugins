namespace Jellyfin.Plugin.DogEar.Api;

public sealed class BookTimeDto
{
    public BookSummaryDto Book { get; set; } = new();

    public long Seconds { get; set; }
}
