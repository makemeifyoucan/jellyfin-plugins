namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// A chapter read from a side-car file.
/// </summary>
public sealed record ParsedChapter(long StartTicks, string Title);
