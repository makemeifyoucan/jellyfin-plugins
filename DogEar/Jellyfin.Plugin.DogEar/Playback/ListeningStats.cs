using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// A user's listening worked out in their own time zone: totals for today, the last 7 days, this month and this year,
/// streaks of days in a row, the last 30 days one by one, books finished per year, and the most listened books this month.
/// </summary>
public sealed class ListeningSummary
{
    public long TodaySeconds { get; set; }

    public long WeekSeconds { get; set; }

    public long MonthSeconds { get; set; }

    public long YearSeconds { get; set; }

    public long TotalSeconds { get; set; }

    public int CurrentStreakDays { get; set; }

    public int LongestStreakDays { get; set; }

    /// <summary>Gets the last 30 days, oldest first.</summary>
    public List<(DateOnly Day, long Seconds)> Days { get; } = new();

    /// <summary>Gets the books finished per year, newest year first.</summary>
    public List<(int Year, int Count)> FinishedPerYear { get; } = new();

    /// <summary>Gets this month's most listened books, most first.</summary>
    public List<(Guid Book, long Seconds)> TopBooksThisMonth { get; } = new();
}

/// <summary>Works out <see cref="ListeningSummary"/> from a <see cref="UserListening"/>. Pure, for tests.</summary>
public static class ListeningStats
{
    /// <summary>A day counts towards a streak with at least this much listening.</summary>
    public const int StreakDaySeconds = 60;

    public const int ShownDays = 30;

    public static ListeningSummary Compute(UserListening log, TimeZoneInfo zone, DateTime nowUtc, int topBooks = 6)
    {
        var today = DateOnly.FromDateTime(TimeZoneInfo.ConvertTimeFromUtc(nowUtc, zone));
        var perDay = new Dictionary<DateOnly, long>();
        var monthBooks = new Dictionary<Guid, long>();
        var s = new ListeningSummary();
        foreach (var (key, books) in log.Hours)
        {
            // Zones off whole hours (India, Nepal, parts of Australia): the hour counts on the day it starts.
            var day = DateOnly.FromDateTime(TimeZoneInfo.ConvertTimeFromUtc(ListeningLog.HourOf(key), zone));
            var seconds = books.Values.Sum(v => (long)v);
            perDay[day] = (perDay.TryGetValue(day, out var had) ? had : 0) + seconds;
            s.TotalSeconds += seconds;
            if (day.Year == today.Year)
            {
                s.YearSeconds += seconds;
                if (day.Month == today.Month)
                {
                    s.MonthSeconds += seconds;
                    foreach (var (book, v) in books)
                    {
                        monthBooks[book] = (monthBooks.TryGetValue(book, out var b) ? b : 0) + v;
                    }
                }
            }

            if (day == today)
            {
                s.TodaySeconds += seconds;
            }

            if (day > today.AddDays(-7) && day <= today)
            {
                s.WeekSeconds += seconds;
            }
        }

        for (var i = ShownDays - 1; i >= 0; i--)
        {
            var day = today.AddDays(-i);
            s.Days.Add((day, perDay.TryGetValue(day, out var v) ? v : 0));
        }

        // Today still to come doesn't break a streak: it runs to yesterday until today ends.
        bool Counts(DateOnly d) => perDay.TryGetValue(d, out var v) && v >= StreakDaySeconds;
        var from = Counts(today) ? today : today.AddDays(-1);
        while (Counts(from))
        {
            s.CurrentStreakDays++;
            from = from.AddDays(-1);
        }

        var run = 0;
        DateOnly? last = null;
        foreach (var d in perDay.Where(p => p.Value >= StreakDaySeconds).Select(p => p.Key).OrderBy(d => d))
        {
            run = last is { } l && d == l.AddDays(1) ? run + 1 : 1;
            s.LongestStreakDays = Math.Max(s.LongestStreakDays, run);
            last = d;
        }

        s.FinishedPerYear.AddRange(log.Finished.Values
            .SelectMany(list => list)
            .GroupBy(at => TimeZoneInfo.ConvertTimeFromUtc(DateTime.SpecifyKind(at, DateTimeKind.Utc), zone).Year)
            .OrderByDescending(g => g.Key)
            .Select(g => (g.Key, g.Count())));
        s.TopBooksThisMonth.AddRange(monthBooks.OrderByDescending(b => b.Value).Take(topBooks).Select(b => (b.Key, b.Value)));
        return s;
    }

    /// <summary>
    /// The listener's time zone: the browser's IANA name where the server knows it, else its UTC offset in minutes (east
    /// positive), else UTC.
    /// </summary>
    public static TimeZoneInfo Zone(string? timeZone, int? offsetMinutes)
    {
        if (!string.IsNullOrWhiteSpace(timeZone) && TimeZoneInfo.TryFindSystemTimeZoneById(timeZone.Trim(), out var zone))
        {
            return zone;
        }

        if (offsetMinutes is int m && Math.Abs(m) <= 14 * 60)
        {
            var name = "UTC" + (m < 0 ? "-" : "+") + TimeSpan.FromMinutes(Math.Abs(m)).ToString(@"hh\:mm", CultureInfo.InvariantCulture);
            return TimeZoneInfo.CreateCustomTimeZone(name, TimeSpan.FromMinutes(m), name, name);
        }

        return TimeZoneInfo.Utc;
    }
}
