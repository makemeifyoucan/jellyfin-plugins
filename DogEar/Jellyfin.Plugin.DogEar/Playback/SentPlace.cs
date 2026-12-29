using System;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Events;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Session;
using Microsoft.AspNetCore.Mvc.Controllers;
using Microsoft.AspNetCore.Mvc.Filters;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// Gives a book file's start or report event the place its player sent, which Jellyfin's can hold wrong. Jellyfin counts a
/// session's last report on by 1 s a second until the next one comes, unless that one was paused (SessionInfo.cs v12.4 lines
/// 23, 383-441). A count-on that lands as a report is handled overwrites the place that report gave the session, which its
/// event then takes (SessionManager.cs v12.4 lines 447-448, 947): the event holds the place of the report before it, and
/// whole seconds more. That can be another play's, when two tabs of one browser share the session, or one its player never
/// reached: back from a lost connection, waiting for its stream, it says it plays, and took the book so from the device that
/// had played on (seen live 29 Dec). A start is counted on itself while Jellyfin saves it (lines 784, 812).
/// So the place is read off the request, as Jellyfin's own action gets it, and put in the event by a consumer, which
/// Jellyfin awaits inside that request before it raises the event with the same args (lines 826-834, 959-961). An event of
/// no request (a plugin's own call) keeps its place.
/// </summary>
public sealed class SentPlace : IAsyncActionFilter, IEventConsumer<PlaybackStartEventArgs>, IEventConsumer<PlaybackProgressEventArgs>
{
    private static readonly AsyncLocal<Report?> Current = new();

    // Asked of every request Jellyfin's controllers answer: a look at its arguments, already bound.
    public async Task OnActionExecutionAsync(ActionExecutingContext context, ActionExecutionDelegate next)
    {
        ArgumentNullException.ThrowIfNull(context);
        ArgumentNullException.ThrowIfNull(next);
        if (Plugin.StandsAside || ReportOf(context) is not { } report)
        {
            await next().ConfigureAwait(false);
            return;
        }

        Current.Value = report; // for what this request does: gone with this method's end
        try
        {
            await next().ConfigureAwait(false);
        }
        finally
        {
            report.Over = true; // what the request started, a timer say, still has it
        }
    }

    public Task OnEvent(PlaybackStartEventArgs eventArgs) => PutSent(eventArgs);

    public Task OnEvent(PlaybackProgressEventArgs eventArgs) => PutSent(eventArgs);

    private static Task PutSent(PlaybackProgressEventArgs e)
    {
        if (e is { Item: AudioBook file, IsAutomated: false } && Current.Value is { Over: false } sent
            && sent.Item == file.Id && sent.PlayId == e.PlaySessionId)
        {
            e.PlaybackPositionTicks = sent.Ticks; // null for one that gave no place, though Jellyfin may have counted one
        }

        return Task.CompletedTask;
    }

    // What a start or a report sent (PlaystateController.cs v12.4 lines 203 and 219, and the older routes at 359 and 418,
    // which have it in their address), or null for any other request. An older start gives no place (line 279).
    private static Report? ReportOf(ActionExecutingContext context)
    {
        var sent = context.ActionArguments;
        if (sent.Count == 1 && sent.Values.First() is PlaybackProgressInfo info)
        {
            return new Report(info.ItemId, info.PlaySessionId, info.PositionTicks);
        }

        return context.ActionDescriptor is ControllerActionDescriptor { ControllerName: "Playstate", MethodInfo.Name: "OnPlaybackProgress" or "OnPlaybackProgressLegacy" }
            && sent.TryGetValue("itemId", out var item) && item is Guid file
            ? new Report(file, sent.TryGetValue("playSessionId", out var id) ? id as string : null, sent.TryGetValue("positionTicks", out var ticks) ? ticks as long? : null)
            : null;
    }

    private sealed class Report(Guid item, string? playId, long? ticks)
    {
        public Guid Item => item;

        public string? PlayId => playId;

        public long? Ticks => ticks;

        public bool Over { get; set; }
    }
}
