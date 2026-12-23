using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Runtime.CompilerServices;
using System.Security.Claims;
using System.Threading;
using System.Threading.Tasks;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using MediaBrowser.Controller.Events;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.MediaEncoding;
using MediaBrowser.Model.Session;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.Filters;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.WebClientFixes.Web;

/// <summary>
/// late-stop, on the server alone, for every app. After a transcoded item, the next one shows as not playing although
/// it plays: PlaystateController.ReportPlaybackStopped (Jellyfin.Api/Controllers/PlaystateController.cs 254 and 258,
/// Jellyfin 12.4) ends the Stop's transcode before it handles the Stop, and ending it waits 1.5 seconds before the
/// files are deleted (MediaBrowser.MediaEncoding/Transcoding/TranscodeManager.cs 240 and 258). The next item's Start
/// comes during that wait and is handled at once; the Stop, handled after it, clears what the session plays
/// (Emby.Server.Implementations/Session/SessionManager.cs 1072 and 1137), which by then is the next item, until its
/// next progress report.
/// Here, an MVC action filter on ReportPlaybackStart and ReportPlaybackStopped alone (put there by
/// <see cref="Register"/>). It changes no session and no saved place: it sets when Jellyfin handles the two.
/// 1. A transcoded Stop (its play has a transcode listed as it arrives) is handled in its turn among its sign-in's
///    (user, device id and app, upper and lower case alike: SessionManager.cs 481-482 and 64-65) Starts and Stops, in
///    the order they reach the filter: it waits until Jellyfin is done with those before it, and those behind it
///    wait their turn too, until Jellyfin is done with it and with each one that waited. Each waits
///    <see cref="WaitLimit"/> at most, whether or not its app hangs up meanwhile. With none of that under way, a
///    Start or a Stop waits for nothing, as without the fix.
/// 2. That Stop, its place taken, ends its transcode with Jellyfin's own call (KillTranscodingJobs): the part that waits
///    for ffmpeg runs first, the 1.5 seconds and the deleting go on beside the Stop. Jellyfin's own call then finds
///    nothing to end and handles the Stop at once. A call that fails is logged, and the Stop is still handled.
/// 3. The Stop's answer still waits for the files to be gone; the next Start doesn't.
/// Checking and watching: the filter doesn't end the transcode, and nothing waits. As it passes a Stop
/// on, it notes for that request the transcode Jellyfin lists for its play session (none for a blank play session id:
/// Jellyfin ends no transcode for one, PlaystateController.cs 252). Jellyfin publishes the stop while it handles it
/// (SessionManager.cs 1171), to <see cref="LateStopCheck"/> too, which asks <see cref="Judge"/>: the same transcode
/// still listed is a clean pass (Jellyfin handled the Stop first), no longer listed is the bug. Each transcode is
/// judged once, by the first of its Stops to get there: jellyfin-web sends two Stops when an item runs out.
/// Stepped in counts, while the fix is on, each Stop that Jellyfin had handled, and whose transcode's files weren't
/// deleted yet, when the next Start of its sign-in had its turn: the Start Jellyfin would have cleared.
/// </summary>
public sealed class LateStopFilter : IAsyncActionFilter
{
    public const string FixId = "late-stop";

    /// <summary>How long a Start or a Stop waits for the one before it. In the scratch runs the longest wait was 0.15 s.</summary>
    public static readonly TimeSpan WaitLimit = TimeSpan.FromSeconds(3);

    private readonly ITranscodeManager _transcodes;
    private readonly FixLog _log;
    private readonly ILogger<LateStopFilter> _logger;
    private readonly TimeSpan _waitLimit;
    private readonly object _lock = new();

    // Each sign-in with a Start or a Stop in flight, or a Stop's transcode still being ended that no Start has
    // counted. A sign-in's Turns is changed under _lock too.
    private readonly Dictionary<string, Turns> _turns = new(StringComparer.OrdinalIgnoreCase); // under _lock

    // The Stop this request passed on while checked or watched, for Judge: it flows into Jellyfin's action and what it awaits.
    private readonly AsyncLocal<Passed?> _passed = new();

    // The transcodes a Stop was judged by: each once.
    private readonly ConditionalWeakTable<TranscodingJob, object> _judged = new();

    public LateStopFilter(ITranscodeManager transcodes, FixLog log, ILogger<LateStopFilter> logger, TimeSpan? waitLimit = null)
    {
        _transcodes = transcodes;
        _log = log;
        _logger = logger;
        _waitLimit = waitLimit ?? WaitLimit;
    }

    /// <summary>Puts the filter on Jellyfin's ReportPlaybackStart and ReportPlaybackStopped alone, so other actions don't pay for it.</summary>
    /// <param name="options">The MVC options, as the plugin's services configure them.</param>
    public static void Register(MvcOptions options)
    {
        options.Conventions.Add(new OnAction<LateStopFilter>("Playstate", "ReportPlaybackStart"));
        options.Conventions.Add(new OnAction<LateStopFilter>("Playstate", "ReportPlaybackStopped"));
    }

    public Task OnActionExecutionAsync(ActionExecutingContext context, ActionExecutionDelegate next)
    {
        if (!Plugin.Config.FixLateStop || FixRetirement.ModeNow(FixId) is not { } mode)
        {
            return next(); // off or retired
        }

        var user = context.HttpContext.User;
        var stop = context.ActionArguments.Values.OfType<PlaybackStopInfo>().FirstOrDefault();
        var request = new Request(
            stop is not null,
            string.IsNullOrWhiteSpace(stop?.PlaySessionId) ? null : stop.PlaySessionId,
            user.FindFirstValue(Claims.UserId),
            user.FindFirstValue(Claims.DeviceId),
            user.FindFirstValue(Claims.Device),
            user.FindFirstValue(Claims.Client));
        if (mode != FixMode.Active)
        {
            // Checked or watched, nothing waits: its play's first progress report would pass a Start held back 1.5 s.
            return request.PlaySessionId is { } play ? PassOnAsync(request, play, next) : next();
        }

        return InTurnAsync(request, next);
    }

    /// <summary>
    /// What <see cref="LateStopCheck"/> asks while Jellyfin handles a stop: was it a Stop this filter passed on while
    /// checked or watched, and is its transcode still listed? Says nothing for any other stop, and lets no error out.
    /// </summary>
    /// <param name="playSessionId">The stop's play session id, as Jellyfin publishes it.</param>
    public void Judge(string? playSessionId)
    {
        if (_passed.Value is not { Closed: false } passed || !string.Equals(playSessionId, passed.PlaySessionId, StringComparison.OrdinalIgnoreCase))
        {
            return;
        }

        try
        {
            if (!_judged.TryAdd(passed.Job, passed.Job))
            {
                return; // another Stop of the same play got here first
            }

            var listed = ReferenceEquals(_transcodes.GetTranscodingJob(passed.PlaySessionId), passed.Job);
            FixRetirement.Current?.Record(
                FixId,
                listed ? CheckResult.Clean : CheckResult.Bug,
                passed.From.DeviceId,
                passed.From.Device,
                listed ? "Jellyfin handled a Stop before it ended the play's transcode" : "Jellyfin ended a play's transcode before it handled its Stop");
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not look at a Stop's transcode");
        }
    }

    // Active: Jellyfin handles the request in its turn. It waits for the turn before it only behind a transcoded Stop.
    private async Task InTurnAsync(Request request, ActionExecutionDelegate next)
    {
        var key = string.Join('\n', request.UserId, request.DeviceId, request.Client);
        var mine = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        // Places are taken in the order the requests arrive: each once the one before it has its place, or at the
        // limit. A Stop's lookup can wait for the lock Jellyfin holds while it ends a transcode (TranscodeManager.cs
        // 224 to 234, Jellyfin 12.4), and no Start, which looks nothing up, may take a place ahead of it meanwhile.
        var placed = new TaskCompletionSource(TaskCreationOptions.RunContinuationsAsynchronously);
        var (turns, arrivedBefore) = Arrive(key, placed.Task);
        var left = await WaitAsync(arrivedBefore, _waitLimit).ConfigureAwait(false);
        var transcoded = IsTranscodedStop(request);
        var (before, place) = TakePlace(turns, mine.Task, transcoded);
        placed.SetResult();
        EndedStop? ended = null; // a Stop's whose transcode the fix ends
        try
        {
            if (transcoded)
            {
                ended = new EndedStop(place, EndTranscodeAsync(request));
                if (!ended.Ending.IsCompleted)
                {
                    lock (_lock)
                    {
                        (turns.Stops ??= new List<EndedStop>()).Add(ended); // kept until its files are gone
                    }
                }
            }

            if (before is not null)
            {
                await WaitAsync(before, left).ConfigureAwait(false);
            }

            if (!request.IsStop)
            {
                CountStopsAhead(turns, place, request);
            }

            if (await next().ConfigureAwait(false) is { Exception: null, Canceled: false } && ended is not null)
            {
                ended.Handled = true; // an action that threw, or that another filter answered for, handled nothing
            }
        }
        finally
        {
            if (before is not null)
            {
                lock (_lock)
                {
                    turns.Ordered--;
                }
            }

            mine.SetResult();
            try
            {
                await (ended?.Ending ?? Task.CompletedTask).ConfigureAwait(false); // the Stop's answer waits for its files to be gone, as Jellyfin's does
            }
            catch (Exception ex)
            {
                _logger.LogError(ex, "Web Client Fixes: could not end a stopped play's transcode. Its Stop was still handled");
            }

            Leave(key, turns, ended);
        }
    }

    // The Stop the fix is for: Jellyfin would handle it 1.5 seconds late. When that can't be told, it counts as one.
    private bool IsTranscodedStop(Request request)
    {
        try
        {
            return request.PlaySessionId is not null && _transcodes.GetTranscodingJob(request.PlaySessionId) is not null;
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not look for a Stop's transcode");
            return true;
        }
    }

    // Waits for it, as long as the request has left to wait, and answers what is left then: a request waits the limit
    // in all, and the time it works (its lookup, ending its transcode) doesn't count. Past that, it goes on. No token:
    // a request whose app hung up is still handled, in its turn, as Jellyfin would handle it.
    private static async Task<TimeSpan> WaitAsync(Task task, TimeSpan left)
    {
        if (task.IsCompleted || left <= TimeSpan.Zero)
        {
            return left;
        }

        var from = Stopwatch.GetTimestamp();
        try
        {
            await task.WaitAsync(left).ConfigureAwait(false);
        }
        catch (TimeoutException)
        {
            // Past the limit.
        }

        return left - Stopwatch.GetElapsedTime(from);
    }

    // The request has arrived: its sign-in's order, and when the request that arrived before it has its place.
    private (Turns Turns, Task ArrivedBefore) Arrive(string key, Task placed)
    {
        lock (_lock)
        {
            if (!_turns.TryGetValue(key, out var turns))
            {
                _turns[key] = turns = new Turns();
            }

            turns.Requests++;
            var arrivedBefore = turns.Placed;
            turns.Placed = placed;
            return (turns, arrivedBefore);
        }
    }

    // The request's place in its sign-in's order, and the turn to wait for (null: none). It is ordered, and waits for
    // the turn before it, when it is a transcoded Stop or an ordered request ahead of it isn't handled yet (so none
    // overtakes one that still waits). Any other request waits for nothing, as without the fix, but a transcoded Stop
    // behind it still waits for it: its turn ends only when it and the turns before it have.
    private (Task? Before, long Place) TakePlace(Turns turns, Task mine, bool transcoded)
    {
        lock (_lock)
        {
            var before = turns.Last;
            var ordered = transcoded || turns.Ordered > 0;
            if (ordered)
            {
                turns.Ordered++;
            }

            turns.Last = ordered || before.IsCompleted ? mine : Task.WhenAll(before, mine);
            return (ordered ? before : null, turns.Next++);
        }
    }

    // Stepped in, at a Start's turn: each Stop ahead of it that Jellyfin has handled and whose files are still there
    // (Jellyfin would have handled that Stop after the Start). Each is counted once, by the first Start behind it. A
    // Stop the Start didn't wait out isn't: it clears the Start when it is handled at last.
    private void CountStopsAhead(Turns turns, long place, Request start)
    {
        int late;
        lock (_lock)
        {
            late = turns.Stops?.RemoveAll(s => s.Place < place && s.Handled && !s.Ending.IsCompleted) ?? 0;
        }

        if (late > 0)
        {
            _log.Record(FixId, start.Device, start.Client, "handled a transcoded item's Stop before the next item's Start, which it would have cleared", count: late);
        }
    }

    // The request is done: its Stop is no longer kept, and neither is its sign-in's order once nothing is left of it.
    private void Leave(string key, Turns turns, EndedStop? ended)
    {
        lock (_lock)
        {
            if (ended is not null)
            {
                turns.Stops?.Remove(ended);
            }

            // Not by its last turn's end: a turn that waited for nothing ends a moment after its request has.
            if (--turns.Requests == 0)
            {
                _turns.Remove(key);
            }
        }
    }

    // Jellyfin's own call, made as the Stop arrives. It returns once ffmpeg has ended; its task ends with the files.
    private async Task EndTranscodeAsync(Request request) =>
        await _transcodes.KillTranscodingJobs(request.DeviceId ?? string.Empty, request.PlaySessionId, _ => true).ConfigureAwait(false);

    // Checked or watched: a Stop is passed on with its transcode noted, for Judge.
    private async Task PassOnAsync(Request request, string playSessionId, ActionExecutionDelegate next)
    {
        Passed? passed = null;
        try
        {
            if (_transcodes.GetTranscodingJob(playSessionId) is { } job)
            {
                _passed.Value = passed = new Passed(job, playSessionId, request);
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "Web Client Fixes: could not note a Stop's transcode");
        }

        try
        {
            await next().ConfigureAwait(false);
        }
        finally
        {
            if (passed is not null)
            {
                passed.Closed = true; // a timer started under this request can still carry the note
            }
        }
    }

    // A Start or a Stop, with its sign-in. PlaySessionId: a Stop's, null when blank.
    private sealed record Request(bool IsStop, string? PlaySessionId, string? UserId, string? DeviceId, string? Device, string? Client);

    // A sign-in's order. Last: the turn of its latest Start or Stop, done once Jellyfin has handled it.
    private sealed class Turns
    {
        public Task Last { get; set; } = Task.CompletedTask;

        // Done once its latest Start or Stop to arrive has its place.
        public Task Placed { get; set; } = Task.CompletedTask;

        // The place its next Start or Stop takes.
        public long Next { get; set; }

        // Its Starts and Stops that aren't done: a Stop is done once its transcode's files are gone.
        public int Requests { get; set; }

        // Its ordered requests that Jellyfin hasn't handled yet: while there is one, its requests wait their turn.
        public int Ordered { get; set; }

        // Its Stops whose transcode the fix is still ending, and that no Start has counted.
        public List<EndedStop>? Stops { get; set; }
    }

    // A Stop whose transcode the fix ends. Place: its place in its sign-in's order. Ending: done when the files are
    // gone. Handled: Jellyfin has handled it.
    private sealed class EndedStop(long place, Task ending)
    {
        public volatile bool Handled;

        public long Place { get; } = place;

        public Task Ending { get; } = ending;
    }

    // A Stop passed on while checked or watched: the transcode listed for it then. Closed once its request is done.
    private sealed class Passed(TranscodingJob job, string playSessionId, Request from)
    {
        public volatile bool Closed;

        public TranscodingJob Job { get; } = job;

        public string PlaySessionId { get; } = playSessionId;

        public Request From { get; } = from;
    }
}

/// <summary>
/// late-stop's check after a Jellyfin upgrade: Jellyfin calls it while it handles a stop (SessionManager.cs 1171,
/// Jellyfin 12.4), and it asks the filter, which knows whether a Stop it passed on is being handled.
/// </summary>
public sealed class LateStopCheck : IEventConsumer<PlaybackStopEventArgs>
{
    private readonly LateStopFilter _filter;

    public LateStopCheck(LateStopFilter filter)
    {
        _filter = filter;
    }

    public Task OnEvent(PlaybackStopEventArgs eventArgs)
    {
        _filter.Judge(eventArgs.PlaySessionId);
        return Task.CompletedTask;
    }
}
