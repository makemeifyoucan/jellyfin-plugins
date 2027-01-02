using System;
using System.Collections.Concurrent;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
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

    // What couldn't be read when last asked for, and why: logged once, not at every follow (every 2 s), into that same log.
    private static readonly ConcurrentDictionary<string, string> Failing = new();

    private readonly IApplicationPaths _paths;
    private readonly DriveReads _drives;
    private readonly ILogger<LogController> _logger;

    public LogController(IApplicationPaths paths, DriveReads drives, ILogger<LogController> logger)
    {
        _paths = paths;
        _drives = drives;
        _logger = logger;
    }

    /// <summary>The log files, newest first. 504 when the drive or share they are on doesn't answer.</summary>
    [HttpGet("Log/Files")]
    public Task<ActionResult<LogFileLine[]>> Files()
    {
        Response.Headers.CacheControl = "no-store";
        var paths = _paths; // the read holds on to these alone: one on a silent drive would keep this request's controller
        return AnswerAsync("log files", heard => LogReader.Ordered(LogReader.Files(paths.LogDirectoryPath, _ => true, heard)).ToArray());
    }

    /// <summary>
    /// A file's entries, newest first, at least the level asked and with the words asked: the newest ones, those
    /// before an entry (paging back), or those from an entry on (following); with that entry's mark, or that of one known from
    /// before (last), whether it is still there. Or that the file is gone. No file: the newest of Jellyfin's logs. 504 when the drive or share they are on doesn't answer.
    /// </summary>
    [HttpGet("Log")]
    public async Task<ActionResult<LogPage>> Read([FromQuery] string? file, [FromQuery] string? level, [FromQuery] string? q, [FromQuery] long? before, [FromQuery] long? after, [FromQuery] int? limit, [FromQuery] string? mark, [FromQuery] long? last)
    {
        Response.Headers.CacheControl = "no-store";
        file = string.IsNullOrEmpty(file) ? null : file;
        if (file is not null && !LogReader.SafeName(file))
        {
            return BadRequest("Not a log file.");
        }

        if (q is { Length: > 200 })
        {
            q = q[..200];
        }

        var paths = _paths; // as in Files
        LogPage ReadFile(Action heard)
        {
            var name = file ?? NewestServerLog(paths, heard);
            if (name is null)
            {
                return new LogPage();
            }

            using var stream = Open(Path.Combine(paths.LogDirectoryPath, name));
            if (stream is null)
            {
                return new LogPage { Gone = true, Newest = NewestServerLog(paths, heard) };
            }

            heard();
            var read = LogReader.Read(stream, name, LogReader.MinLevel(level), q, before, after, Math.Clamp(limit ?? 200, 1, MaxLimit), mark, heard, last);
            if (after is not null)
            {
                read.Newest = file is null ? name : NewestServerLog(paths, heard, name);
            }

            return read;
        }

        return await AnswerAsync("log " + (file ?? "(the newest)"), ReadFile).ConfigureAwait(false);
    }

    // What a read of the log's drive gives. A silent drive is answered (504) as a proxy in front of Jellyfin
    // answers a request that takes too long: the page says the same of both.
    private async Task<ActionResult<T>> AnswerAsync<T>(string what, Func<Action, T> read)
    {
        try
        {
            var found = await _drives.ReadAsync(what, read).ConfigureAwait(false);
            Failing.TryRemove(what, out _);
            return found;
        }
        catch (DriveSilentException ex)
        {
            return Problem(ex.Message, statusCode: 504);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            if (!Failing.TryGetValue(what, out var told) || told != ex.Message)
            {
                Failing[what] = ex.Message;
                _logger.LogWarning(ex, "Server Control Interface: couldn't read the {What}", what);
            }

            return Problem("The log couldn't be read.", statusCode: 500);
        }
    }

    // Null when the file isn't there. Its folder away (an unmounted share's) is a failure. (File.Exists would say no to both,
    // and to one that couldn't be asked about.)
    private static FileStream? Open(string path)
    {
        try
        {
            return new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
        }
        catch (Exception ex) when (ex is FileNotFoundException or PathTooLongException)
        {
            return null;
        }
    }

    /// <summary>
    /// The newest of Jellyfin's own logs, or null. Asked at every follow (every 2 s while a page follows), so the names
    /// are sorted out first: only the server's few logs have their size and write time read, not every conversion's
    /// (FFmpeg) log as <see cref="Files"/> does.
    /// </summary>
    private static string? NewestServerLog(IApplicationPaths paths, Action heard, string? followed = null)
        => LogReader.Newest(LogReader.Files(paths.LogDirectoryPath, name => LogReader.KindOf(name) == "server", heard), followed);
}
