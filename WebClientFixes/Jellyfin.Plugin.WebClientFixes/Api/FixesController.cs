using System;
using System.Collections.Generic;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Linq;
using System.Reflection;
using System.Security.Claims;
using System.Text;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using MediaBrowser.Common.Api;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace Jellyfin.Plugin.WebClientFixes.Api;

/// <summary>The device script, devices' reports, and the status for the settings page.</summary>
[ApiController]
[Route("WebClientFixes")]
[CurrentCopy]
public sealed class FixesController : ControllerBase
{
    private readonly FixLog _log;
    private readonly FixRetirement _retirement;

    public FixesController(FixLog log, FixRetirement retirement)
    {
        _log = log;
        _retirement = retirement;
    }

    /// <summary>
    /// The device-side script. Asked for with ?v=&lt;version&gt;, so a copy never changes (the fixes it runs come in the
    /// script tag's data attributes, not the URL). Read once, as <see cref="StripComments"/> leaves it, and compressed once
    /// (at start-up: <see cref="PrepareScript"/>); sent Brotli-compressed where the device takes br, else gzipped where it
    /// takes gzip.
    /// </summary>
    [HttpGet("fixes.js")]
    [AllowAnonymous]
    public ActionResult GetScript()
    {
        var script = Script.Value;
        if (script is null)
        {
            return NotFound();
        }

        Response.Headers.CacheControl = Request.Query.ContainsKey("v") ? "public, max-age=31536000, immutable" : "no-cache";
        Response.Headers.Vary = "Accept-Encoding";
        var acceptEncoding = Request.Headers.AcceptEncoding.ToString();
        if (AcceptsBrotli(acceptEncoding))
        {
            Response.Headers.ContentEncoding = "br";
            return File(script.Brotli, "application/javascript; charset=utf-8");
        }

        if (AcceptsGzip(acceptEncoding))
        {
            Response.Headers.ContentEncoding = "gzip";
            return File(script.Gzipped, "application/javascript; charset=utf-8");
        }

        return File(script.Plain, "application/javascript; charset=utf-8");
    }

    /// <summary>Whether an Accept-Encoding header takes gzip, by name or "*" (and doesn't refuse it with q=0). Pure, for tests.</summary>
    public static bool AcceptsGzip(string acceptEncoding) => Accepts(acceptEncoding, "gzip", true);

    /// <summary>Whether an Accept-Encoding header takes Brotli by name (not refused with q=0); "*" is left to gzip, which every device decodes. Pure, for tests.</summary>
    public static bool AcceptsBrotli(string acceptEncoding) => Accepts(acceptEncoding, "br", false);

    /// <summary>
    /// The script as sent: without its whole-line comments (lines whose first non-blank characters are // and that hold
    /// only comments), the /* ... */ block it opens with (when nothing but white space and comments follows its */ on
    /// that line; a block that stays keeps its own lines starting with //, one of which may hold its */), blank lines
    /// and the spaces around each line (its indentation, a quarter of its size); every line break of what is left
    /// stays, so automatic semicolons fall as written. fixes.js is ES5 with no line continuations, so no string spans
    /// lines and none of that is inside one. tools/check-served.js fails every comment over lines but a dropped opening
    /// block, in a build that runs the tests (./build.sh without --no-tests), so a kept block's // lines stay only so
    /// the result parses, and a later comment's */ on a // line, which goes, fails that build. Pure, for tests.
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

    // The coding's q, else (with star) "*"'s, wherever each is in the header: taken unless it is 0 or neither is there.
    private static bool Accepts(string acceptEncoding, string coding, bool star)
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

        return (named ?? any ?? 0) > 0;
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

        using var reader = new StreamReader(stream, Encoding.UTF8);
        var plain = Encoding.UTF8.GetBytes(StripComments(reader.ReadToEnd()));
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

    // device and client: the session's sign-in's, not the report's.
    private bool Record(AppliedReport? report, string? device, string? client) =>
        report is { Fix: { Length: > 0 } fix } && FromDevice(fix) && _log.Record(fix, device, client, report.Detail, null, report.Count ?? 1);

    // A fix a device may report: not one made on the server alone, which counts and checks itself (a report of it, from
    // any signed-in user, could retire it or count it). Unknown ids are left to the log and retirement, which refuse them.
    private static bool FromDevice(string fix) => FixCatalog.Find(fix) is not { OnServer: true };

    /// <summary>A device checking a fix after a Jellyfin upgrade reports what it saw (as Applied, also outside an access schedule; not for a fix made on the server alone, a 400).</summary>
    [HttpPost("Checked")]
    [Authorize(Policy = Policies.IgnoreParentalControl)]
    public ActionResult Checked([FromBody] CheckedReport report)
    {
        if (report is not { Fix: { Length: > 0 } fix, Result: { Length: > 0 } result } || !FromDevice(fix))
        {
            return BadRequest();
        }

        var ok = _retirement.Record(fix, result, User.FindFirstValue(Claims.DeviceId), User.FindFirstValue(Claims.Device), report.Detail);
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
        return log.Select(f =>
        {
            f = f with { JellyfinVersion = version, AutoRetire = auto };
            return states.TryGetValue(f.Id, out var s)
                ? f with
                {
                    Mode = (auto ? s.Mode : FixMode.Active).ToString(),
                    Since = s.Since,
                    Until = s.Until,
                    Clean = s.Clean,
                    CleanDays = s.CleanDays.Count,
                    CleanDevices = s.LastCleanByDevice.Count,
                    Reason = s.Reason
                }
                : f;
        }).ToList();
    }
}

/// <summary>Jellyfin's own claim names (Jellyfin.Api's InternalClaimTypes, which plugins don't reference).</summary>
internal static class Claims
{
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
