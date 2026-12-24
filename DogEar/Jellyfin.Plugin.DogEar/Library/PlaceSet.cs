namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>How setting a place in a book by hand went (<see cref="BookService.SetPosition"/>).</summary>
public enum PlaceSet
{
    /// <summary>The place is set.</summary>
    Yes,

    /// <summary>Set, but Jellyfin couldn't clear its own progress in a later file.</summary>
    AllBut,

    /// <summary>No file of the book has a known length, so no place can be told.</summary>
    NoLength
}
