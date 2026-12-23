namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>How <see cref="BookMetadataService.ApplyAsync"/> treats what an item already has.</summary>
public enum ApplyMode
{
    /// <summary>Fill in only what the item lacks (automatic runs).</summary>
    Fill,

    /// <summary>Take what the match has, keep the rest (automatic runs with "overwrite" on).</summary>
    Overwrite,

    /// <summary>Make the item the match: what it lacks is cleared, and the fields it sets are unlocked (Identify).</summary>
    Replace,
}
