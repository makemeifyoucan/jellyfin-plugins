namespace Jellyfin.Plugin.DogEar.Api;

public sealed class CombineRequest
{
    /// <summary>Gets or sets a value indicating whether the files become one (the default), or each is converted on its own.</summary>
    public bool OneFile { get; set; } = true;

    /// <summary>Gets or sets the format: aac (the default), opus or mp3.</summary>
    public string? Format { get; set; }
}
