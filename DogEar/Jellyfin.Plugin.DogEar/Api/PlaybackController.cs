using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.DogEar.Library;
using Jellyfin.Plugin.DogEar.Metadata;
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
/// Playing a book on the calling device (or another of the user's), commands to its player, what it plays now,
/// and the player's diagnostics reports.
/// </summary>
public sealed class PlaybackController : AudiobooksControllerBase
{
    private static readonly RateGate DiagnosticsGate = new(TimeSpan.FromMinutes(1));
    private readonly ILogger<PlaybackController> _logger;

    public PlaybackController(BookService books, IUserManager users, ILogger<PlaybackController> logger)
        : base(books, users)
    {
        _logger = logger;
    }

    /// <summary>
    /// Starts (or resumes) a book on the calling device. Optional: chapterIndex, bookPositionTicks, fromStart.
    /// </summary>
    [HttpPost("Books/{id}/Play")]
    public async Task<ActionResult<PlayPlanDto>> Play(
        [FromRoute] Guid id,
        [FromQuery] int? chapterIndex,
        [FromQuery] long? bookPositionTicks,
        [FromQuery] bool fromStart = false,
        [FromQuery] string? sessionId = null,
        [FromQuery] bool deliver = true,
        CancellationToken ct = default)
    {
        var (user, book, error) = Resolve(id);
        if (error is not null)
        {
            return error;
        }

        // From the beginning: the listener's place is cleared once the book really starts on the device asked, not now.
        // Any other play of the book drops one still waiting.
        if (!fromStart)
        {
            Books.CancelStartOver(book!, user!);
        }

        var plan = Books.BuildPlan(book!, user!, chapterIndex, bookPositionTicks, fromStart);
        if (!deliver)
        {
            // The client starts playback itself (the Android app can); only the plan is needed.
            if (fromStart)
            {
                Books.AwaitStartOver(book!, user!, User.FindFirst(DeviceIdClaim)?.Value);
            }

            Books.RecordIntent(user!.Id, plan);
            return Ok(plan);
        }

        // Default: the device that made this request. Optionally another of the user's sessions ("play on").
        var session = string.IsNullOrEmpty(sessionId)
            ? Books.FindSession(user!.Id, User.FindFirst(DeviceIdClaim)?.Value)
            : Books.FindSessionById(user!.Id, sessionId);

        try
        {
            if (session is null)
            {
                plan.Error = "No active session found for this device.";
                return Ok(plan);
            }

            if (fromStart)
            {
                Books.AwaitStartOver(book!, user, session.DeviceId); // before the send: the start can come back first
            }

            await Books.SendPlanAsync(session, user.Id, plan, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "DogEar: could not start '{Title}' on {Device}", book!.Title, session!.DeviceName);
            plan.Error = ex.Message;
        }
        finally
        {
            // Not delivered: a "Play from beginning" lapses now, so a later start of the book some other way (Jellyfin's
            // own Resume, another device) doesn't clear the listener's place.
            if (!plan.Sent)
            {
                Books.CancelStartOver(book!, user!);
            }
        }

        return Ok(plan);
    }

    /// <summary>Seek / stop / pause etc. on the calling device's player.</summary>
    [HttpPost("Control")]
    public async Task<ActionResult> Control([FromBody] ControlRequest request, CancellationToken ct)
    {
        var user = CurrentUser();
        if (user is null)
        {
            return Unauthorized();
        }

        if (!Enum.TryParse<PlaystateCommand>(request.Command, true, out var cmd))
        {
            return BadRequest("Unknown command");
        }

        var session = Books.FindSession(user.Id, User.FindFirst(DeviceIdClaim)?.Value);
        if (session is null)
        {
            return NotFound("No active session for this device");
        }

        if (!BookService.IsReachable(session))
        {
            return StatusCode(StatusCodes.Status409Conflict, "not-connected"); // the client reconnects and retries
        }

        await Books.SendPlaystateAsync(session, cmd, request.PositionTicks, ct).ConfigureAwait(false);
        return NoContent();
    }

    /// <summary>What the calling device is playing, mapped to a book when it is one.</summary>
    [HttpGet("NowPlaying")]
    public ActionResult<NowPlayingDto> NowPlaying()
    {
        var user = CurrentUser();
        if (user is null)
        {
            return Unauthorized();
        }

        var dto = new NowPlayingDto();
        var session = Books.FindSession(user.Id, User.FindFirst(DeviceIdClaim)?.Value);
        var item = session?.FullNowPlayingItem;
        if (session is null || item is null)
        {
            return Ok(dto);
        }

        dto.IsPlaying = true;
        dto.ItemId = item.Id;
        dto.PositionTicks = session.PlayState?.PositionTicks ?? 0;
        dto.IsPaused = session.PlayState?.IsPaused ?? false;
        var book = Books.Index.FindByAnyId(item.Id);
        if (book is not null)
        {
            dto.BookId = book.Id;
            dto.FileIndex = book.IndexOf(item.Id);
        }

        return Ok(dto);
    }

    /// <summary>
    /// A device's recent playback events, written to Jellyfin's log so intermittent problems can be traced.
    /// Sent by the player when a book fails to start or the audio element reports an error. At most one report per
    /// device a minute, each line on its own (control characters in the text are blanked, so it can't forge log lines).
    /// </summary>
    [HttpPost("Diagnostics")]
    public ActionResult Diagnostics([FromBody] DiagnosticsRequest request)
    {
        var user = CurrentUser();
        if (user is null)
        {
            return Unauthorized();
        }

        var deviceId = User.FindFirst(DeviceIdClaim)?.Value;
        if (!DiagnosticsGate.TryPass(user.Id + "|" + deviceId, DateTime.UtcNow))
        {
            return StatusCode(StatusCodes.Status429TooManyRequests);
        }

        var session = Books.FindSession(user.Id, deviceId);
        var events = string.Join('\n', (request.Events ?? Array.Empty<string>()).OfType<string>().TakeLast(150).Select(e => LogText.Clean(e, 300)));
        _logger.LogWarning(
            "DogEar diagnostics from {Device} ({Client} {Version}, user {User}): {Reason}\n{Agent}\n{Events}",
            LogText.Clean(session?.DeviceName ?? "unknown device", 100),
            session?.Client,
            session?.ApplicationVersion,
            user.Username,
            LogText.Clean(request.Reason, 200),
            LogText.Clean(request.UserAgent, 300),
            events);
        return NoContent();
    }
}
