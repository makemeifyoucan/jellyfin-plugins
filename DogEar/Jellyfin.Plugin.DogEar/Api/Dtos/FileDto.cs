using System;

namespace Jellyfin.Plugin.DogEar.Api;

public sealed class FileDto
{
    public int Index { get; set; }

    public Guid ItemId { get; set; }

    public string Name { get; set; } = string.Empty;

    public long RuntimeTicks { get; set; }

    public long BookStartTicks { get; set; }
}
