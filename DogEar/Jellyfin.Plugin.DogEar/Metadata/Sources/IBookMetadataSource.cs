using System.Collections.Generic;
using System.Threading;
using System.Threading.Tasks;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// A metadata source that needs no account or API key.
/// </summary>
public interface IBookMetadataSource
{
    string Name { get; }

    Task<IReadOnlyList<BookCandidate>> SearchAsync(string title, string? author, CancellationToken ct);

    Task<BookCandidate?> GetAsync(string id, CancellationToken ct);
}
