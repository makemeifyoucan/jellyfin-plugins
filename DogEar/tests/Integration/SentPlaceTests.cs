// ---------------- The place a player sent, on its way from the request to the event (SentPlace)
// A web server with DogEar's services and stand-ins for Jellyfin's start and progress routes (PlaystateController.cs v12.4
// lines 201-225, 357-432), which raise their event as its session manager does: in the request, consumers first, with a
// place Jellyfin counted.
using System.Net.Http.Json;
using Jellyfin.Plugin.DogEar;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.Entities.Audio;
using MediaBrowser.Controller.Entities.Movies;
using MediaBrowser.Controller.Events;
using MediaBrowser.Controller.Library;
using MediaBrowser.Model.Session;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.ApplicationParts;
using Microsoft.AspNetCore.Mvc.Controllers;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

static class SentPlaceTests
{
    private const long Counted = 163_0000000;

    private static readonly AudioBook Book = new() { Id = Guid.NewGuid(), Name = "a book file" };
    private static readonly Movie Film = new() { Id = Guid.NewGuid(), Name = "a film" };

    // What the last event raised said, and one raised a moment after its request by what the request started.
    private static long? _told;
    private static Task<long?> _after = Task.FromResult<long?>(null);
    private static TaskCompletionSource _ended = new();

    /// <summary>In place of Jellyfin's controller of the same name.</summary>
    public sealed class PlaystateController(IServiceProvider services) : ControllerBase
    {
        [HttpPost("Sessions/Playing")]
        public Task<ActionResult> ReportPlaybackStart([FromBody] PlaybackStartInfo playbackStartInfo) =>
            RaisedAsync(new PlaybackStartEventArgs(), playbackStartInfo.ItemId, playbackStartInfo.PlaySessionId);

        [HttpPost("Sessions/Playing/Progress")]
        public Task<ActionResult> ReportPlaybackProgress([FromBody] PlaybackProgressInfo playbackProgressInfo) =>
            RaisedAsync(new PlaybackProgressEventArgs(), playbackProgressInfo.ItemId, playbackProgressInfo.PlaySessionId);

        [HttpPost("PlayingItems/{itemId}/Progress")]
        public Task<ActionResult> OnPlaybackProgress([FromRoute] Guid itemId, [FromQuery] long? positionTicks, [FromQuery] string? playSessionId, [FromQuery] bool isPaused = false) =>
            RaisedAsync(new PlaybackProgressEventArgs { IsPaused = isPaused }, itemId, playSessionId);

        [HttpPost("Users/{userId}/PlayingItems/{itemId}/Progress")]
        public Task<ActionResult> OnPlaybackProgressLegacy([FromRoute] Guid userId, [FromRoute] Guid itemId, [FromQuery] long? positionTicks, [FromQuery] string? playSessionId, [FromQuery] bool isPaused = false) =>
            OnPlaybackProgress(itemId, positionTicks, playSessionId, isPaused);

        // Raised for the item and play asked for in the query, when it names them: a plugin's own call within the request.
        private async Task<ActionResult> RaisedAsync<T>(T e, Guid item, string? playId)
            where T : PlaybackProgressEventArgs
        {
            await Task.Yield();
            e.Item = item == Film.Id ? Film : Book;
            e.PlaySessionId = Request.Query.TryGetValue("eventPlay", out var other) ? other.ToString() : playId;
            e.IsAutomated = Request.Query.ContainsKey("automated");
            e.PlaybackPositionTicks = Counted;
            await PublishAsync(e);
            _told = e.PlaybackPositionTicks;
            var ended = _ended.Task;
            var consumers = services.GetServices<IEventConsumer<PlaybackProgressEventArgs>>().ToArray();
            _after = Task.Run(async () =>
            {
                await ended;
                var late = new PlaybackProgressEventArgs { Item = Book, PlaySessionId = playId, PlaybackPositionTicks = Counted };
                await Task.WhenAll(consumers.Select(c => c.OnEvent(late)));
                return late.PlaybackPositionTicks;
            });
            return NoContent();
        }

        private Task PublishAsync<T>(T e)
            where T : EventArgs => Task.WhenAll(services.GetServices<IEventConsumer<T>>().Where(c => c is Jellyfin.Plugin.DogEar.Playback.SentPlace).Select(c => c.OnEvent(e)));
    }

    public static async Task Run(Action<string, bool, string?> check)
    {
        var builder = WebApplication.CreateBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        var own = new ServiceCollection();
        new PluginServiceRegistrator().RegisterServices(own, Fake<IServerApplicationHost>.Create((_, _) => null));

        // Of DogEar's services, only what this needs none of the server's for: its MVC options, and SentPlace.
        foreach (var service in own.Where(s => s.ServiceType.Name.StartsWith("IConfigureOptions", StringComparison.Ordinal) || s.ImplementationInstance is Jellyfin.Plugin.DogEar.Playback.SentPlace))
        {
            builder.Services.Add(service);
        }

        builder.Services.AddControllers().ConfigureApplicationPartManager(parts =>
        {
            parts.ApplicationParts.Clear();
            parts.ApplicationParts.Add(new AssemblyPart(typeof(SentPlaceTests).Assembly));
            parts.FeatureProviders.Add(new OnlyNested());
        });
        await using var app = builder.Build();
        app.MapControllers();
        await app.StartAsync();
        using var http = new HttpClient { BaseAddress = new Uri(app.Urls.First()) };

        async Task<long?> Told(string path, PlaybackProgressInfo? body = null)
        {
            (_told, _ended) = (-1, new());
            using var answer = body is null ? await http.PostAsync(path, null) : await http.PostAsJsonAsync<object>(path, body);
            await Task.Delay(20); // past the filter's own end
            _ended.SetResult();
            return answer.IsSuccessStatusCode ? _told : (int)answer.StatusCode;
        }

        PlaybackProgressInfo Report(long? ticks, Guid? item = null) => new() { ItemId = item ?? Book.Id, PlaySessionId = "play", PositionTicks = ticks };
        async Task Is(string what, long? told, long? want)
        {
            var late = await _after;
            check("the place sent: " + what, told == want && late == Counted, $"{told}, one after the request {late}");
        }

        await Is("a report's event tells it, not the place Jellyfin counted", await Told("/Sessions/Playing/Progress", Report(1530001234)), 1530001234);
        await Is("a report that gave none has none", await Told("/Sessions/Playing/Progress", Report(null)), null);
        await Is("a start's event tells it", await Told("/Sessions/Playing", new PlaybackStartInfo { ItemId = Book.Id, PlaySessionId = "play", PositionTicks = 42 }), 42);
        await Is("so does one by the older route", await Told($"/PlayingItems/{Book.Id:N}/Progress?positionTicks=77&playSessionId=play&isPaused=true"), 77);
        await Is("...and by its form with the user", await Told($"/Users/{Guid.NewGuid():N}/PlayingItems/{Book.Id:N}/Progress?positionTicks=78"), 78);
        await Is("...and it gives none when none is in the address", await Told($"/PlayingItems/{Book.Id:N}/Progress"), null);
        await Is("a film's event is left as it is", await Told("/Sessions/Playing/Progress", Report(5, Film.Id)), Counted);
        await Is("another play's event raised within the request is left as it is", await Told("/Sessions/Playing/Progress?eventPlay=other", Report(5)), Counted);
        await Is("one Jellyfin raises by itself is left as it is", await Told("/Sessions/Playing/Progress?automated=1", Report(5)), Counted);
        await app.StopAsync();
    }

    // The controller above alone: MVC takes no nested class by itself.
    private sealed class OnlyNested : IApplicationFeatureProvider<ControllerFeature>
    {
        public void PopulateFeature(IEnumerable<ApplicationPart> parts, ControllerFeature feature)
        {
            feature.Controllers.Clear();
            feature.Controllers.Add(System.Reflection.IntrospectionExtensions.GetTypeInfo(typeof(PlaystateController)));
        }
    }
}
