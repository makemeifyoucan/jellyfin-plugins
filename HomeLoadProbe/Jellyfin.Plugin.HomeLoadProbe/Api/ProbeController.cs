using System;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Tasks;
using Jellyfin.Plugin.HomeLoadProbe.Storage;
using Jellyfin.Plugin.HomeLoadProbe.Web;
using MediaBrowser.Common.Api;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;

namespace Jellyfin.Plugin.HomeLoadProbe.Api;

/// <summary>
/// The probe's script, the devices' reports, and the results for the settings page. All under /HomeLoadProbe. Only in
/// the copy of the plugin Jellyfin runs (<see cref="CurrentCopyAttribute"/>), so a copy that stands aside never makes
/// its <see cref="SampleStore"/>, which would load and replace the same samples.json.
/// </summary>
[ApiController]
[CurrentCopy]
[Route("HomeLoadProbe")]
public sealed class ProbeController : ControllerBase
{
    /// <summary>A report is a few kilobytes; anything far larger isn't one.</summary>
    public const int MaxReportBytes = SampleStore.MaxSampleBytes;

    /// <summary>A name given twice parses by default, and throws only as its object is read.</summary>
    private static readonly JsonDocumentOptions ReportJson = new() { AllowDuplicateProperties = false };

    private readonly SampleStore _store;

    public ProbeController(SampleStore store)
    {
        _store = store;
    }

    /// <summary>The device-side script. Asked for with ?ver=&lt;version&gt;, so this version's copy never changes.</summary>
    [HttpGet("probe.js")]
    [AllowAnonymous]
    public ActionResult GetScript()
    {
        var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(typeof(Plugin).Namespace + ".Web.probe.js");
        if (stream is null)
        {
            return NotFound();
        }

        // Another version's page (one still loading as the server restarts on this one) gets this script too, but not to
        // keep: a device would run it as that version's once the plugin is put back to it.
        Response.Headers.CacheControl = Request.Query["ver"] == ProbeInjectionStartupFilter.Version ? "public, max-age=31536000, immutable" : "no-cache";
        return File(stream, "application/javascript; charset=utf-8");
    }

    /// <summary>A device reports one measured home screen load.</summary>
    [HttpPost("Samples")]
    [Authorize]
    [RequestSizeLimit(MaxReportBytes)]
    public async Task<ActionResult> AddSample()
    {
        if (!Plugin.Config.Enabled)
        {
            return NoContent(); // switched off since the page loaded
        }

        if (Request.ContentLength > MaxReportBytes)
        {
            return StatusCode(StatusCodes.Status413PayloadTooLarge);
        }

        using var reader = new StreamReader(Request.Body);
        var text = await reader.ReadToEndAsync().ConfigureAwait(false);
        if (text.Length > MaxReportBytes)
        {
            return StatusCode(StatusCodes.Status413PayloadTooLarge);
        }

        try
        {
            if (JsonNode.Parse(text, documentOptions: ReportJson) is not JsonObject sample || !LooksLikeProbe(sample))
            {
                return BadRequest();
            }

            // Who and what sent it, from the session's own sign-in (not from the report).
            sample["received"] = DateTime.UtcNow.ToString("o");
            sample["user"] = User.Identity?.Name;
            sample["device"] = User.FindFirst("Jellyfin-Device")?.Value;
            sample["clientName"] = User.FindFirst("Jellyfin-Client")?.Value;
            sample["clientVersion"] = User.FindFirst("Jellyfin-Version")?.Value;
            return _store.Add(sample, Plugin.Config.MaxSamples) ? NoContent() : BadRequest();
        }
        catch (Exception ex) when (ex is JsonException or InvalidOperationException)
        {
            return BadRequest(); // not JSON, or half of a surrogate pair, which throws as it is read
        }
    }

    /// <summary>
    /// Every report of the probe's has timings (t), and a path for each of the plugin's requests it lists
    /// (audiobooks.requests[].path): one without that shape isn't one of them.
    /// </summary>
    public static bool LooksLikeProbe(JsonObject sample)
    {
        if (sample["t"] is not JsonObject)
        {
            return false;
        }

        if (sample["audiobooks"] is JsonObject ab && ab["requests"] is { } requests)
        {
            return requests is JsonArray list && list.All(r => r is JsonObject o && o["path"] is JsonValue v && v.TryGetValue<string>(out _));
        }

        return sample["audiobooks"] is null or JsonObject;
    }

    /// <summary>All kept measurements, oldest first, for the settings page.</summary>
    [HttpGet("Samples")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public ActionResult GetSamples()
    {
        return _store.ToJson() is { } json ? Content(json, "application/json; charset=utf-8") : StatusCode(StatusCodes.Status503ServiceUnavailable);
    }

    [HttpDelete("Samples")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public ActionResult Clear()
    {
        return _store.Clear() ? NoContent() : StatusCode(StatusCodes.Status500InternalServerError);
    }
}
