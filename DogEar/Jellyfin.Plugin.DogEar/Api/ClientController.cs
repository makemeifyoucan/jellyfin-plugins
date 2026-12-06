using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Library;
using Jellyfin.Plugin.DogEar.Metadata;
using Jellyfin.Plugin.DogEar.Playback;
using MediaBrowser.Common.Api;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Session;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging;
using Book = Jellyfin.Plugin.DogEar.Library.Book;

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

    private ActionResult Resource(string name, string contentType)
    {
        var asm = Assembly.GetExecutingAssembly();
        var stream = asm.GetManifestResourceStream(typeof(Plugin).Namespace + ".Web." + name);
        if (stream is null)
        {
            return NotFound();
        }

        // The page always asks for these with ?v=<plugin version>, so a versioned copy never changes.
        Response.Headers.CacheControl = Request.Query.ContainsKey("v") ? "public, max-age=31536000, immutable" : "public, max-age=3600";
        return File(stream, contentType + "; charset=utf-8");
    }
}
