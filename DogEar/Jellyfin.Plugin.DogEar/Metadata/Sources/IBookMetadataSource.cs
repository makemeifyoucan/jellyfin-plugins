using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// A metadata source that needs no account or API key. Its calls throw <see cref="SourceUnavailableException"/> when the
/// source couldn't be asked: an empty list or null means it answered, and has nothing.
/// </summary>
public interface IBookMetadataSource
{
    string Name { get; }

    /// <summary>
    /// Whether a search returns the wanted author's books only, by every name the source knows them by (a pen name, another
    /// script). The names of one that searches by words, as iTunes does, are compared here (<see cref="TextMatch.CanBeBy"/>).
    /// </summary>
    bool KeepsToAuthor { get; }

    Task<IReadOnlyList<BookCandidate>> SearchAsync(string title, string? author, CancellationToken ct);

    Task<BookCandidate?> GetAsync(string id, CancellationToken ct);
}
