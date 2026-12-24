using System.Text.Json.Serialization;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// A stored entry tied to an audio file by its size and lower-case name, so it can follow the file through a rename or
/// move (see <see cref="Library.FileKey"/>).
/// </summary>
public abstract class FileBound
{
    /// <summary>Gets or sets the file size.</summary>
    public long? S { get; set; }

    /// <summary>Gets or sets the lower-case file name (tie-breaker for <see cref="S"/>).</summary>
    public string? N { get; set; }

    [JsonIgnore]
    public Library.FileKey? Key => Library.FileKey.Of(S, N);

    /// <summary>Ties the entry to this file; null keeps the file it had. Whether that changed it.</summary>
    public bool Follow(Library.FileKey? key)
    {
        if (key is null || (key.Size == S && key.Name == N))
        {
            return false;
        }

        (S, N) = (key.Size, key.Name);
        return true;
    }
}
