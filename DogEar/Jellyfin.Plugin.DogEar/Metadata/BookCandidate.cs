using System;
using System.Collections.Generic;
using System.Linq;
using System.Text.Json;
using System.Threading;
using System.Threading.Tasks;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// Provider id keys stored on items.
/// </summary>
public static class ProviderKeys
{
    /// <summary>Audible ASIN.</summary>
    public const string Audible = "Audible";

    /// <summary>"source:id" of the match this plugin chose, so a refresh re-uses it.</summary>
    public const string Match = "AudiobooksMatch";

    public const string Isbn = "ISBN";
}

/// <summary>
/// A normalised search result from any metadata source.
/// </summary>
public sealed class BookCandidate
{
    public string Source { get; set; } = string.Empty;

    public string Id { get; set; } = string.Empty;

    public string Title { get; set; } = string.Empty;

    public string? Subtitle { get; set; }

    public List<string> Authors { get; set; } = new();

    public List<string> Narrators { get; set; } = new();

    public string? Series { get; set; }

    public string? SeriesIndex { get; set; }

    public string? Description { get; set; }

    public int? Year { get; set; }

    public DateTime? ReleaseDate { get; set; }

    public string? Publisher { get; set; }

    public List<string> Genres { get; set; } = new();

    public string? CoverUrl { get; set; }

    public string? Asin { get; set; }

    public string? Isbn { get; set; }

    public string? Language { get; set; }

    public int? DurationMinutes { get; set; }

    public double Score { get; set; }

    public string MatchId => Source + ":" + Id;

    /// <summary>Fills in what this record lacks from another record of the same book (a fuller or a thinner one).</summary>
    public BookCandidate FillFrom(BookCandidate other)
    {
        Title = string.IsNullOrEmpty(Title) ? other.Title : Title;
        Subtitle ??= other.Subtitle;
        Description ??= other.Description;
        CoverUrl ??= other.CoverUrl;
        Series ??= other.Series;
        SeriesIndex ??= other.SeriesIndex;
        Year ??= other.Year;
        ReleaseDate ??= other.ReleaseDate;
        Publisher ??= other.Publisher;
        Isbn ??= other.Isbn;
        DurationMinutes ??= other.DurationMinutes;
        Authors = Authors.Count == 0 ? other.Authors : Authors;
        Narrators = Narrators.Count == 0 ? other.Narrators : Narrators;
        Genres = Genres.Count == 0 ? other.Genres : Genres;
        return this;
    }
}

/// <summary>
/// A metadata source that needs no account or API key.
/// </summary>
public interface IBookMetadataSource
{
    string Name { get; }

    Task<IReadOnlyList<BookCandidate>> SearchAsync(string title, string? author, CancellationToken ct);

    Task<BookCandidate?> GetAsync(string id, CancellationToken ct);
}

/// <summary>
/// Small JSON helpers tolerant of missing or oddly typed fields.
/// </summary>
internal static class Json
{
    public static string? Str(this JsonElement e, string name)
    {
        if (e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v))
        {
            return v.ValueKind switch
            {
                JsonValueKind.String => v.GetString(),
                JsonValueKind.Number => v.GetRawText(),
                _ => null
            };
        }

        return null;
    }

    public static int? Int(this JsonElement e, string name)
    {
        if (e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v))
        {
            if (v.ValueKind == JsonValueKind.Number && v.TryGetInt32(out var i))
            {
                return i;
            }

            if (v.ValueKind == JsonValueKind.String && int.TryParse(v.GetString(), out i))
            {
                return i;
            }
        }

        return null;
    }

    public static IEnumerable<JsonElement> Arr(this JsonElement e, string name)
    {
        if (e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Array)
        {
            foreach (var x in v.EnumerateArray())
            {
                yield return x;
            }
        }
    }

    /// <summary>The <c>name</c> of each object in an array of people.</summary>
    public static List<string> Names(this JsonElement e, string name) => e.Arr(name).Select(a => a.Str("name")).OfType<string>().ToList();

    public static JsonElement? Obj(this JsonElement e, string name)
    {
        return e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind == JsonValueKind.Object ? v : null;
    }

    public static IEnumerable<string> Strings(this JsonElement e, string name)
    {
        foreach (var x in e.Arr(name))
        {
            if (x.ValueKind == JsonValueKind.String && x.GetString() is { Length: > 0 } s)
            {
                yield return s;
            }
        }
    }

    public static int? YearOf(string? date)
    {
        return !string.IsNullOrEmpty(date) && date.Length >= 4 && int.TryParse(date.AsSpan(0, 4), out var y) && y > 1400 && y < 2200 ? y : null;
    }

    public static DateTime? DateOf(string? date)
    {
        return DateTime.TryParse(date, System.Globalization.CultureInfo.InvariantCulture, System.Globalization.DateTimeStyles.AdjustToUniversal | System.Globalization.DateTimeStyles.AssumeUniversal, out var d) ? d : null;
    }
}
