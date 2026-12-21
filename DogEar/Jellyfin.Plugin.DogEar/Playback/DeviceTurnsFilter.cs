using System;
using System.Buffers;
using System.Text.Json;
using System.Threading.Tasks;
using MediaBrowser.Controller.Net;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// Numbers each start and stop request as it reaches Jellyfin, before Jellyfin acts on it (DeviceTurns): it runs ahead
/// of Jellyfin's base-URL mapping and authentication (Jellyfin.Server/Startup.cs 12.4 lines 173-177 and 232).
/// </summary>
public sealed class DeviceTurnsFilter : IStartupFilter
{
    /// <summary>The most of a stop's body read for its item: past it, a stop of every item.</summary>
    public const int MaxBody = 64 * 1024;

    private readonly DeviceTurns _turns;
    private readonly IAuthorizationContext? _auth;
    private readonly ILogger<DeviceTurnsFilter> _logger;

    // Optional: a host that registers none (the tests' own) numbers nothing.
    public DeviceTurnsFilter(DeviceTurns turns, ILogger<DeviceTurnsFilter> logger, IAuthorizationContext? auth = null)
    {
        _turns = turns;
        _logger = logger;
        _auth = auth;
    }

    /// <summary>What a request is to the numbering.</summary>
    public enum Route
    {
        /// <summary>Neither a start nor a stop.</summary>
        None,

        /// <summary>A start (Sessions/Playing, or a POST on PlayingItems/{itemId}).</summary>
        Start,

        /// <summary>A stop naming its item in its path (a DELETE on PlayingItems/{itemId}).</summary>
        Stop,

        /// <summary>A stop naming its item in its body (Sessions/Playing/Stopped).</summary>
        StopWithBody
    }

    /// <summary>The key a start's number and device go under in HttpContext.Items: this copy's own type, so another copy of the plugin in the same server has its own.</summary>
    public static object ItemsKey => typeof(DeviceTurns);

    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next)
    {
        return app =>
        {
            app.Use(nextStep => context => CountAsync(context, nextStep));
            next(app);
        };
    }

    /// <summary>
    /// The start and stop routes (PlaystateController.cs 12.4 lines 201, 247, 275, 321, 445 and 490), matched at the end of
    /// the path, case ignored, under any base URL: and a PlayingItems route's item (null when it won't parse or is empty).
    /// Pure, for tests.
    /// </summary>
    public static Route RouteOf(string method, string? path, out Guid? item)
    {
        item = null;
        if (path is null || !path.Contains("Playing", StringComparison.OrdinalIgnoreCase))
        {
            return Route.None; // every route below has it: the rest of the requests cost no split
        }

        var parts = path.Trim('/').Split('/');
        var n = parts.Length;
        var post = HttpMethods.IsPost(method);
        if (n >= 2 && post && Is(parts[n - 2], "Sessions") && Is(parts[n - 1], "Playing"))
        {
            return Route.Start;
        }

        if (n >= 3 && post && Is(parts[n - 3], "Sessions") && Is(parts[n - 2], "Playing") && Is(parts[n - 1], "Stopped"))
        {
            return Route.StopWithBody;
        }

        if (n >= 2 && Is(parts[n - 2], "PlayingItems") && (post || HttpMethods.IsDelete(method)))
        {
            item = ItemOf(parts[n - 1]);
            return post ? Route.Start : Route.Stop;
        }

        return Route.None;
    }

    /// <summary>A stop body's ItemId, its name matched ignoring case as ASP.NET binds it; null when it can't be read. Pure, for tests.</summary>
    public static Guid? ItemOfBody(ReadOnlySpan<byte> json)
    {
        try
        {
            var reader = new Utf8JsonReader(json);
            using var doc = JsonDocument.ParseValue(ref reader);
            if (doc.RootElement.ValueKind != JsonValueKind.Object)
            {
                return null;
            }

            foreach (var property in doc.RootElement.EnumerateObject())
            {
                if (Is(property.Name, "ItemId"))
                {
                    return property.Value.ValueKind == JsonValueKind.String ? ItemOf(property.Value.GetString()) : null;
                }
            }
        }
        catch (JsonException)
        {
            // not JSON: a stop of every item
        }

        return null;
    }

    private static bool Is(string part, string name) => string.Equals(part, name, StringComparison.OrdinalIgnoreCase);

    // Jellyfin takes an empty item id for no item (SessionManager.cs 12.4 line 1086), yet still clears the play.
    private static Guid? ItemOf(string? text) => Guid.TryParse(text, out var id) && id != Guid.Empty ? id : null;

    // Asked of every request: the switch first (both settings off: nothing), then the path.
    private Task CountAsync(HttpContext context, RequestDelegate next)
    {
        if (!Plugin.Config.AutoResumeOn())
        {
            return next(context);
        }

        var route = RouteOf(context.Request.Method, context.Request.Path.Value, out var item);
        if (route == Route.None || Plugin.StandsAside || _auth is not { } auth)
        {
            return next(context);
        }

        return NumberThenAsync(context, next, auth, route, item);
    }

    private async Task NumberThenAsync(HttpContext context, RequestDelegate next, IAuthorizationContext auth, Route route, Guid? pathItem)
    {
        var number = _turns.Arrived(); // before any await: numbers follow arrival
        try
        {
            // The HttpRequest overload, as Jellyfin's own authentication uses (AuthService.cs 12.4 line 23): it writes
            // nothing to HttpContext.Items (AuthorizationContext.cs lines 53-58).
            var who = await auth.GetAuthorizationInfo(context.Request).ConfigureAwait(false);
            if (who.User is not null)
            {
                var key = DeviceTurns.KeyOf(who.Client, who.DeviceId, who.UserId);
                if (route == Route.Start)
                {
                    _turns.RecordStart(key, number);
                    context.Items[ItemsKey] = new Turn(key, number);
                }
                else
                {
                    // Read only once the sender is known: Jellyfin answers a request with no token or a bad one before
                    // reading its body. Meanwhile only that device's checks wait for it.
                    if (route == Route.StopWithBody)
                    {
                        _turns.Known(number, key);
                    }

                    var item = route == Route.StopWithBody ? await BodyItemAsync(context.Request).ConfigureAwait(false) : pathItem;
                    _turns.RecordStop(key, number, item);
                }
            }
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "DogEar: could not tell whose start or stop {Path} was", Api.LogText.Clean(context.Request.Path.Value, 200));
        }
        finally
        {
            _turns.Ended(number);
        }

        await next(context).ConfigureAwait(false);
    }

    // The stop's item from its body, at most MaxBody of it, which is left for Jellyfin's model binding to read whole.
    // One that can't be read (an upload cut off) is a stop of every item.
    private async Task<Guid?> BodyItemAsync(HttpRequest request)
    {
        // Rented: it may be longer than asked, so reads stop at MaxBody + 1 (one past: too long).
        var buffer = ArrayPool<byte>.Shared.Rent(MaxBody + 1);
        try
        {
            var total = 0;
            request.EnableBuffering();
            int read;
            while (total <= MaxBody && (read = await request.Body.ReadAsync(buffer.AsMemory(total, MaxBody + 1 - total), request.HttpContext.RequestAborted).ConfigureAwait(false)) > 0)
            {
                total += read;
            }

            request.Body.Position = 0;
            return total > MaxBody ? null : ItemOfBody(buffer.AsSpan(0, total));
        }
        catch (Exception ex)
        {
            _logger.LogDebug(ex, "DogEar: could not read the stop {Path}", Api.LogText.Clean(request.Path.Value, 200));
            return null;
        }
        finally
        {
            ArrayPool<byte>.Shared.Return(buffer);
        }
    }
}
