using System.Collections.Generic;

namespace Jellyfin.Plugin.DogEar.Api;

#pragma warning disable CA2227, CA1002 // DTOs

/// <summary>A user's listening, worked out in their time zone (see <see cref="Playback.ListeningStats"/>).</summary>
public sealed class ListeningStatsDto
{
    public long TodaySeconds { get; set; }

    /// <summary>Gets or sets the last 7 days', today included.</summary>
    public long WeekSeconds { get; set; }

    public long MonthSeconds { get; set; }

    public long YearSeconds { get; set; }

    /// <summary>Gets or sets everything kept (about a year).</summary>
    public long TotalSeconds { get; set; }

    public int CurrentStreakDays { get; set; }

    public int LongestStreakDays { get; set; }

    /// <summary>Gets or sets the last 30 days, oldest first.</summary>
    public List<ListeningDayDto> Days { get; set; } = new();

    /// <summary>Gets or sets the books finished per year, newest year first.</summary>
    public List<FinishedYearDto> FinishedPerYear { get; set; } = new();

    /// <summary>Gets or sets this month's most listened books (still in the library), most first.</summary>
    public List<BookTimeDto> TopBooks { get; set; } = new();
}

public sealed class ListeningDayDto
{
    /// <summary>Gets or sets the day, yyyy-MM-dd.</summary>
    public string Date { get; set; } = string.Empty;

    public long Seconds { get; set; }
}

public sealed class FinishedYearDto
{
    public int Year { get; set; }

    public int Count { get; set; }
}

public sealed class BookTimeDto
{
    public BookSummaryDto Book { get; set; } = new();

    public long Seconds { get; set; }
}
