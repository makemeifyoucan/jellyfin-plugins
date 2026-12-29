using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.DogEar.Library;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Session;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Api;

/// <summary>
/// Playing a book on the calling device (or another of the user's), commands to its player, what it plays now,
/// and the player's diagnostics reports.
/// </summary>
public sealed class PlaybackController : DogEarControllerBase
{
    // What Diagnostics keeps, 150 events of 300 characters, at 6 bytes a character at most in JSON (a \uXXXX escape).
    private const int DiagnosticsBodyLimit = 150 * 300 * 6 + 30_000;

    private static readonly RateGate DiagnosticsGate = new(TimeSpan.FromMinutes(1));
    private readonly ILogger<PlaybackController> _logger;

    public PlaybackController(BookService books, IUserManager users, ILogger<PlaybackController> logger)
        : base(books, users)
    {
        _logger = logger;
    }

    /// <summary>
    /// Whether the book went on elsewhere while the calling device's player sat paused, for so many milliseconds: its Play
    /// then goes on from there (<see cref="PlayAsync"/>). Elsewhere is another device, or another page of this one when
    /// the asking page names itself as its player's plays do (<see cref="Playback.PlaybackMonitor.PageOf"/>).
    /// </summary>
    [HttpGet("Books/{id}/Elsewhere")]
    public ActionResult<ElsewhereDto> Elsewhere([FromRoute] Guid id, [FromQuery] long pausedMs, [FromQuery] string? page = null)
    {
        // The player's clock can be off by anything: from none to a year.
        var paused = TimeSpan.FromMilliseconds(Math.Clamp(pausedMs, 0, 365L * 24 * 60 * 60 * 1000));
        return TryResolve(id, out var user, out var book, out var error)
            ? Ok(new ElsewhereDto { Moved = Books.MovedElsewhere(book, user, DeviceId, paused, page) })
            : error;
    }

    /// <summary>
    /// The listener picked this item in Jellyfin's own lists or queue, and this device is about to play it, or the one of
    /// <paramref name="sessionId"/>, which it controls: a book's file, or a disc's folder in it, which plays from its first
    /// file. The book's own folder is a plain Play, and so is one disc that holds all of it. Nothing for an item of no book,
    /// or a player that is no session: a page can't always tell. <paramref name="from"/>: where in the file it is to start.
    /// <paramref name="playing"/>: a place in the file was picked that plays there already: its player only moves, and nothing
    /// starts. <paramref name="page"/>: the page whose player that is, as for <see cref="Elsewhere"/>: another tab of the device can
    /// play the file too.
    /// </summary>
    [HttpPost("Picked/{itemId}")]
    public ActionResult Picked([FromRoute] Guid itemId, [FromQuery] string? sessionId = null, [FromQuery] long? from = null, [FromQuery] bool playing = false, [FromQuery] string? page = null)
    {
        if (playing && !Books.AnyJustFinished)
        {
            return NoContent(); // told at every move in a file, and nothing to do for one but then (PickedAsItPlays)
        }

        if (!TryResolve(itemId, out var user, out var book, out var error))
        {
            return error is NotFoundResult ? NoContent() : error;
        }

        var session = SessionAsked(user, sessionId);
        if (session is null && !string.IsNullOrEmpty(sessionId))
        {
            return NoContent();
        }

        var device = string.IsNullOrEmpty(sessionId) ? DeviceId : session?.DeviceId;
        var file = book.IndexOf(itemId);
        if (file < 0 && itemId != book.Id && book.Files.Where(f => f.ParentId == itemId).ToList() is { Count: > 0 } inside && inside.Count < book.Files.Count)
        {
            file = book.IndexOf(inside[0].Id);
        }

        foreach (var listener in Listeners(user, session))
        {
            if (file < 0)
            {
                Books.DropPick(listener.Id, book, device);
            }
            else if (playing)
            {
                Books.PickedAsItPlays(listener, book.Files[file], device, page);
            }
            else
            {
                Books.NotePick(listener.Id, book, file, null, device, from ?? 0);
                if (from is { } start)
                {
                    Books.NoteAsked(listener, book.Files[file], start, device, picked: true);
                }
            }
        }

        return NoContent();
    }

    /// <summary>
    /// Starts (or resumes) a book on the calling device. Optional: chapterIndex, bookPositionTicks, fromStart. fileId and
    /// positionTicks: where the page has that chapter or place, which counts before the other two; bookPositionTicks then
    /// stands in for a file the book no longer has (<see cref="BookService.BuildPlan"/>).
    /// pressed: Next, Previous or the player itself came to that chapter, the listener didn't pick it
    /// (<see cref="BookService.NotePick"/>).
    /// </summary>
    [HttpPost("Books/{id}/Play")]
    public async Task<ActionResult<PlayPlanDto>> PlayAsync(
        [FromRoute] Guid id,
        [FromQuery] int? chapterIndex,
        [FromQuery] long? bookPositionTicks,
        [FromQuery] bool fromStart = false,
        [FromQuery] string? sessionId = null,
        [FromQuery] bool deliver = true,
        [FromQuery] bool pressed = false,
        [FromQuery] Guid? fileId = null,
        [FromQuery] long positionTicks = 0,
        CancellationToken ct = default)
    {
        if (!TryResolve(id, out var user, out var book, out var error, sameFiles: chapterIndex is not null || (fileId is not null && bookPositionTicks is null)))
        {
            return error;
        }

        if (pressed && fileId is Guid known && book.IndexOf(known) < 0)
        {
            // Next into a file with a new id (renamed or converted as the book plays): by its number, as nobody picked one
            // from a list, or could pick again on a locked phone.
            fileId = null;
        }

        var plan = Books.BuildPlan(book, user, chapterIndex, bookPositionTicks, fromStart, fileId, positionTicks);
        if (plan.Error is not null)
        {
            return Ok(plan); // nothing to start: the page says why
        }

        var picked = !pressed && !fromStart && (chapterIndex is not null || bookPositionTicks is not null || fileId is not null);
        if (!deliver)
        {
            // The page starts playback itself, in DogEar's player: only the plan is needed.
            AwaitStart(book, user, plan, fromStart, picked, Books.FindSession(user.Id, DeviceId), DeviceId);
            Books.RecordIntent(user.Id, plan);
            return Ok(plan);
        }

        // Default: the device that made this request. Optionally another of the user's sessions ("play on").
        var session = SessionAsked(user, sessionId);
        Action? takeBack = null;
        try
        {
            if (session is null)
            {
                plan.Error = "No active session found for this device.";
                return Ok(plan);
            }

            takeBack = AwaitStart(book, user, plan, fromStart, picked, session, session.DeviceId); // before the send: the start can come back first
            await Books.SendPlanAsync(session, user.Id, plan, ct).ConfigureAwait(false);
        }
        catch (Exception ex) when (ex is not OperationCanceledException)
        {
            _logger.LogWarning(ex, "DogEar: could not start '{Title}' on {Device}", book.Title, LogText.Clean(session?.DeviceName, 100));
            plan.Error = "the server log says why."; // any user sees it: not the exception's own words
        }
        finally
        {
            // Not delivered: a "Play from beginning" lapses now, so a later start of the book some other way (Jellyfin's
            // own Resume, another device) doesn't clear the listener's place; nor is a pick one any more. What waited before
            // it waits on.
            if (!plan.Sent)
            {
                takeBack?.Invoke();
            }
        }

        return Ok(plan);
    }

    // What the book's start on that device finds waiting, instead of what waited there before. From the beginning: the
    // listener's place is cleared once the book really starts there, not now, and the "Play from beginning" is the asker's
    // alone. Returns what takes it back, for a play that can't be sent.
    private Action AwaitStart(Book book, User user, PlayPlanDto plan, bool fromStart, bool picked, SessionInfo? on, string? device)
    {
        var first = book.Files[plan.StartIndex]; // a book has one file or more
        var listeners = Listeners(user, on);
        var putBackWaiting = Books.SetWaitingAside(book, user, listeners, device);
        if (fromStart)
        {
            Books.AwaitStartOver(book, user, device, first.Id, plan.StartPositionTicks);
        }

        foreach (var listener in listeners)
        {
            Books.NoteAsked(listener, first, plan.StartPositionTicks, device, fromStart && listener == user);
            if (picked)
            {
                Books.NotePick(listener.Id, book, plan.StartIndex, plan.StartPositionTicks, device);
            }
        }

        return () =>
        {
            if (fromStart)
            {
                Books.CancelStartOver(book, user);
            }

            foreach (var listener in listeners)
            {
                Books.Unheard.NotSent(listener.Id, device, first.Id, plan.StartPositionTicks);
                if (picked)
                {
                    Books.DropPick(listener.Id, book, device);
                }
            }

            putBackWaiting();
        };
    }

    // The session asked for, or the calling device's.
    private SessionInfo? SessionAsked(User user, string? sessionId) =>
        string.IsNullOrEmpty(sessionId) ? Books.FindSession(user.Id, DeviceId) : Books.FindSessionById(user.Id, sessionId);

    // The user and those listening along in the session: Jellyfin saves its reports for them all (SessionManager.cs v12.4
    // lines 590-604).
    private List<User> Listeners(User user, SessionInfo? session) =>
        [user, .. (session?.AdditionalUsers ?? []).Select(a => Users.GetUserById(a.UserId)).OfType<User>()];

    /// <summary>Seek / stop / pause etc. on the calling device's player.</summary>
    [HttpPost("Control")]
    public async Task<ActionResult> ControlAsync([FromBody] ControlRequest request, CancellationToken ct)
    {
        var user = CurrentUser();
        if (user is null)
        {
            return Unauthorized();
        }

        // By name: TryParse also takes any number, and names joined by commas.
        if (!Enum.GetNames<PlaystateCommand>().Contains(request.Command, StringComparer.OrdinalIgnoreCase) || !Enum.TryParse<PlaystateCommand>(request.Command, true, out var cmd))
        {
            return BadRequest("Unknown command");
        }

        var session = Books.FindSession(user.Id, DeviceId);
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

    /// <summary>
    /// A device's recent playback events, written to Jellyfin's log so intermittent problems can be traced.
    /// Sent by the player when a book fails to start or the audio element reports an error. At most one report per
    /// device a minute, and ten per user (<see cref="RateGate"/>). The user agent and each event go on lines of their own
    /// that start with a mark, and their control characters are blanked, so the device's text can't start a line that
    /// reads as the server's own. The body is capped near what is kept (150 events of 300 characters), as Jellyfin caps a
    /// client's log (ClientLogController.cs v12.4 line 50), so a device can't make the server read megabytes to throw
    /// them away.
    /// </summary>
    [HttpPost("Diagnostics")]
    [RequestSizeLimit(DiagnosticsBodyLimit)]
    public ActionResult Diagnostics([FromBody] DiagnosticsRequest request)
    {
        var user = CurrentUser();
        if (user is null)
        {
            return Unauthorized();
        }

        var deviceId = DeviceId;
        if (!DiagnosticsGate.TryPass(user.Id, deviceId ?? string.Empty, DateTime.UtcNow))
        {
            return StatusCode(StatusCodes.Status429TooManyRequests);
        }

        var session = Books.FindSession(user.Id, deviceId);
        var events = string.Concat((request.Events ?? Array.Empty<string>()).OfType<string>().TakeLast(150).Select(e => "\n  | " + LogText.Clean(e, 300)));
        _logger.LogWarning(
            "DogEar diagnostics from {Device} ({Client} {Version}, user {User}): {Reason}\n  | {Agent}{Events}",
            LogText.Clean(session?.DeviceName ?? "unknown device", 100),
            LogText.Clean(session?.Client, 100),
            LogText.Clean(session?.ApplicationVersion, 100),
            user.Username,
            LogText.Clean(request.Reason, 200),
            LogText.Clean(request.UserAgent, 300),
            events);
        return NoContent();
    }
}
