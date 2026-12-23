namespace Jellyfin.Plugin.DogEar.Api;

/// <summary>One chapter of an admin's edit: its file, where it starts in the file, and its title.</summary>
public sealed class ChapterEditDto
{
    public int FileIndex { get; set; }

    public long StartTicks { get; set; }

    public string? Title { get; set; }
}
