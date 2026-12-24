using System;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Threading.Tasks;
using Jellyfin.Plugin.HomeLoadProbe.Storage;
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
    public const int MaxReportBytes = 64 * 1024;

    /// <summary>
    /// A report nests 4 levels. The store keeps each one inside an array and reads it back at the next start with the
    /// parser's own limit, 64: what is taken here has to fit there, or every measurement would be dropped with it.
    /// </summary>
    private static readonly JsonDocumentOptions ReportJson = new() { MaxDepth = 16, AllowDuplicateProperties = false };

    private readonly SampleStore _store;

    public ProbeController(SampleStore store)
    {
        _store = store;
    }

    /// <summary>The device-side script. Asked for with ?v=&lt;version&gt;, so a copy never changes.</summary>
    [HttpGet("probe.js")]
    [AllowAnonymous]
    public ActionResult GetScript()
    {
        var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(typeof(Plugin).Namespace + ".Web.probe.js");
        if (stream is null)
        {
            return NotFound();
        }

        Response.Headers.CacheControl = Request.Query.ContainsKey("v") ? "public, max-age=31536000, immutable" : "no-cache";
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

        JsonObject? sample;
        using (var reader = new StreamReader(Request.Body))
        {
            var text = await reader.ReadToEndAsync().ConfigureAwait(false);
            if (text.Length > MaxReportBytes)
            {
                return StatusCode(StatusCodes.Status413PayloadTooLarge);
            }

            sample = ParseReport(text);
        }

        if (sample is null)
        {
            return BadRequest();
        }

        // Who and what sent it, from the session's own sign-in (not from the report).
        sample["received"] = DateTime.UtcNow.ToString("o");
        sample["user"] = User.Identity?.Name;
        sample["device"] = User.FindFirst("Jellyfin-Device")?.Value;
        sample["clientName"] = User.FindFirst("Jellyfin-Client")?.Value;
        sample["clientVersion"] = User.FindFirst("Jellyfin-Version")?.Value;
        _store.Add(sample, Plugin.Config.MaxSamples);
        return NoContent();
    }

    /// <summary>
    /// The settings page reads the timings (t) and the plugin's requests (audiobooks.requests[].path): a report without
    /// that shape isn't one of the probe's, and would only break the page.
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
    public ContentResult GetSamples()
    {
        return Content(_store.ToJson(), "application/json; charset=utf-8");
    }

    [HttpDelete("Samples")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public ActionResult Clear()
    {
        _store.Clear();
        return NoContent();
    }

    /// <summary>The report, or null when it isn't one of the probe's or couldn't be written back.</summary>
    private static JsonObject? ParseReport(string text)
    {
        try
        {
            if (JsonNode.Parse(text, documentOptions: ReportJson) is not JsonObject sample || !LooksLikeProbe(sample))
            {
                return null;
            }

            // Half of a surrogate pair ("\ud800") parses, and throws only as it is read or written: here, not when the
            // store saves.
            _ = sample.ToJsonString();
            return sample;
        }
        catch (Exception ex) when (ex is JsonException or InvalidOperationException)
        {
            return null;
        }
    }
}
