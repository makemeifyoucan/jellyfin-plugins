using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Security.Claims;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using Jellyfin.Plugin.WebClientFixes.Web;
using MediaBrowser.Common.Api;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;

namespace Jellyfin.Plugin.WebClientFixes.Api;

/// <summary>The device script, devices' reports, and the status for the settings page.</summary>
[ApiController]
[Route("WebClientFixes")]
[CurrentCopy]
public sealed class FixesController : ControllerBase
{
    internal const string ScriptType = "application/javascript; charset=utf-8";

    private readonly FixLog _log;
    private readonly FixRetirement _retirement;

    public FixesController(FixLog log, FixRetirement retirement)
    {
        _log = log;
        _retirement = retirement;
    }

    /// <summary>
    /// The device-side script. Asked for with ?v=&lt;version&gt;, so a copy never changes (the fixes it runs come in the
    /// script tag's data attributes, not the URL), but by a page sent while Jellyfin starts, which names it without:
    /// that copy isn't kept (<see cref="FixesInjectionStartupFilter.Inject"/>). Embedded as the build strips it (every script a plugin embeds:
    /// tools/strip-scripts.targets), read once and compressed once (at start-up: <see cref="PrepareScript"/>); sent
    /// Brotli-compressed where the device takes br and doesn't rank gzip above it, else gzipped where it takes gzip.
    /// </summary>
    [HttpGet("fixes.js")]
    [AllowAnonymous]
    public ActionResult GetScript() => ScriptFor(HttpContext) is { } body ? File(body, ScriptType) : NotFound();

    /// <summary>The script's bytes as the device takes them, with the answer's headers for them set; null when the plugin's resources lack it.</summary>
    internal static byte[]? ScriptFor(HttpContext context)
    {
        if (Script.Value is not { } script)
        {
            return null;
        }

        var headers = context.Response.Headers;

        // Another version's (a page from just before an update) gets this script too, but not to keep: a device would run it as
        // that version's once the plugin is put back to it.
        headers.CacheControl = context.Request.Query["v"] == FixesInjectionStartupFilter.Version ? "public, max-age=31536000, immutable" : "no-cache";
        headers.Vary = "Accept-Encoding";
        var acceptEncoding = context.Request.Headers.AcceptEncoding.ToString();
        if (AcceptsBrotli(acceptEncoding))
        {
            headers.ContentEncoding = "br";
            return script.Brotli;
        }

        if (AcceptsGzip(acceptEncoding))
        {
            headers.ContentEncoding = "gzip";
            return script.Gzipped;
        }

        return script.Plain;
    }

    /// <summary>Whether an Accept-Encoding header takes gzip, by name or "*" (and doesn't refuse it with q=0). Pure, for tests.</summary>
    public static bool AcceptsGzip(string acceptEncoding) => Quality(acceptEncoding, "gzip", true) > 0;

    /// <summary>Whether an Accept-Encoding header takes Brotli by name (not refused with q=0), at least as gladly as gzip; "*" is left to gzip, which every device decodes. Pure, for tests.</summary>
    public static bool AcceptsBrotli(string acceptEncoding)
    {
        var brotli = Quality(acceptEncoding, "br", false);
        return brotli > 0 && brotli >= Quality(acceptEncoding, "gzip", true);
    }

    // The coding's q, else (with star) "*"'s, wherever each is in the header: 0 where neither is there.
    private static double Quality(string acceptEncoding, string coding, bool star)
    {
        double? named = null, any = null;
        foreach (var part in acceptEncoding.Split(','))
        {
            var bits = part.Split(';');
            var name = bits[0].Trim();
            var isNamed = name.Equals(coding, StringComparison.OrdinalIgnoreCase);
            if (!isNamed && !(star && name == "*"))
            {
                continue;
            }

            var q = 1.0;
            foreach (var bit in bits.Skip(1))
            {
                var pair = bit.Split('=', 2);
                if (pair.Length == 2 && pair[0].Trim().Equals("q", StringComparison.OrdinalIgnoreCase)
                    && double.TryParse(pair[1].Trim(), NumberStyles.AllowDecimalPoint, CultureInfo.InvariantCulture, out var value))
                {
                    q = value;
                }
            }

            if (isNamed)
            {
                named ??= q;
            }
            else
            {
                any ??= q;
            }
        }

        return named ?? any ?? 0;
    }

    /// <summary>Reads and compresses the script now, so the first device to ask for it doesn't wait (Brotli at its smallest takes a moment on a small server).</summary>
    public static void PrepareScript() => _ = Script.Value;

    private static readonly Lazy<ScriptBytes?> Script = new(() =>
    {
        using var stream = Assembly.GetExecutingAssembly().GetManifestResourceStream(typeof(Plugin).Namespace + ".Web.fixes.js");
        if (stream is null)
        {
            return null;
        }

        var plain = new byte[stream.Length];
        stream.ReadExactly(plain);
        return new ScriptBytes(
            plain,
            Compress(plain, s => new GZipStream(s, CompressionLevel.SmallestSize, true)),
            Compress(plain, s => new BrotliStream(s, CompressionLevel.SmallestSize, true)));
    });

    private static byte[] Compress(byte[] data, Func<Stream, Stream> compressor)
    {
        using var output = new MemoryStream();
        using (var compressing = compressor(output))
        {
            compressing.Write(data, 0, data.Length);
        }

        return output.ToArray();
    }

    private sealed record ScriptBytes(byte[] Plain, byte[] Gzipped, byte[] Brotli);

    /// <summary>A device reports that a fix stepped in (not one made on the server alone: <see cref="FixInfo.OnServer"/>, a 400).</summary>
    /// <remarks>Also from a user whose access schedule has ended: parental-refusal steps in for exactly them.</remarks>
    [HttpPost("Applied")]
    [Authorize(Policy = Policies.IgnoreParentalControl)]
    public ActionResult Applied([FromBody] AppliedReport report)
    {
        return Record(report, User.FindFirstValue(Claims.Device), User.FindFirstValue(Claims.Client)) ? NoContent() : BadRequest();
    }

    /// <summary>A device reports every fix that stepped in since its last report, in one request a minute (0.24; scripts loaded before then send <see cref="Applied"/>).</summary>
    /// <remarks>One report per fix, so at most every fix. Each known fix is counted, once (a fix named again isn't: one request counts no more than <see cref="Applied"/> would for each), except one made on the server alone (<see cref="FixInfo.OnServer"/>), never counted from a report; a 400 when any wasn't, which the device doesn't send again.</remarks>
    [HttpPost("AppliedAll")]
    [Authorize(Policy = Policies.IgnoreParentalControl)]
    public ActionResult AppliedAll([FromBody] List<AppliedReport> reports)
    {
        if (reports is null || reports.Count == 0 || reports.Count > FixCatalog.All.Count)
        {
            return BadRequest();
        }

        string? device = User.FindFirstValue(Claims.Device), client = User.FindFirstValue(Claims.Client);
        var all = true;
        var named = new HashSet<string>(StringComparer.Ordinal);
        foreach (var report in reports)
        {
            all &= report?.Fix is { } fix && named.Add(fix) && Record(report, device, client);
        }

        return all ? NoContent() : BadRequest();
    }

    // device and client: Jellyfin's claims for the request, not the report's own fields. They are the sign-in's only where
    // the request's Authorization header names none: Jellyfin 12.4 reads DeviceId, Device and Client from each request's
    // header first (AuthorizationContext.cs lines 86-88 and 146-149), so a signed-in user can name any device.
    private bool Record(AppliedReport? report, string? device, string? client) =>
        report is { Fix: { Length: > 0 } fix } && FromDevice(fix) && _log.Record(fix, device, client, report.Detail, null, report.Count ?? 1);

    // A report a device may make: none of a fix made on the server alone, which counts and checks itself, nor a clean of
    // one whose clean passes the server records. Any signed-in user can post a report, and such a one could retire the
    // fix or count for it. result: a check's.
    private static bool FromDevice(string fix, string? result = null) => FixCatalog.Find(fix) switch
    {
        { OnServer: true } => false,
        { CleanOnServer: true } => CheckResult.Read(result) != CheckResult.Clean,
        _ => true // unknown ids too: the log and retirement refuse them, as they do unknown results
    };

    /// <summary>A device checking a fix after a Jellyfin upgrade reports what it saw (as Applied, also outside an access schedule; not for a fix made on the server alone, nor a clean pass the server records itself: a 400).</summary>
    /// <remarks>A clean pass or a fixed that needs someone else to agree is taken all the same (a 204): the device has nothing to send again.</remarks>
    [HttpPost("Checked")]
    [Authorize(Policy = Policies.IgnoreParentalControl)]
    public ActionResult Checked([FromBody] CheckedReport report)
    {
        if (report is not { Fix: { Length: > 0 } fix, Result: { Length: > 0 } result } || !FromDevice(fix, result))
        {
            return BadRequest();
        }

        var by = new Reporter(User.FindFirstValue(Claims.UserId), User.IsInRole(Claims.Administrator));
        var ok = _retirement.Report(fix, result, User.FindFirstValue(Claims.DeviceId), User.FindFirstValue(Claims.Device), report.Detail, by);
        return ok ? NoContent() : BadRequest();
    }

    /// <summary>An admin turns a watched or retired fix back on.</summary>
    [HttpPost("Restore")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public ActionResult Restore([FromQuery] string fix)
    {
        return !string.IsNullOrEmpty(fix) && _retirement.Restore(fix) ? NoContent() : BadRequest();
    }

    [HttpGet("Status")]
    [Authorize(Policy = Policies.RequiresElevation)]
    public ActionResult<IReadOnlyList<FixStatus>> Status()
    {
        return Ok(Combine(_log.Status(), _retirement));
    }

    /// <summary>The log's view of each fix with retirement's. Pure, for tests.</summary>
    public static IReadOnlyList<FixStatus> Combine(IReadOnlyList<FixStatus> log, FixRetirement retirement)
    {
        var states = retirement.Snapshot();
        var version = retirement.JellyfinVersion;
        var auto = Plugin.Config.AutoRetire;
        var allOff = retirement.OffSince;
        return log.Select(f =>
        {
            f = f with { JellyfinVersion = version, AutoRetire = auto, AllOffSince = allOff, SettingsUnread = !Plugin.SettingsRead };
            return states.TryGetValue(f.Id, out var s)
                ? f with
                {
                    Mode = (auto ? s.Mode : FixMode.Active).ToString(),
                    Since = s.Since,
                    Until = s.Until,
                    Clean = s.Clean,
                    CleanDays = s.CleanDays.Count,
                    CleanDevices = s.LastCleanByDevice.Count,
                    NeedsAgreement = s.NeedsAgreement,
                    Reason = s.Reason
                }
                : f;
        }).ToList();
    }
}

/// <summary>Jellyfin's own claim names (Jellyfin.Api's InternalClaimTypes, which plugins don't reference).</summary>
internal static class Claims
{
    /// <summary>The role Jellyfin gives an administrator's sign-in, and an API key's (its UserRoles.Administrator).</summary>
    public const string Administrator = "Administrator";
    public const string UserId = "Jellyfin-UserId";
    public const string DeviceId = "Jellyfin-DeviceId";
    public const string Device = "Jellyfin-Device";
    public const string Client = "Jellyfin-Client";
}

public sealed class AppliedReport
{
    public string Fix { get; set; } = string.Empty;

    /// <summary>Gets or sets the latest detail.</summary>
    public string? Detail { get; set; }

    /// <summary>Gets or sets how many times the fix stepped in since the device's last report (0.11; none means once).</summary>
    public int? Count { get; set; }
}

public sealed class CheckedReport
{
    public string Fix { get; set; } = string.Empty;

    /// <summary>Gets or sets one of clean, bug, fixed (or an older script's native, jellyfin-own).</summary>
    public string Result { get; set; } = string.Empty;

    public string? Detail { get; set; }
}
