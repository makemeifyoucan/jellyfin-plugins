using Jellyfin.Plugin.DogEar.Library;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.Providers;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// Shows the Audible ASIN in the item's metadata editor.
/// </summary>
public sealed class AudibleExternalId : IExternalId
{
    private readonly BookIndex _index;

    public AudibleExternalId(BookIndex index)
    {
        _index = index;
    }

    public string ProviderName => "Audible";

    public string Key => ProviderKeys.Audible;

    public ExternalIdMediaType? Type => ExternalIdMediaType.Book;

    // Audiobooks, and the plain folders of the plugin's audiobook libraries (multi-file books): not TV series, seasons,
    // albums or collections, which are folders too. Not in a copy of the plugin that stands aside (see the remarks on
    // Plugin): the editor would show the field twice.
    public bool Supports(IHasProviderIds item) =>
        !Plugin.StandsAside && (item is AudioBook || (item is BaseItem b && b.GetType() == typeof(Folder) && _index.IsManagedPath(b.Path)));
}
