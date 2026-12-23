using System;

namespace Jellyfin.Plugin.DogEar.Api;

public sealed class LocateDto
{
    public Guid LibraryId { get; set; }

    public Guid? BookId { get; set; }

    public string? Author { get; set; }

    public string? Series { get; set; }
}
