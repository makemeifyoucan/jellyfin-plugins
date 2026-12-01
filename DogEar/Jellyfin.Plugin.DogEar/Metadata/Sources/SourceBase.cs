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
    /// </summary>
    protected async Task<JsonDocument?> GetJsonAsync(string url, CancellationToken ct)
    {
        if (ResponseCache.TryGet(url) is { } cached)
        {
            return JsonDocument.Parse(cached);
        }

        try
        {
            var client = _http.CreateClient(HttpClientName);
            using var resp = await client.GetAsync(new Uri(url), ct).ConfigureAwait(false);
            if (!resp.IsSuccessStatusCode)
            {
                Logger.LogDebug("{Source} returned {Status} for {Url}", Name, (int)resp.StatusCode, url);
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
/// Small time-limited cache of raw API answers, shared by all sources.
/// </summary>
public static class ResponseCache
{
    // At most ~300 answers of up to 256 KB (searches are typically 10-60 KB) for half an hour.
    private const int MaxEntries = 300;
    private static readonly TimeSpan Lifetime = TimeSpan.FromMinutes(30);
    private static readonly System.Collections.Concurrent.ConcurrentDictionary<string, (DateTime At, string Text)> Entries = new(StringComparer.Ordinal);

    public static string? TryGet(string url) =>
        Entries.TryGetValue(url, out var e) && DateTime.UtcNow - e.At < Lifetime ? e.Text : null;

    public static void Set(string url, string text)
    {
        if (text.Length > 256 * 1024)
        {
            return;
        }

        if (Entries.Count >= MaxEntries)
        {
            var now = DateTime.UtcNow;
            foreach (var old in Entries.Where(e => now - e.Value.At >= Lifetime).Select(e => e.Key).ToList())
            {
                Entries.TryRemove(old, out _);
            }

            if (Entries.Count >= MaxEntries)
            {
                foreach (var oldest in Entries.OrderBy(e => e.Value.At).Take(MaxEntries / 4).Select(e => e.Key).ToList())
                {
                    Entries.TryRemove(oldest, out _);
                }
            }
        }

        Entries[url] = (DateTime.UtcNow, text);
    }

    public static void Clear() => Entries.Clear();
}
