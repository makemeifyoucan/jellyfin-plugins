using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using Jellyfin.Plugin.ServerControlInterface.Logs;
using MediaBrowser.Common.Api;
using MediaBrowser.Common.Configuration;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.ServerControlInterface.Api;

/// <summary>Jellyfin's log files, read as entries: under /ServerControlInterface/Log, administrators only.</summary>
[ApiController]
[CurrentCopy]
[Route("ServerControlInterface")]
[Authorize(Policy = Policies.RequiresElevation)]
public sealed class LogController : ControllerBase
{
    public const int MaxLimit = 1000;

    private readonly IApplicationPaths _paths;
    private readonly ILogger<LogController> _logger;

    public LogController(IApplicationPaths paths, ILogger<LogController> logger)
    {
        _paths = paths;
        _logger = logger;
    }

    /// <summary>The log files, newest first.</summary>
    [HttpGet("Log/Files")]
    public ActionResult<LogFileLine[]> Files()
    {
        Response.Headers.CacheControl = "no-store";
        return LogReader.Ordered(LogFiles(_ => true)).ToArray();
    }

    /// <summary>
    /// A file's entries, newest first, at least the level asked and with the words asked: the newest ones, those
    /// before an entry (paging back), or those from an entry on (following). No file: the newest of Jellyfin's logs.
    /// </summary>
    [HttpGet("Log")]
    public ActionResult<LogPage> Read([FromQuery] string? file, [FromQuery] string? level, [FromQuery] string? q, [FromQuery] long? before, [FromQuery] long? after, [FromQuery] int? limit)
    {
        Response.Headers.CacheControl = "no-store";
        var name = string.IsNullOrEmpty(file) ? NewestServerLog() : file;
        if (name is null)
        {
            return new LogPage();
        }

        if (!LogReader.SafeName(name))
        {
            return BadRequest("Not a log file.");
        }

        var path = Path.Combine(_paths.LogDirectoryPath, name);
        if (!System.IO.File.Exists(path))
        {
            return NotFound();
        }

        if (q is { Length: > 200 })
        {
            q = q[..200];
        }

        try
        {
            using var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            var page = LogReader.Read(stream, name, LogReader.MinLevel(level), q, before, after, Math.Clamp(limit ?? 200, 1, MaxLimit));
            if (after is not null)
            {
                page.Newest = string.IsNullOrEmpty(file) ? name : NewestServerLog();
            }

            return page;
        }
        catch (IOException ex)
        {
            _logger.LogWarning(ex, "Server Control Interface: couldn't read {File}", name);
            return Problem("The log file couldn't be read.", statusCode: 500);
        }
    }

    /// <summary>
    /// The newest of Jellyfin's own logs, or null. Asked at every follow (every 2 s while a page follows), so the names
    /// are sorted out first: only the server's few logs have their size and write time read, not every conversion's
    /// (FFmpeg) log as <see cref="Files"/> does.
    /// </summary>
    private string? NewestServerLog() => LogReader.Newest(LogFiles(name => LogReader.KindOf(name) == "server"));

    /// <summary>
    /// The log files whose names pass <paramref name="keep"/>, each one's size and write time read only then: from
    /// names, as DirectoryInfo.EnumerateFiles reads every file's as it lists it. A file gone since it was listed (Jellyfin's
    /// cleanup of old logs) is left out, rather than failing the listing.
    /// </summary>
    private IEnumerable<LogFileLine> LogFiles(Func<string, bool> keep)
    {
        var dir = _paths.LogDirectoryPath;
        return Directory.Exists(dir)
            ? Directory.EnumerateFiles(dir).Select(f => Path.GetFileName(f)).Where(n => LogReader.SafeName(n) && keep(n))
                .Select(n => new FileInfo(Path.Combine(dir, n))).Where(f => f.Exists) // one read: Exists, Length and the time
                .Select(f => new LogFileLine { Name = f.Name, Size = f.Length, ModifiedUtc = f.LastWriteTimeUtc, Kind = LogReader.KindOf(f.Name) })
            : Array.Empty<LogFileLine>();
    }
}
