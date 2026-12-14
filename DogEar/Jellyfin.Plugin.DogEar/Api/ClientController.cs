using System;
using System.Collections.Concurrent;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Text;
using Jellyfin.Plugin.DogEar.Library;
using Jellyfin.Plugin.DogEar.Playback;
using MediaBrowser.Controller.Library;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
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
    public ActionResult GetPlayer() => Resource("player.js", "application/javascript");

    /// <summary>The injected script: DogEar's pages and controls.</summary>
    [HttpGet("Client/audiobooks.js")]
    [AllowAnonymous]
    public ActionResult GetScript() => Resource("audiobooks.js", "application/javascript");

    /// <summary>The injected player styles.</summary>
    [HttpGet("Client/audiobooks.css")]
    [AllowAnonymous]
    public ActionResult GetStyles() => Resource("audiobooks.css", "text/css");

    /// <summary>Copies of Jellyfin's own component styles, for plugin screens shown before Jellyfin has loaded them.</summary>
    [HttpGet("Client/jellyfin-fallback.css")]
    [AllowAnonymous]
    public ActionResult GetFallbackStyles() => Resource("jellyfin-fallback.css", "text/css");

    /// <summary>Settings the player needs.</summary>
    [HttpGet("Client/Config")]
    public ActionResult<ClientConfigDto> GetClientConfig()
    {
        var c = Plugin.Config;
        var user = CurrentUser();
        var libraries = user is null ? new() : Books.GetUserLibraries(user); // only the user's own
        return new ClientConfigDto
        {
            SkipBackSeconds = Math.Clamp(c.SkipBackSeconds, 5, 300),
            SkipForwardSeconds = Math.Clamp(c.SkipForwardSeconds, 5, 300),
            ResumeRewindSeconds = Math.Clamp(c.ResumeRewindSeconds, 0, 120),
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
    /// A script as sent: without its whole-line comments (lines whose first non-blank characters are // and that hold
    /// only comments), the /* ... */ block it opens with (when nothing but white space and comments follows its */ on
    /// that line; a block that stays keeps its own lines starting with //, one of which may hold its */), blank lines
    /// and the spaces around each line (its indentation); every line break of what is left stays, so automatic
    /// semicolons fall as written. A copy of Web Client Fixes' FixesController.StripComments (shipped code is never
    /// shared): safe only while nothing else in a script spans lines, which tools/check-served.js checks in every build
    /// that runs the tests, with a JavaScript copy of this rule the tests hold it to. tools/check-served.js fails every
    /// comment over lines but a dropped opening block, in a build that runs the tests (./build.sh without --no-tests),
    /// so a kept block's // lines stay only so the result parses, and a later comment's */ on a // line, which goes,
    /// fails that build. Pure, for tests.
    /// </summary>
    public static string StripComments(string script)
    {
        var lines = script.Split('\n');
        var (blockLines, dropped) = OpeningBlock(lines);
        return string.Join('\n', lines.Skip(dropped).Select((l, i) => (Text: l.Trim(), Index: dropped + i))
            .Where(l => l.Text.Length > 0 && !(l.Index >= blockLines && l.Text.StartsWith("//", StringComparison.Ordinal) && OnlyComments(l.Text)))
            .Select(l => l.Text));
    }

    // The opening /* ... */ block: how many lines it takes (none when the script doesn't open with one or it never closes),
    // and how many of them go: all of them when nothing but white space and comments follows its */ on that line, else
    // none (a line ending with */ may hold code between the block's own and a second comment). Its */ is the first after
    // its /*, so "/*/" doesn't close it.
    private static (int Lines, int Dropped) OpeningBlock(string[] lines)
    {
        if (!lines[0].TrimStart().StartsWith("/*", StringComparison.Ordinal))
        {
            return (0, 0);
        }

        for (int i = 0, from = lines[0].IndexOf("/*", StringComparison.Ordinal) + 2; i < lines.Length; i++, from = 0)
        {
            var close = lines[i].IndexOf("*/", from, StringComparison.Ordinal);
            if (close >= 0)
            {
                return (i + 1, OnlyComments(lines[i][(close + 2)..]) ? i + 1 : 0);
            }
        }

        return (0, 0);
    }

    // Whether the rest of a line is only white space and comments: /* */ ones that close on it, and // ones. JavaScript
    // ends a // comment at a \r, U+2028 or U+2029 too, which the split at \n leaves inside the line: the rest goes on
    // after it.
    private static bool OnlyComments(string rest)
    {
        while (true)
        {
            rest = rest.TrimStart();
            if (rest.Length == 0)
            {
                return true;
            }

            if (rest.StartsWith("//", StringComparison.Ordinal))
            {
                var end = rest.IndexOfAny(['\r', '\u2028', '\u2029']);
                rest = end < 0 ? string.Empty : rest[(end + 1)..];
                continue;
            }

            var close = rest.StartsWith("/*", StringComparison.Ordinal) ? rest.IndexOf("*/", 2, StringComparison.Ordinal) : -1;
            if (close < 0)
            {
                return false;
            }

            rest = rest[(close + 2)..];
        }
    }

    // Compressed here, as the device asks. Jellyfin's own response compression (12.4 registers ASP.NET's with its
    // defaults) compresses at its fastest, and over HTTPS only jellyfin-web's files (its static files middleware asks
    // for it), never a controller's answer, so a device on HTTPS downloaded both scripts whole (420 KB) each version.
    // It leaves alone a response that has a Content-Encoding, so nothing is compressed twice; and a file goes out plain
    // only to a device that takes neither br nor gzip, the only codings it has.
    private ActionResult Resource(string name, string contentType)
    {
        var file = Files.GetOrAdd(name, n => new Lazy<WebFile?>(() => WebFile.Load(n))).Value;
        if (file is null)
        {
            return NotFound();
        }

        // The page always asks for these with ?v=<plugin version>, so a versioned copy never changes.
        Response.Headers.CacheControl = Request.Query.ContainsKey("v") ? "public, max-age=31536000, immutable" : "public, max-age=3600";
        Response.Headers.Append(HeaderNames.Vary, HeaderNames.AcceptEncoding);
        var acceptEncoding = Request.Headers.AcceptEncoding.ToString();
        contentType += "; charset=utf-8";
        if (AcceptsBrotli(acceptEncoding))
        {
            Response.Headers.ContentEncoding = "br";
            return File(file.Brotli, contentType);
        }

        if (AcceptsGzip(acceptEncoding))
        {
            Response.Headers.ContentEncoding = "gzip";
            return File(file.Gzip, contentType);
        }

        return File(file.Plain, contentType);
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

    // An embedded web file's bytes as sent, before compression: a script without its comments, anything else as it is;
    // null for a name the plugin doesn't hold. Public for the Harness, whose size budgets measure what this returns.
    public static byte[]? AsSent(string name)
    {
        using var stream = typeof(Plugin).Assembly.GetManifestResourceStream(typeof(Plugin).Namespace + ".Web." + name);
        if (stream is null)
        {
            return null;
        }

        if (name.EndsWith(".js", StringComparison.Ordinal))
        {
            using var reader = new StreamReader(stream, Encoding.UTF8); // a byte order mark, if any, left out
            return Encoding.UTF8.GetBytes(StripComments(reader.ReadToEnd()));
        }

        var bytes = new byte[stream.Length];
        stream.ReadExactly(bytes);
        return bytes;
    }

    // Each file read, its comments stripped (the scripts) and compressed once, the first time it is asked for (a request
    // meanwhile waits for that one), and the three copies kept for as long as the server runs: about 440 KB in all.
    private static readonly ConcurrentDictionary<string, Lazy<WebFile?>> Files = new(StringComparer.Ordinal);

    // An embedded web file as sent (a script without its comments: about two fifths less to download), and with
    // Brotli and gzip at their smallest (Brotli's quality 11: audiobooks.js came to about two thirds of what Jellyfin's
    // Brotli at its fastest made of it).
    private sealed record WebFile(byte[] Plain, byte[] Brotli, byte[] Gzip)
    {
        public static WebFile? Load(string name)
        {
            var bytes = AsSent(name);
            return bytes is null ? null : new WebFile(bytes, Compress(bytes, true), Compress(bytes, false));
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
