using System;
using System.Collections.Generic;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// Works out book-level progress from per-file progress. Pure so it can be unit tested.
/// </summary>
public static class ResumeCalculator
{
    /// <summary>Within this distance of the end a file counts as finished.</summary>
    public static readonly long EndToleranceTicks = TimeSpan.FromSeconds(3).Ticks;

    /// <summary>
    /// When a file Jellyfin marks played without a date was heard, for ordering only: as long ago as can be. It never
    /// leaves as a time (<see cref="Known"/>).
    /// </summary>
    public static readonly DateTime PlayedWithoutDate = DateTime.MinValue.AddDays(1);

    /// <summary>
    /// When a started file with nothing heard before it was heard, for ordering only (BookService's start resume): just
    /// after <see cref="PlayedWithoutDate"/>, as a book is heard in order. It never leaves as a time either.
    /// </summary>
    public static readonly DateTime StartedWithoutDate = PlayedWithoutDate.AddTicks(1);

    /// <summary>
    /// Whether a position is at the end of a file of this length, within <see cref="EndToleranceTicks"/>. A file whose
    /// length isn't known (0) never is.
    /// </summary>
    public static bool AtEnd(long pos, long runtime) => runtime > 0 && pos >= runtime - EndToleranceTicks;

    public static ResumePoint Calculate(IReadOnlyList<FileProgressInput> files)
    {
        ArgumentNullException.ThrowIfNull(files);
        var result = new ResumePoint();
        long total = 0;
        foreach (var f in files)
        {
            total += Math.Max(0, f.RuntimeTicks);
        }

        result.BookDurationTicks = total;
        if (files.Count == 0)
        {
            return result;
        }

        var last = LastHeard(files);
        result.LastActivityUtc = Known(last.Time);

        if (last.AllFinished)
        {
            return Finished();
        }

        if (last.Index < 0)
        {
            return result; // never played
        }

        result.IsStarted = true;
        if (last.Finished || AtEnd(last.Pos, files[last.Index].RuntimeTicks))
        {
            // Move to the next file that isn't finished.
            var next = -1;
            for (var i = last.Index + 1; i < files.Count; i++)
            {
                Effective(files[i], out _, out var fin, out _);
                if (!fin)
                {
                    next = i;
                    break;
                }
            }

            if (next < 0)
            {
                return Finished();
            }

            result.FileIndex = next;
            result.PositionTicks = 0;
        }
        else
        {
            result.FileIndex = last.Index;
            result.PositionTicks = Math.Max(0, last.Pos);
        }

        long before = 0;
        for (var i = 0; i < result.FileIndex; i++)
        {
            before += Math.Max(0, files[i].RuntimeTicks);
        }

        result.BookPositionTicks = before + result.PositionTicks;
        return result;

        ResumePoint Finished()
        {
            result.IsStarted = true;
            result.IsFinished = true;
            result.FileIndex = files.Count - 1;
            result.PositionTicks = 0;
            result.BookPositionTicks = total;
            return result;
        }
    }

    // The file heard last (the later one of two heard at the same time; Index -1: none was heard), and whether every file is finished.
    private static (int Index, long Pos, bool Finished, DateTime? Time, bool AllFinished) LastHeard(IReadOnlyList<FileProgressInput> files)
    {
        (int Index, long Pos, bool Finished, DateTime? Time, bool AllFinished) last = (-1, 0, false, null, true);
        for (var i = 0; i < files.Count; i++)
        {
            Effective(files[i], out var pos, out var finished, out var time);
            last.AllFinished &= finished;
            if (time.HasValue && (!last.Time.HasValue || time.Value >= last.Time.Value))
            {
                last = (i, pos, finished, time, last.AllFinished);
            }
        }

        return last;
    }

    /// <summary>
    /// A time as one that can be shown or stored: null when it isn't known (<see cref="PlayedWithoutDate"/>,
    /// <see cref="StartedWithoutDate"/>, or a date from before them), so a caller's own fallback applies rather than a
    /// finish dated year 1.
    /// </summary>
    public static DateTime? Known(DateTime? time) => time > StartedWithoutDate ? time : null;

    internal static void Effective(FileProgressInput f, out long pos, out bool finished, out DateTime? time)
    {
        // The plugin's own record is exact, so it wins whenever there is one. Jellyfin's played flag and dates follow its
        // own rules (an audiobook counts as played in its last 5 minutes, and the date moves with every report, paused
        // or not), so they say nothing about where the listener is. An explicit "mark played" or "unplayed" in Jellyfin
        // is the listener's word: WatchState copies it into the plugin's record when it is made.
        if (!f.TrackedUpdatedUtc.HasValue)
        {
            pos = f.JellyfinPositionTicks;
            finished = f.JellyfinPlayed;
            time = f.JellyfinLastPlayedUtc ?? (f.JellyfinPlayed ? PlayedWithoutDate : null);
        }
        else
        {
            pos = f.TrackedPositionTicks ?? 0;
            finished = f.TrackedFinished;
            time = f.TrackedUpdatedUtc;
        }
    }
}
