using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.IO;
using System.IO.Compression;
using System.Linq;
using Jellyfin.Plugin.DogEar.Library;
using Jellyfin.Plugin.DogEar.Playback;
using MediaBrowser.Controller.Library;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging;
using Microsoft.Net.Http.Headers;

namespace Jellyfin.Plugin.DogEar.Api;

/// <summary>
/// The injected player's files and the settings it needs. Under /Audiobooks, like every route of the plugin.
/// </summary>
public sealed class ClientController : DogEarControllerBase
{
    public ClientController(BookService books, IUserManager users)
        : base(books, users)
    {
    }

    /// <summary>DogEar's audio player, the plugin jellyfin-web makes from config.json.</summary>
    [HttpGet("Client/player.js")]
    [AllowAnonymous]
    public ActionResult GetPlayer() => Resource("player.js");

    /// <summary>The injected script: DogEar's pages and controls.</summary>
    [HttpGet("Client/audiobooks.js")]
    [AllowAnonymous]
    public ActionResult GetScript() => Resource("audiobooks.js");

    /// <summary>The injected player styles.</summary>
    [HttpGet("Client/audiobooks.css")]
    [AllowAnonymous]
    public ActionResult GetStyles() => Resource("audiobooks.css");

    /// <summary>Copies of Jellyfin's own component styles, for plugin screens shown before Jellyfin has loaded them.</summary>
    [HttpGet("Client/jellyfin-fallback.css")]
    [AllowAnonymous]
    public ActionResult GetFallbackStyles() => Resource("jellyfin-fallback.css");

    /// <summary>Settings the player needs.</summary>
    [HttpGet("Client/Config")]
    public ActionResult<ClientConfigDto> GetClientConfig() => Listed(ClientConfig);

    private ActionResult<ClientConfigDto> ClientConfig()
    {
        var c = Plugin.Config;
        var user = CurrentUser();
        var libraries = user is null ? new() : Books.GetUserLibraries(user); // only the user's own
        return new ClientConfigDto
        {
            SkipBackSeconds = Math.Clamp(c.SkipBackSeconds, 5, 300),
            SkipForwardSeconds = Math.Clamp(c.SkipForwardSeconds, 5, 300),
            ResumeRewindSeconds = Math.Clamp(c.ResumeRewindSeconds, 0, SmartRewind.MaxFixedSeconds),
            SmartRewindSteps = SmartRewind.Steps.Select(step => new[] { step.FromSeconds, step.Seconds }).ToArray(),
            PreviousChapterThresholdSeconds = Math.Clamp(c.PreviousChapterThresholdSeconds, 0, 60),
            ShowHomeShelf = c.ShowHomeShelf,
            ShowDetailButtons = c.ShowDetailButtons,
            AlwaysShowNativeStopButton = c.AlwaysShowNativeStopButton,
            HomeShelfLimit = Math.Clamp(c.HomeShelfLimit, 1, 50),
            ShowRecentlyAddedShelf = c.ShowRecentlyAddedShelf,
            ShowListenAgainShelf = c.ShowListenAgainShelf,
            ShowNewInSeriesShelf = c.ShowNewInSeriesShelf,
            SmartRewind = c.SmartRewind,
            SkipCredits = c.SkipCredits,
            AutoPlayNextInSeries = c.AutoPlayNextInSeries,
            AutoPlayCountdownSeconds = Math.Clamp(c.AutoPlayCountdownSeconds, 0, 60),
            EnableVoiceBoost = c.EnableVoiceBoost,
            NowPlayingBarChapters = c.NowPlayingBarChapters,
            HideNativeContinueListening = c.HideNativeContinueListening,
            OpenLibrariesInBrowser = c.OpenLibrariesInBrowser,
            LibraryIds = libraries.Select(l => l.Id).ToArray(),
            CardScale = (c.CardSize ?? string.Empty).ToLowerInvariant() switch { "medium" => 1.25, "large" => 1.5, "xlarge" => 1.8, _ => 1.0 },
            TextScale = (c.TextSize ?? string.Empty).ToLowerInvariant() switch { "large" => 1.1, "xlarge" => 1.25, _ => 1.0 },
            LibraryName = libraries.Count == 1 ? libraries[0].Name : null,
            IsAdmin = User.IsInRole("Administrator"),
            Version = Plugin.AssemblyVersion ?? "1.0"
        };
    }

    /// <summary>
    /// Whether an Accept-Encoding header takes Brotli: br named, with a q above 0 and none lower than gzip's, or else
    /// "*"'s. That follows the q values as RFC 9110 gives them (the highest wins; Brotli, the smaller, on a tie), which
    /// ASP.NET's response compression doesn't always do: there "*" gives its q to every coding not named before it
    /// ("*;q=0.8, br;q=0.5" gets Brotli), and to a coding refused with q=0 ("br;q=0.5, gzip;q=0, *" gets gzip). "*"
    /// alone is left to gzip, which every device decodes. Read with ASP.NET's parser. Pure, for tests.
    /// </summary>
    public static bool AcceptsBrotli(string acceptEncoding)
    {
        var brotli = Quality(acceptEncoding, "br", false);
        return brotli > 0 && brotli >= Quality(acceptEncoding, "gzip", true);
    }

    /// <summary>
    /// Whether an Accept-Encoding header takes gzip: named, or else "*", with a q above 0. Pure, for tests.
    /// </summary>
    public static bool AcceptsGzip(string acceptEncoding) => Quality(acceptEncoding, "gzip", true) > 0;

    /// <summary>
    /// Reads and compresses every web file now, before a device asks for it (<see cref="Web.WebFilePreparation"/>). One
    /// that fails is logged and doesn't stop the others.
    /// </summary>
    public static void PrepareFiles(ILogger logger)
    {
        foreach (var name in FileNames)
        {
            try
            {
                Loaded(name);
            }
            catch (Exception ex)
            {
                logger.LogWarning(ex, "DogEar: could not compress {File} at start-up; it is tried again when a device asks for it", name);
            }
        }
    }

    // Compressed here, as the device asks. Jellyfin's own response compression (12.4 registers ASP.NET's with its
    // defaults) compresses at its fastest, and over HTTPS only jellyfin-web's files (its static files middleware asks
    // for it), never a controller's answer, so a device on HTTPS downloaded both scripts whole (420 KB) each version.
    // It leaves alone a response that has a Content-Encoding, so nothing is compressed twice; and a file goes out plain
    // only to a device that takes neither br nor gzip, the only codings it has.
    private ActionResult Resource(string name) =>
        Answer(HttpContext, name) is var (bytes, contentType) ? File(bytes, contentType) : NotFound();

    /// <summary>
    /// A web file as this device gets it, with its caching and coding headers set on the response; null for a name the
    /// plugin doesn't hold. Also for the styles sent while Jellyfin starts (<see cref="Web.ClientFilesAtStart"/>).
    /// </summary>
    internal static (byte[] Bytes, string ContentType)? Answer(HttpContext context, string name)
    {
        if (!FileNames.Contains(name) || Loaded(name) is not { } file)
        {
            return null;
        }

        var (request, response) = (context.Request, context.Response);

        // The page always asks for these with ?v=<plugin version>, so this version's copy never changes. Another version
        // (a page still open from before an update) gets today's file too, kept an hour: kept for good, a device would
        // run it as that version's once the plugin is put back to it.
        var thisVersion = Plugin.AssemblyVersion is { } version && request.Query["v"] == version;
        response.Headers.CacheControl = thisVersion ? "public, max-age=31536000, immutable" : "public, max-age=3600";
        response.Headers.Append(HeaderNames.Vary, HeaderNames.AcceptEncoding);
        var contentType = (name.EndsWith(".css", StringComparison.Ordinal) ? "text/css" : "application/javascript") + "; charset=utf-8";
        var acceptEncoding = request.Headers.AcceptEncoding.ToString();
        if (AcceptsBrotli(acceptEncoding))
        {
            response.Headers.ContentEncoding = "br";
            return (file.Brotli, contentType);
        }

        if (AcceptsGzip(acceptEncoding))
        {
            response.Headers.ContentEncoding = "gzip";
            return (file.Gzip, contentType);
        }

        return (file.Plain, contentType);
    }

    // The coding's q where the header names it, else (with orAny) "*"'s; 0 with neither, or an unreadable header.
    private static double Quality(string acceptEncoding, string coding, bool orAny)
    {
        if (!StringWithQualityHeaderValue.TryParseList(new[] { acceptEncoding }, out var codings))
        {
            return 0;
        }

        var match = codings.FirstOrDefault(c => c.Value.Equals(coding, StringComparison.OrdinalIgnoreCase))
            ?? (orAny ? codings.FirstOrDefault(c => c.Value.Equals("*", StringComparison.Ordinal)) : null);
        return match is null ? 0 : match.Quality ?? 1;
    }

    // The file, read and compressed if it isn't yet; null for a name the plugin doesn't hold.
    private static WebFile? Loaded(string name)
    {
        var loading = Files.GetOrAdd(name, n => new Lazy<WebFile?>(() => WebFile.Load(n)));
        try
        {
            return loading.Value;
        }
        catch
        {
            Files.TryRemove(KeyValuePair.Create(name, loading)); // a Lazy keeps its failure: the next request loads it anew
            throw;
        }
    }

    // The files the routes above send, in the order PrepareFiles takes them: the styles, which a page may ask for
    // before Jellyfin is ready (ClientFilesAtStart), then audiobooks.js, which takes the longest.
    private static readonly string[] FileNames = { "audiobooks.css", "jellyfin-fallback.css", "audiobooks.js", "player.js" };

    // Each file read and compressed once, at start-up (PrepareFiles) or when it is first asked for if that comes sooner
    // (a request meanwhile waits for that one), and the three copies kept for as long as the server runs: about 440 KB
    // in all.
    private static readonly ConcurrentDictionary<string, Lazy<WebFile?>> Files = new(StringComparer.Ordinal);

    // An embedded web file as sent, as the build left it (the scripts without their comments,
    // by tools/strip.js: about two fifths less to download), and with Brotli and gzip at their smallest (Brotli's
    // quality 11: audiobooks.js came to about two thirds of what Jellyfin's Brotli at its fastest made of it).
    private sealed record WebFile(byte[] Plain, byte[] Brotli, byte[] Gzip)
    {
        // Null for a name the plugin doesn't hold.
        public static WebFile? Load(string name)
        {
            using var stream = typeof(Plugin).Assembly.GetManifestResourceStream(typeof(Plugin).Namespace + ".Web." + name);
            if (stream is null)
            {
                return null;
            }

            var bytes = new byte[stream.Length];
            stream.ReadExactly(bytes);
            return new WebFile(bytes, Compress(bytes, true), Compress(bytes, false));
        }

        private static byte[] Compress(byte[] bytes, bool brotli)
        {
            using var output = new MemoryStream();
            using (Stream compressing = brotli
                ? new BrotliStream(output, CompressionLevel.SmallestSize, true)
                : new GZipStream(output, CompressionLevel.SmallestSize, true))
            {
                compressing.Write(bytes);
            }

            return output.ToArray();
        }
    }
}
