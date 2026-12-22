using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Net;
using System.Net.Http;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using MediaBrowser.Common.Net;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// Shared HTTP plumbing for the sources.
/// </summary>
public abstract class SourceBase : IBookMetadataSource
{
    /// <summary>
    /// The longest a source's answer, or a cover (<see cref="CoverDownloader"/>), may take: past it, the request ends as
    /// HttpClient ends one past its timeout.
    /// </summary>
    public static readonly TimeSpan RequestTimeout = TimeSpan.FromSeconds(15);

    /// <summary>
    /// The largest answer read: metadata replies are tens of kilobytes and covers a few megabytes, so anything far larger
    /// is a broken or hostile reply.
    /// </summary>
    public const int MaxAnswerBytes = 16 * 1024 * 1024;

    // The plugin's own name and version, not Jellyfin's: the services see who asks.
    private static readonly string UserAgent = "Jellyfin-DogEar-Plugin/" + (typeof(SourceBase).Assembly.GetName().Version?.ToString(3) ?? "1.0.0");

    private readonly IHttpClientFactory _http;

    /// <summary>
    /// The client for one lookup or cover: Jellyfin's own, with the sources' timeout and cap.
    /// </summary>
    /// <remarks>
    /// Jellyfin's own, so requests connect as Jellyfin's network settings say: IPv4 alone while IPv6 is off, its
    /// default, and with it on IPv4 too once IPv6 hasn't answered in 200 ms (its handler's ConnectCallback:
    /// jellyfin-server Jellyfin.Server/Startup.cs:88-108, src/Jellyfin.Networking/HappyEyeballs/
    /// HttpClientExtension.cs:53-75). A client of the plugin's own would wait on a broken IPv6 route until the timeout.
    /// Made for each request, so the timeout and cap set on it are its own (`IHttpClientFactory` makes a new one each
    /// time; Jellyfin sets its own on one the same way: `src/Jellyfin.LiveTv/Listings/XmlTvListingsProvider.cs:104-105`).
    /// </remarks>
    private static HttpClient Client(IHttpClientFactory http)
    {
        var client = http.CreateClient(NamedClient.Default);
        client.Timeout = RequestTimeout;
        client.MaxResponseContentBufferSize = MaxAnswerBytes;
        return client;
    }

    /// <summary>
    /// Sends one lookup or cover request with <see cref="Client"/>, and reads its answer whole. A host that has just timed
    /// out twice (<see cref="DownHosts"/>) isn't asked, unless <paramref name="evenIfDown"/>: the request ends at once, as one
    /// past the timeout does.
    /// </summary>
    internal static async Task<HttpResponseMessage> SendAsync(IHttpClientFactory http, HttpRequestMessage request, bool evenIfDown, CancellationToken ct)
    {
        var host = request.RequestUri!.Host; // set by both callers
        if (!evenIfDown && DownHosts.Has(host))
        {
            throw new TaskCanceledException($"{host} isn't asked: it has just timed out twice", new TimeoutException());
        }

        using var client = Client(http);
        var sentAt = Stopwatch.GetTimestamp();
        try
        {
            var response = await client.SendAsync(request, ct).ConfigureAwait(false);
            DownHosts.Answered(host);
            return response;
        }
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            DownHosts.AddTimeout(host, sentAt);
            throw;
        }
    }

    protected SourceBase(IHttpClientFactory http, ILogger logger)
    {
        _http = http;
        Logger = logger;
    }

    public abstract string Name { get; }

    protected ILogger Logger { get; }

    public abstract Task<IReadOnlyList<BookCandidate>> SearchAsync(string title, string? author, CancellationToken ct);

    public abstract Task<BookCandidate?> GetAsync(string id, CancellationToken ct);

    /// <summary>
    /// Fetches and parses JSON. Answers are kept for a while: one refresh asks for the same search from the metadata
    /// and the image provider, and a match is looked up again for its detail, so this halves the calls to free services.
    /// A "not found" is kept longer (an ASIN Audnexus doesn't know stays unknown for a while); a timeout or a server
    /// error isn't kept at all, so a service that was down is asked again.
    /// </summary>
    /// <returns>The answer, or null when the source answered that it has none (<see cref="IsAnswer"/>).</returns>
    /// <exception cref="SourceUnavailableException">The source couldn't be asked: a timeout, a 429, a 5xx, a broken answer.</exception>
    protected async Task<JsonDocument?> GetJsonAsync(string url, CancellationToken ct)
    {
        if (ResponseCache.TryGet(url) is { } cached)
        {
            return JsonDocument.Parse(cached);
        }

        if (ResponseCache.IsMissing(url))
        {
            return null;
        }

        try
        {
            // The User-Agent and Accept are the request's, in place of the client's.
            using var request = new HttpRequestMessage(HttpMethod.Get, new Uri(url));
            request.Headers.UserAgent.ParseAdd(UserAgent);
            request.Headers.Accept.ParseAdd("application/json");
            using var resp = await SendAsync(_http, request, evenIfDown: false, ct).ConfigureAwait(false);
            if (!resp.IsSuccessStatusCode)
            {
                if (!IsAnswer(resp.StatusCode))
                {
                    throw new SourceUnavailableException($"{Name} returned {(int)resp.StatusCode} for {url}");
                }

                Logger.LogDebug("{Source} returned {Status} for {Url}", Name, (int)resp.StatusCode, url);
                if (resp.StatusCode == HttpStatusCode.NotFound)
                {
                    ResponseCache.SetMissing(url);
                }

                return null;
            }

            var text = await resp.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
            var doc = JsonDocument.Parse(text);
            ResponseCache.Set(url, text);
            return doc;
        }
        catch (OperationCanceledException ex) when (!ct.IsCancellationRequested)
        {
            throw new SourceUnavailableException($"{Name} timed out for {url}", ex);
        }
        catch (Exception ex) when (ex is HttpRequestException or JsonException or InvalidOperationException) // the last: a charset .NET doesn't know
        {
            throw new SourceUnavailableException($"{Name} request failed for {url}", ex);
        }
    }

    // Whether a refusal says there is no such record, now or later: "not found", or an id the source doesn't take
    // (Audnexus and iTunes answer those 400). Any other (a 403 or 429 for too many requests, a 5xx) may pass.
    internal static bool IsAnswer(HttpStatusCode status) => status is HttpStatusCode.NotFound or HttpStatusCode.Gone or HttpStatusCode.BadRequest;

    protected static string Q(string s) => Uri.EscapeDataString(s);
}
