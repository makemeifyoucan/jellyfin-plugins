using System;

namespace Jellyfin.Plugin.DogEar.Api;

public sealed class PersonDto
{
    /// <summary>Gets or sets the person's Jellyfin item, for its page and photo (empty when unknown).</summary>
    public Guid? Id { get; set; }

    public string Name { get; set; } = string.Empty;

    public string Role { get; set; } = string.Empty;

    /// <summary>Gets or sets the photo's cache tag; null when the person has no photo.</summary>
    public string? ImageTag { get; set; }
}
