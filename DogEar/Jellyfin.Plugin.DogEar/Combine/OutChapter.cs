namespace Jellyfin.Plugin.DogEar.Combine;

/// <summary>One chapter of a new file, in milliseconds from its start.</summary>
public sealed record OutChapter(string Title, long StartMs, long EndMs);
