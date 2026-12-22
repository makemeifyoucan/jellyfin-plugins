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
/// downloaded here under the caller's token. Jellyfin's own download of an address
/// (<c>IProviderManager.SaveImage(item, url, …)</c>) doesn't fit: its default client sets no timeout, so a host that
/// doesn't answer holds a scan for HttpClient's 100 s per book (`Jellyfin.Server/Startup.cs:101-108`,
/// `MediaBrowser.Providers/Manager/ProviderManager.cs:212-213`), and one token stops both the download and the write:
/// given none, so that the write isn't cut off, the download goes on after its request is cut off too, and can land
/// over a cover set since. The download still goes through that same client of Jellyfin's, so a cover connects as the
/// rest of Jellyfin does (over IPv4 alone while "Enable IPv6" is off, as it is by default:
/// `src/Jellyfin.Networking/Manager/NetworkManager.cs:649`): the sources' request (<see cref="SourceBase.SendAsync"/>),
/// with their timeout and cap on an answer.
/// Once the image is in, the caller has Jellyfin write it on the item as Jellyfin has it then
/// (<see cref="Library.ItemWrites"/>), with no token, as Jellyfin's own upload does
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
    /// Has Jellyfin write a downloaded image (<see cref="DownloadAsync"/>) as the item's cover; the caller saves the item.
    /// </summary>
    public async Task SaveAsync(BaseItem item, (byte[] Image, string MimeType) cover)
    {
        var stream = new MemoryStream(cover.Image, writable: false);
        await using (stream.ConfigureAwait(false))
        {
            await _providers.SaveImage(item, stream, cover.MimeType, ImageType.Primary, null, CancellationToken.None).ConfigureAwait(false);
        }
    }

    /// <summary>
    /// Asks for the image at the address, as an image (in place of the client's own Accept), with Jellyfin's client and
    /// the sources' timeout and cap (see the class): the whole answer is read within the timeout, or the request fails
    /// as HttpClient's do. Jellyfin's own image refresh downloads through it too (<see cref="AudioBookProvider"/>).
    /// <paramref name="evenIfDown"/>: ask a host that has just timed out twice too.
    /// </summary>
    public async Task<HttpResponseMessage> GetImageAsync(string url, bool evenIfDown, CancellationToken ct)
    {
        // Not disposed here: the answer carries it, and Jellyfin's refresh reads the address back from it
        // (`MediaBrowser.Providers/Manager/ItemImageProvider.cs:599`); a GET holds nothing to free.
        var request = new HttpRequestMessage(HttpMethod.Get, new Uri(url));
        request.Headers.Accept.ParseAdd("image/*");
        return await SourceBase.SendAsync(_http, request, evenIfDown, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Downloads the image at the address, whole, with its type. It fails as Jellyfin's own download does: an error
    /// status or an answer that isn't an image is an <see cref="HttpRequestException"/>, and the timeout a
    /// <see cref="TaskCanceledException"/> with <paramref name="ct"/> not cancelled.
    /// </summary>
    public async Task<(byte[] Image, string MimeType)> DownloadAsync(string url, bool evenIfDown, CancellationToken ct)
    {
        using var response = await GetImageAsync(url, evenIfDown, ct).ConfigureAwait(false);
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
