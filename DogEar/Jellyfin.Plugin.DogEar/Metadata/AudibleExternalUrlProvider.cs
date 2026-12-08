using System.Collections.Generic;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Model.Entities;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// Adds an Audible link to matched items.
/// </summary>
public sealed class AudibleExternalUrlProvider : IExternalUrlProvider
{
    public string Name => "Audible";

    public IEnumerable<string> GetExternalUrls(BaseItem item)
    {
        if (item.TryGetProviderId(ProviderKeys.Audible, out var asin) && !string.IsNullOrWhiteSpace(asin))
        {
            yield return $"https://www.audible.{Regions.AudibleDomain}/pd/{asin}";
        }
    }
}
