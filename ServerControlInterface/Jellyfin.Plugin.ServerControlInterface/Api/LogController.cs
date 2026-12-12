using System;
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
        var dir = new DirectoryInfo(_paths.LogDirectoryPath);
        if (!dir.Exists)
        {
            return Array.Empty<LogFileLine>();
        }

        return LogReader.Ordered(dir.EnumerateFiles().Where(f => LogReader.SafeName(f.Name))
            .Select(f => new LogFileLine { Name = f.Name, Size = f.Length, ModifiedUtc = f.LastWriteTimeUtc, Kind = LogReader.KindOf(f.Name) })).ToArray();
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
            LogPage page;
            using (var stream = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
            {
                page = LogReader.Read(stream, name, LogReader.MinLevel(level), q, before, after, Math.Clamp(limit ?? 200, 1, MaxLimit));
            }

            if (after is not null)
            {
                page.Newest = NewestServerLog();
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
    /// are sorted out first and only the server's few logs are looked at, not every conversion's (FFmpeg) log as
    /// <see cref="Files"/> does.
    /// </summary>
    private string? NewestServerLog()
    {
        var dir = _paths.LogDirectoryPath;
        if (!Directory.Exists(dir))
        {
            return null;
        }

        return LogReader.Newest(Directory.EnumerateFiles(dir).Select(f => Path.GetFileName(f))
            .Where(n => LogReader.SafeName(n) && LogReader.KindOf(n) == "server")
            .Select(n => new LogFileLine { Name = n, ModifiedUtc = System.IO.File.GetLastWriteTimeUtc(Path.Combine(dir, n)), Kind = "server" }));
    }
}
