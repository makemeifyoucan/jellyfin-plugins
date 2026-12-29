namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>The details owed to a book's item (<see cref="BookOverride.OwedDetails"/>). Authors null: those the item has.</summary>
public sealed record ItemDetails(string? Overview, string[] Genres, string? Publisher, string[]? Authors, string[] Narrators, string? Asin);
