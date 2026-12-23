using System;

namespace Jellyfin.Plugin.DogEar.Api;

public sealed class BookmarkDto
{
    public string Id { get; set; } = string.Empty;

    public int FileIndex { get; set; }

    public long PositionTicks { get; set; }

    public long BookPositionTicks { get; set; }

    public string Note { get; set; } = string.Empty;

    public DateTime CreatedUtc { get; set; }
}
