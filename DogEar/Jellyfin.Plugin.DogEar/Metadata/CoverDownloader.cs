using System;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Mime;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.Net;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// Makes the image at an address an item's cover in Jellyfin (a match's cover, or one an admin gave by address),
/// downloaded with the plugin's own client under the caller's token. Jellyfin's own download of an address
/// (<c>IProviderManager.SaveImage(item, url, …)</c>) doesn't fit: its default client sets no timeout, so a host that
/// doesn't answer holds a scan for HttpClient's 100 s per book (`Jellyfin.Server/Startup.cs:101-108`,
/// `MediaBrowser.Providers/Manager/ProviderManager.cs:212-213`), and one token stops both the download and the write:
/// given none, so that the write isn't cut off, the download goes on after its request is cut off too, and can land
/// over a cover set since. The plugin's client times out as its sources do (<see cref="PluginServiceRegistrator"/>).
/// Once the image is in, Jellyfin writes it with no token, as its own upload does
/// (`Jellyfin.Api/Controllers/ImageController.cs:379-380`): it writes over the cover's file
/// (`MediaBrowser.Providers/Manager/ImageSaver.cs:293`, `:303`), so a write cut off part way could leave a cut cover.
/// </summary>
public sealed class CoverDownloader
{
    private readonly IHttpClientFactory _http;
    private readonly IProviderManager _providers;

    public CoverDownloader(IHttpClientFactory http, IProviderManager providers)
    {
        _http = http;
        _providers = providers;
    }

    /// <summary>
    /// Downloads the image and has Jellyfin write it as the item's cover; the caller saves the item. It fails as
    /// Jellyfin's own download does: an error status or an answer that isn't an image is an
    /// <see cref="HttpRequestException"/>, and the client's timeout a <see cref="TaskCanceledException"/> with
    /// <paramref name="ct"/> not cancelled.
    /// </summary>
    public async Task SaveAsync(BaseItem item, string url, CancellationToken ct)
    {
        var (image, mimeType) = await DownloadAsync(url, ct).ConfigureAwait(false);
        var stream = new MemoryStream(image, writable: false);
        await using (stream.ConfigureAwait(false))
        {
            await _providers.SaveImage(item, stream, mimeType, ImageType.Primary, null, CancellationToken.None).ConfigureAwait(false);
        }
    }

    private async Task<(byte[] Image, string MimeType)> DownloadAsync(string url, CancellationToken ct)
    {
        using var request = new HttpRequestMessage(HttpMethod.Get, new Uri(url));
        request.Headers.Accept.ParseAdd("image/*"); // in place of the client's own Accept, the sources' JSON
        using var response = await _http.CreateClient(SourceBase.HttpClientName).SendAsync(request, ct).ConfigureAwait(false);
        response.EnsureSuccessStatusCode();

        // The type as Jellyfin takes it (`MediaBrowser.Providers/Manager/ProviderManager.cs:217-240`): the answer's, or
        // the address's when the answer gives none or a generic one.
        var mimeType = response.Content.Headers.ContentType?.MediaType;
        if (string.IsNullOrEmpty(mimeType) || mimeType.Equals(MediaTypeNames.Application.Octet, StringComparison.OrdinalIgnoreCase))
        {
            mimeType = MimeTypes.GetMimeType(new Uri(url).GetLeftPart(UriPartial.Path));
        }

        if (!mimeType.StartsWith("image/", StringComparison.OrdinalIgnoreCase))
        {
            throw new HttpRequestException($"Request returned '{mimeType}' instead of an image type", null, HttpStatusCode.NotFound);
        }

        return (await response.Content.ReadAsByteArrayAsync(ct).ConfigureAwait(false), mimeType);
    }
}
