using System;
using System.Collections.Generic;
using System.Globalization;
using System.Linq;
using Jellyfin.Plugin.DogEar.Api;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// A user's listening (a <see cref="UserListening"/>) worked out in their own time zone: totals for today, the last 7 days,
/// this month and this year, streaks of days in a row, the last 30 days one by one, books finished per year, and the most
/// listened books this month. Pure, for tests.
/// </summary>
public static class ListeningStats
{
    /// <summary>A day counts towards a streak with at least this much listening.</summary>
    public const int StreakDaySeconds = 60;

    public const int ShownDays = 30;

    public const int TopBooks = 6;

    /// <summary>
    /// The stats, all but the top books' cards: every book listened to this month comes as an id, most listened first, for
    /// the caller to show the first <see cref="TopBooks"/> still in the library.
    /// </summary>
    public static (ListeningStatsDto Stats, List<(Guid Book, long Seconds)> TopBooks) Compute(UserListening log, TimeZoneInfo zone, DateTime nowUtc)
    {
        var today = DateOnly.FromDateTime(TimeZoneInfo.ConvertTimeFromUtc(nowUtc, zone));
        var perDay = new Dictionary<DateOnly, long>();
        var monthBooks = new Dictionary<Guid, long>();
        var s = new ListeningStatsDto();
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
        }

        for (var i = ShownDays - 1; i >= 0; i--)
        {
            var day = today.AddDays(-i);
            var seconds = perDay.GetValueOrDefault(day);
            s.Days.Add(new ListeningDayDto { Date = day.ToString("yyyy-MM-dd", CultureInfo.InvariantCulture), Seconds = seconds });
            s.WeekSeconds += i < 7 ? seconds : 0;
        }

        s.TodaySeconds = perDay.GetValueOrDefault(today);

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

        // A finish 0.9.5.0 dated year 1 (a book Jellyfin marked played without a date, listened to again) has no year to
        // list it under: it still counts towards the book's times finished, as stored.
        s.FinishedPerYear.AddRange(log.Finished.Values
            .SelectMany(list => list)
            .Where(at => ResumeCalculator.Known(at) is not null)
            .GroupBy(at => TimeZoneInfo.ConvertTimeFromUtc(DateTime.SpecifyKind(at, DateTimeKind.Utc), zone).Year)
            .OrderByDescending(g => g.Key)
            .Select(g => new FinishedYearDto { Year = g.Key, Count = g.Count() }));
        return (s, monthBooks.OrderByDescending(b => b.Value).Select(b => (b.Key, b.Value)).ToList());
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

        if (offsetMinutes is int m and >= -14 * 60 and <= 14 * 60)
        {
            var name = "UTC" + (m < 0 ? "-" : "+") + TimeSpan.FromMinutes(Math.Abs(m)).ToString(@"hh\:mm", CultureInfo.InvariantCulture);
            return TimeZoneInfo.CreateCustomTimeZone(name, TimeSpan.FromMinutes(m), name, name);
        }

        return TimeZoneInfo.Utc;
    }
}
