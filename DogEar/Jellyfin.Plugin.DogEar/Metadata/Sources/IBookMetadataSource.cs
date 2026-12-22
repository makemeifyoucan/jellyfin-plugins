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

    Task<IReadOnlyList<BookCandidate>> SearchAsync(string title, string? author, CancellationToken ct);

    Task<BookCandidate?> GetAsync(string id, CancellationToken ct);
}
