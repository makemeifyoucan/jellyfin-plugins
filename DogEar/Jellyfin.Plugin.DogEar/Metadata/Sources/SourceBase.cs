using System;
using System.Collections.Generic;
using System.Net.Http;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// Shared HTTP plumbing for the sources.
/// </summary>
public abstract class SourceBase : IBookMetadataSource
{
    public const string HttpClientName = "Audiobooks";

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

    private readonly IHttpClientFactory _http;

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
            var client = _http.CreateClient(HttpClientName);
            using var resp = await client.GetAsync(new Uri(url), ct).ConfigureAwait(false);
            if (!resp.IsSuccessStatusCode)
            {
                Logger.LogDebug("{Source} returned {Status} for {Url}", Name, (int)resp.StatusCode, url);
                if (resp.StatusCode == System.Net.HttpStatusCode.NotFound)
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
        catch (OperationCanceledException) when (!ct.IsCancellationRequested)
        {
            Logger.LogDebug("{Source} timed out for {Url}", Name, url);
            return null;
        }
        catch (Exception ex) when (ex is HttpRequestException or JsonException)
        {
            Logger.LogDebug(ex, "{Source} request failed for {Url}", Name, url);
            return null;
        }
    }

    protected static string Q(string s) => Uri.EscapeDataString(s);
}
