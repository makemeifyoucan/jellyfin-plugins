using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using System.Text.Json;

namespace Jellyfin.Plugin.DogEar.Metadata;

/// <summary>
/// Small JSON helpers tolerant of missing or oddly typed fields.
/// </summary>
internal static class Json
{
    /// <summary>
    /// A string's text; null when it isn't a string, or holds none that can be read (half a surrogate pair, which
    /// JsonDocument.Parse takes and GetString refuses): one bad field costs that field, not the answer it is in.
    /// </summary>
    public static string? Text(this JsonElement e)
    {
        try
        {
            return e.ValueKind == JsonValueKind.String ? e.GetString() : null;
        }
        catch (InvalidOperationException)
        {
            return null;
        }
    }

    public static string? Str(this JsonElement e, string name)
    {
        if (e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v))
        {
            return v.ValueKind switch
            {
                JsonValueKind.String => v.Text(),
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

            if (v.ValueKind == JsonValueKind.String && int.TryParse(v.Text(), out i))
            {
                return i;
            }
        }

        return null;
    }

    /// <summary>As <see cref="NumOrNull"/>; 0 when there is none.</summary>
    public static double Num(this JsonElement e, string name) => e.NumOrNull(name) ?? 0;

    /// <summary>A number, or a string holding one (as ffprobe writes most of its numbers); null when there is none.</summary>
    public static double? NumOrNull(this JsonElement e, string name)
    {
        if (e.ValueKind != JsonValueKind.Object || !e.TryGetProperty(name, out var v))
        {
            return null;
        }

        return v.ValueKind == JsonValueKind.Number ? v.GetDouble()
            : v.ValueKind == JsonValueKind.String && double.TryParse(v.Text(), NumberStyles.Float, CultureInfo.InvariantCulture, out var d) ? d : null;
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
            if (x.ValueKind == JsonValueKind.String && x.Text() is { Length: > 0 } s)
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
