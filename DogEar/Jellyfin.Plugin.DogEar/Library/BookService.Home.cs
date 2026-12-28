using System;
using System.Collections.Generic;
using System.Linq;
using Jellyfin.Database.Implementations.Entities;
using Jellyfin.Plugin.DogEar.Api;
using Jellyfin.Plugin.DogEar.Playback;

namespace Jellyfin.Plugin.DogEar.Library;

/// <summary>
/// The home rows (Continue Listening, Recently Added, Listen again), chosen from the user's books and their progress.
/// </summary>
public sealed partial class BookService
{
    /// <summary>
    /// The user's books, each with its progress: what the home rows choose from. <paramref name="libraries"/>: the user's
    /// library ids (<see cref="GetUserLibraryIds"/>), when the caller has them already.
    /// </summary>
    public List<(Book Book, ResumePoint Resume)> BooksWithProgress(User user, HashSet<Guid>? libraries = null) =>
        GetVisibleBooks(user, libraries: libraries).Select(b => (b, GetResume(b, user))).ToList();

    /// <summary>
    /// The home rows asked for, in one pass over the user's books and their progress (<see cref="BooksWithProgress"/>).
    /// Continue Listening: books in progress, plus the next unstarted book of any series the user is part-way
    /// through (only when nothing in that series is in progress, so there is never a second card for one series).
    /// Recently Added: newest books the user has never started. Listen again: finished books, the most recently
    /// finished first. <paramref name="libraries"/>: as there.
    /// </summary>
    public HomeDto GetHome(User user, IReadOnlyList<(Book Book, ResumePoint Resume)> all, int limit, HomeRows rows, HashSet<Guid>? libraries = null)
    {
        // Progress is needed for every book to choose; the full card (cover tag etc.) only for the ones shown.
        var home = new HomeDto();
        if (rows.RecentlyAdded)
        {
            home.RecentlyAdded = all.Where(x => !x.Resume.IsStarted)
                .OrderByDescending(x => x.Book.DateAdded)
                .Take(limit)
                .Select(x => ToSummary(x.Book, user, x.Resume, libraries))
                .ToList();
        }

        if (rows.ListenAgain)
        {
            home.ListenAgain = all.Where(x => x.Resume.IsFinished)
                .OrderByDescending(x => x.Resume.LastActivityUtc ?? DateTime.MinValue)
                .Take(limit)
                .Select(x => ToSummary(x.Book, user, x.Resume, libraries))
                .ToList();
        }

        if (!rows.ContinueListening)
        {
            return home;
        }

        var shelf = new List<(Book Book, ResumePoint Resume, DateTime Activity, bool Next)>();

        foreach (var x in all)
        {
            if (x.Resume.IsInProgress)
            {
                shelf.Add((x.Book, x.Resume, x.Resume.LastActivityUtc ?? DateTime.MinValue, false));
            }
        }

        if (rows.NextInSeries)
        {
            foreach (var g in all.Where(x => !string.IsNullOrWhiteSpace(x.Book.Series))
                         .GroupBy(x => (x.Book.Series?.ToUpperInvariant(), (x.Book.Author ?? string.Empty).ToUpperInvariant())))
            {
                var ordered = Book.InSeriesOrder(g, x => x.Book).ToList();
                if (ordered.Any(x => x.Resume.IsInProgress) || !ordered.Any(x => x.Resume.IsFinished))
                {
                    continue; // already on the shelf via its in-progress book, or the series hasn't been started
                }

                var next = Book.NextInSeries(ordered, ordered.FindLastIndex(x => x.Resume.IsFinished), x => x.Book, x => x.Resume.IsFinished);
                if (next.Book is null)
                {
                    continue;
                }

                var activity = ordered.Max(x => x.Resume.LastActivityUtc) ?? DateTime.MinValue;
                shelf.Add((next.Book, next.Resume, activity, true));
            }
        }

        home.ContinueListening = shelf.OrderByDescending(x => x.Activity).Take(limit).Select(x =>
        {
            var s = ToSummary(x.Book, user, x.Resume, libraries);
            s.NextInSeries = x.Next;
            return s;
        }).ToList();
        return home;
    }
}
