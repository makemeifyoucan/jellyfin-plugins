namespace Jellyfin.Plugin.DogEar.Api;

public sealed class BookmarkRequest
{
    public int FileIndex { get; set; }

    public long PositionTicks { get; set; }

    public string? Note { get; set; }
}
