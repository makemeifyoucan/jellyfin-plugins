using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Net.Http;
using System.Text.Json;
using System.Text.RegularExpressions;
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

/// <summary>
/// Small time-limited cache of raw API answers, shared by all sources, and of the addresses that answered "not found".
/// </summary>
public static class ResponseCache
{
    // At most ~300 answers of up to 256 KB (searches are typically 10-60 KB) for half an hour.
    private static readonly Storage.ExpiringCache<string, string> Entries = new(TimeSpan.FromMinutes(30), 300, StringComparer.Ordinal);

    // Addresses only, so many can be kept: a day covers the refreshes, daily scans and Identify of one book in a row.
    private static readonly Storage.ExpiringCache<string, bool> Missing = new(TimeSpan.FromDays(1), 5000, StringComparer.Ordinal);

    /// <summary>Gets or sets how long an answer is kept.</summary>
    public static TimeSpan Lifetime
    {
        get => Entries.Lifetime;
        set => Entries.Lifetime = value;
    }

    /// <summary>Gets the number of answers held.</summary>
    public static int Count => Entries.Count;

    public static string? TryGet(string url) => Entries.TryGet(url, out var text) ? text : null;

    public static void Set(string url, string text)
    {
        if (text.Length <= 256 * 1024)
        {
            Entries.Set(url, text);
        }
    }

    /// <summary>Whether the address answered "not found" within the last day.</summary>
    public static bool IsMissing(string url) => Missing.TryGet(url, out _);

    public static void SetMissing(string url) => Missing.Set(url, true);

    public static void Clear()
    {
        Entries.Clear();
        Missing.Clear();
    }
}
