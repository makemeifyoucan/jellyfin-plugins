using System;
using System.Collections.Generic;

namespace Jellyfin.Plugin.DogEar.Playback;

/// <summary>
/// What we know about one file of a book for one user.
/// </summary>
public sealed class FileProgressInput
{
    public long RuntimeTicks { get; set; }

    /// <summary>Gets or sets the position recorded by this plugin (exact, ignores Jellyfin's resume thresholds).</summary>
    public long? TrackedPositionTicks { get; set; }

    public bool TrackedFinished { get; set; }

    public DateTime? TrackedUpdatedUtc { get; set; }

    /// <summary>Gets or sets Jellyfin's own saved position.</summary>
    public long JellyfinPositionTicks { get; set; }

    public bool JellyfinPlayed { get; set; }

    public DateTime? JellyfinLastPlayedUtc { get; set; }
}

/// <summary>
/// Where a user should continue a book.
/// </summary>
public sealed class ResumePoint
{
    public int FileIndex { get; set; }

    public long PositionTicks { get; set; }

    public long BookPositionTicks { get; set; }

    public long BookDurationTicks { get; set; }

    public bool IsStarted { get; set; }

    public bool IsFinished { get; set; }

    public DateTime? LastActivityUtc { get; set; }

    /// <summary>Gets whether the book is started and not finished.</summary>
    public bool IsInProgress => IsStarted && !IsFinished;

    /// <summary>Gets whether the user has listened to the book at all.</summary>
    public bool IsListened => IsStarted || IsFinished;

    public double Percent => BookDurationTicks <= 0 ? 0 : Math.Clamp(100.0 * BookPositionTicks / BookDurationTicks, 0, 100);
}

/// <summary>
/// Works out book-level progress from per-file progress. Pure so it can be unit tested.
/// </summary>
public static class ResumeCalculator
{
    /// <summary>Within this distance of the end a file counts as finished.</summary>
    public static readonly long EndToleranceTicks = TimeSpan.FromSeconds(3).Ticks;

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

        var lastIndex = -1;
        DateTime? lastTime = null;
        long lastPos = 0;
        var lastFinished = false;
        var finishedCount = 0;

        for (var i = 0; i < files.Count; i++)
        {
            Effective(files[i], out var pos, out var finished, out var time);
            if (finished)
            {
                finishedCount++;
            }

            if (time.HasValue && (!lastTime.HasValue || time.Value >= lastTime.Value))
            {
                lastTime = time;
                lastIndex = i;
                lastPos = pos;
                lastFinished = finished;
            }
        }

        result.LastActivityUtc = lastTime;

        if (finishedCount == files.Count)
        {
            result.IsStarted = true;
            result.IsFinished = true;
            result.FileIndex = files.Count - 1;
            result.PositionTicks = 0;
            result.BookPositionTicks = total;
            return result;
        }

        if (lastIndex < 0)
        {
            return result; // never played
        }

        result.IsStarted = true;
        var runtime = files[lastIndex].RuntimeTicks;
        var atEnd = lastFinished || (runtime > 0 && lastPos >= runtime - EndToleranceTicks);

        if (atEnd)
        {
            // Move to the next file that isn't finished.
            var next = -1;
            for (var i = lastIndex + 1; i < files.Count; i++)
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
                result.IsFinished = true;
                result.FileIndex = files.Count - 1;
                result.PositionTicks = 0;
                result.BookPositionTicks = total;
                return result;
            }

            result.FileIndex = next;
            result.PositionTicks = 0;
        }
        else
        {
            result.FileIndex = lastIndex;
            result.PositionTicks = Math.Max(0, lastPos);
        }

        long before = 0;
        for (var i = 0; i < result.FileIndex; i++)
        {
            before += Math.Max(0, files[i].RuntimeTicks);
        }

        result.BookPositionTicks = before + result.PositionTicks;
        return result;
    }

    private static void Effective(FileProgressInput f, out long pos, out bool finished, out DateTime? time)
    {
        // The plugin's own record is exact, so it wins whenever there is one. Jellyfin's played flag and dates follow its
        // own rules (an audiobook counts as played in its last 5 minutes, and the date moves with every report, paused
        // or not), so they say nothing about where the listener is. An explicit "mark played" or "unplayed" in Jellyfin
        // is the listener's word: WatchState copies it into the plugin's record when it is made.
        if (!f.TrackedUpdatedUtc.HasValue)
        {
            pos = f.JellyfinPositionTicks;
            finished = f.JellyfinPlayed;
            time = f.JellyfinLastPlayedUtc ?? (f.JellyfinPlayed ? DateTime.MinValue.AddDays(1) : null);
        }
        else
        {
            pos = f.TrackedPositionTicks ?? 0;
            finished = f.TrackedFinished;
            time = f.TrackedUpdatedUtc;
        }
    }
}
