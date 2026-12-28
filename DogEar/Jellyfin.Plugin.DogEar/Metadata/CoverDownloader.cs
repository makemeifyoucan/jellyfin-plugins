using System;
using System.IO;
using System.Net;
using System.Net.Http;
using System.Net.Mime;
using System.Threading;
using System.Threading.Tasks;
using System.Xml;
using Jellyfin.Plugin.DogEar.Library;
using MediaBrowser.Controller.Drawing;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Providers;
using MediaBrowser.Model.Entities;
using MediaBrowser.Model.Net;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// Makes the image at an address an item's cover in Jellyfin (a match's cover, or one an admin gave by address),
/// downloaded here under the caller's token. Jellyfin's own download of an address
/// (<c>IProviderManager.SaveImage(item, url, …)</c>) doesn't fit: its default client sets no timeout, so a host that
/// doesn't answer holds a scan for HttpClient's 100 s per book (12.4, `Jellyfin.Server/Startup.cs:101-108`,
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
    private readonly IImageProcessor _images;

    public CoverDownloader(IHttpClientFactory http, IProviderManager providers, IImageProcessor images)
    {
        _http = http;
        _providers = providers;
        _images = images;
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
    /// </summary>
    public async Task<HttpResponseMessage> GetImageAsync(string url, CancellationToken ct)
    {
        // Not disposed here: the answer carries it, and Jellyfin's refresh reads the address back from it
        // (`MediaBrowser.Providers/Manager/ItemImageProvider.cs:599`, 12.4); a GET holds nothing to free.
        var request = new HttpRequestMessage(HttpMethod.Get, new Uri(url));
        request.Headers.Accept.ParseAdd("image/*");
        return await SourceBase.SendAsync(_http, request, ct).ConfigureAwait(false);
    }

    /// <summary>
    /// Downloads the image at the address, whole, with its type. It fails as Jellyfin's own download does: an error
    /// status or an answer that isn't an image is an <see cref="HttpRequestException"/>, and the timeout a
    /// <see cref="TaskCanceledException"/> with <paramref name="ct"/> not cancelled. Jellyfin goes by the answer's label
    /// alone: a web page labelled image/jpeg became the cover, and showed as a broken picture (seen live on 12.4).
    /// </summary>
    public async Task<(byte[] Image, string MimeType)> DownloadAsync(string url, CancellationToken ct)
    {
        using var response = await GetImageAsync(url, ct).ConfigureAwait(false);
        response.EnsureSuccessStatusCode();

        // The type as Jellyfin takes it (`MediaBrowser.Providers/Manager/ProviderManager.cs:217-240`, 12.4): the
        // answer's, or the address's when the answer gives none or a generic one.
        var mimeType = response.Content.Headers.ContentType?.MediaType;
        if (string.IsNullOrEmpty(mimeType) || mimeType.Equals(MediaTypeNames.Application.Octet, StringComparison.OrdinalIgnoreCase))
        {
            mimeType = MimeTypes.GetMimeType(new Uri(url).GetLeftPart(UriPartial.Path));
        }

        if (!mimeType.StartsWith("image/", StringComparison.OrdinalIgnoreCase))
        {
            throw new HttpRequestException($"Request returned '{mimeType}' instead of an image type", null, HttpStatusCode.NotFound);
        }

        var image = await response.Content.ReadAsByteArrayAsync(ct).ConfigureAwait(false);
        if (BookService.ImageExtensionOf(image) is { } kind)
        {
            mimeType = BookService.MimeFor(kind);
        }

        return await IsPictureAsync(image, MimeTypes.ToExtension(mimeType), ct).ConfigureAwait(false) ? (image, mimeType)
            : throw new HttpRequestException("its answer isn't a picture Jellyfin can read", null, HttpStatusCode.NotFound);
    }

    // IsPicture of a downloaded image: Jellyfin measures a file, and reads one as an SVG by its name alone. A temporary folder
    // that is full, say, doesn't tell what the image is: that fails as a request without an answer does, to be tried again.
    private async Task<bool> IsPictureAsync(byte[] image, string? extension, CancellationToken ct)
    {
        var folder = Path.GetTempPath();
        var file = Path.Combine(folder, "dogear-cover-" + Guid.NewGuid().ToString("N") + extension);
        try
        {
            Directory.CreateDirectory(folder); // it can be missing (a cache cleared at a restart)
            await File.WriteAllBytesAsync(file, image, ct).ConfigureAwait(false);
            return IsPicture(file);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            throw new HttpRequestException("the server couldn't use its temporary folder to look at it", ex);
        }
        finally
        {
            try
            {
                File.Delete(file);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                // left there: it is temporary
            }
        }
    }

    /// <summary>
    /// Whether the file is a picture that can be shown: an AVIF or an SVG browsers draw, as Jellyfin can't measure the first,
    /// nor an SVG with a link in it or a style Skia can't read (`SkiaEncoder.cs` v12.4 lines 189-212), and sends them on as
    /// they are; or one Jellyfin can measure (line 179), and so draw itself. It reads a picture's first part alone, so one
    /// cut short is one still.
    /// </summary>
    /// <exception cref="IOException">The file couldn't be read, which doesn't say what it is; so for an <see cref="UnauthorizedAccessException"/>.</exception>
    public bool IsPicture(string file)
    {
        // Read here first: of a file it can't open, Jellyfin only says that it has no size.
        if (IsAvif(HeadOf(file)) || IsSvg(file))
        {
            return true;
        }

        try
        {
            return _images.GetImageDimensions(file) is { Width: > 0, Height: > 0 };
        }
        catch (NotImplementedException)
        {
            return true; // a server without Skia (NullImageEncoder.cs line 32) measures none, and sends each as it is
        }
        catch (Exception ex) when (ex is not (IOException or UnauthorizedAccessException))
        {
            return false; // Skia couldn't make anything of it
        }
    }

    /// <summary>The file's first bytes, enough to tell what kind of image it is.</summary>
    internal static ReadOnlySpan<byte> HeadOf(string file)
    {
        var head = new byte[64];
        using var input = File.OpenRead(file);
        return head.AsSpan(0, input.ReadAtLeast(head, head.Length, throwOnEndOfStream: false));
    }

    // An SVG browsers draw: one by its name (they get its type by that) and its namespace, and whole. So it is read to its end,
    // with the limits Jellyfin's own reading of one has (`SvgSecurityValidator.cs` v12.4 line 27).
    private static bool IsSvg(string file)
    {
        if (!file.EndsWith(".svg", StringComparison.OrdinalIgnoreCase))
        {
            return false;
        }

        try
        {
            using var input = File.OpenRead(file);
            using var reader = XmlReader.Create(input, new XmlReaderSettings { DtdProcessing = DtdProcessing.Parse, XmlResolver = null, MaxCharactersFromEntities = 1024 * 1024 });
            var isSvg = reader.IsStartElement("svg", "http://www.w3.org/2000/svg");
            while (reader.Read())
            {
                // an error in it throws
            }

            return isSvg;
        }
        catch (XmlException)
        {
            return false;
        }
    }

    // The kinds a file of this family is read as are named in its first box ("ftyp"), the main one first: some AVIFs name
    // another there.
    private static bool IsAvif(ReadOnlySpan<byte> head) =>
        head.Length >= 12 && head[4..].StartsWith("ftyp"u8) && (head[8..].IndexOf("avif"u8) >= 0 || head[8..].IndexOf("avis"u8) >= 0);
}
