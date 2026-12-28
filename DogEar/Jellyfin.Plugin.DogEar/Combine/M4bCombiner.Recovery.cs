using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.DogEar.Combine;

/// <summary>
/// A job cut off by the server being killed (the OOM killer, a crash, a power cut, a stop that timed out): its
/// partial files, its work folder and its ffmpeg were left behind, and one cut off in its commit left the book without
/// its originals (dogear-bug-convert-killed-leftovers). The running job is on record (combine-running.json, written
/// before its first file and again before its commit), and the next start cleans up after it: a commit that finished is
/// kept, one that didn't is undone, the book left as it was.
/// </summary>
public sealed partial class M4bCombiner
{
    // Called by the job, under _one: a job that can't be on record doesn't start writing.
    private void NoteJob(RunningJob job)
    {
        if (!_runningFile.Write(System.Text.Json.JsonSerializer.Serialize(job)))
        {
            throw new InvalidOperationException("DogEar couldn't save its record of the job (see the server log), so nothing was changed.");
        }
    }

    // Keeps the originals an undo couldn't put back, and only them, in memory and on record: no job starts meanwhile
    // (Stuck), the originals folder isn't deleted (DeleteOriginals), and the next start tries again (CleanUp). Never
    // throws: a record it can't write is logged with its moves, for putting them back by hand, and the job that follows
    // is still refused (in memory), so it can't write its own record over the old one.
    private void KeepUndo(RunningJob job)
    {
        // With the drive gone as well (what failed the change may be that), none can be seen aside: each not back counts.
        var away = !Directory.Exists(job.Folder);
        var left = new RunningJob
        {
            Folder = job.Folder,
            Committing = true,
            Undoing = true,
            Originals = job.Originals.Where(m => File.Exists(m.To) || away).ToList()
        };
        lock (_stuckLock)
        {
            _stuck = left;
        }

        var json = System.Text.Json.JsonSerializer.Serialize(left);
        if (!_runningFile.Write(json))
        {
            _logger.LogError("DogEar couldn't keep its record of the originals still to put back in {Folder}: {Moves}", job.Folder, json);
        }
    }

    /// <summary>
    /// Why no change can start: an earlier one's undo left originals aside (KeepUndo), and its record must stay until a
    /// start puts them back. Null once every one of them is out of the originals folder (moved back by hand): the record
    /// then goes. Or one cut off with the server is still to clean up after, its drive not there (CleanUp): that is done
    /// here once the drive is.
    /// </summary>
    /// <returns>The reason, or null.</returns>
    public string? Stuck() => StuckJob() is { } stuck ? StuckMessage(stuck) : null;

    // An empty library may be a drive that isn't mounted, or have lost its last book: only its admin knows.
    private string StuckMessage(RunningJob stuck) => Unreachable(stuck)
        ? $"DogEar still has the files of {stuck.Folder} to put right after a change that was cut off, and they can't be reached now: its library's folder is empty or missing. Until they can, no other book can be changed. If they are gone for good, make an empty folder in the library's folder, and DogEar lets them go."
        : $"An earlier change couldn't put back all the original files of {stuck.Folder} (see the server log). Restart the server to try again, or move them back from {OriginalsFolder} by hand.";

    // Under the lock: two requests that find the originals back by hand delete the record once, before any job can start
    // and write its own (the job checks Stuck first).
    private RunningJob? StuckJob()
    {
        lock (_stuckLock)
        {
            if (_stuck is not { } stuck || Unreachable(stuck))
            {
                return _stuck; // with its drive away, every original looks moved back
            }

            if (stuck.Waiting)
            {
                _stuck = null;
                stuck.Waiting = false;
                CleanUpKilledJob(stuck); // may keep it, for another reason
                return _stuck;
            }

            if (stuck.Originals.All(m => !File.Exists(m.To)))
            {
                _runningFile.Delete();
                _stuck = null;
                _logger.LogInformation("DogEar: the originals of {Folder} that an earlier change couldn't put back are out of the originals folder: changes can start again", stuck.Folder);
            }

            return _stuck;
        }
    }

    // Whether a job's drive isn't mounted (yet): every file of it looks gone.
    private bool Unreachable(RunningJob job) => !Directory.Exists(job.Folder) && _index.OutOfReach(job.Folder);

    /// <summary>Test hook: runs in StartAsync between the read of the running record and the check of the hold.</summary>
    internal static Action? BeforeCleanUpCheck { get; set; }

    /// <summary>Test hook: runs before an undo moves an original back or deletes a file; one that throws is a file held open (Windows).</summary>
    internal static Action<string>? BeforeFile { get; set; }

    /// <summary>Test hook: runs inside the late cleanup's locked part, before it checks _stopping.</summary>
    internal static Action? InsideLateCleanUpLock { get; set; }

    // At start, before any job can run. When either combine file is unread, the cleanup waits for both: an undo forgets
    // its migration from the pending list and puts back the ones it replaced (UndoCommit, then ForgetMigration), a change
    // an unread list would lose once it reads. Meanwhile the start holds the job lock (_one), taken without waiting since
    // no job can have started yet: a combine waits for it, and Delete originals is refused (ChangeUnderWay). The check
    // and the subscription to the hold's end are made under the registry's lock, so the hold can't end between them.
    private void StartCleanUp()
    {
        var job = _runningFile.Read<RunningJob>();
        var readAtStart = !_runningFile.Unread;
        BeforeCleanUpCheck?.Invoke();
        _one.Wait(0);
        if (Storage.DataHold.IfHeld(() => _pendingFile.Unread || _runningFile.Unread, () => Storage.DataHold.Waiting += LateCleanUp))
        {
            _logger.LogWarning("DogEar can't read its record of a change stopped with the server yet: its cleanup runs once it can");
            return;
        }

        if (!readAtStart)
        {
            LateCleanUp(); // it read between the two: its record is read again
            return;
        }

        CleanUpKilledJob(job);
        ReportPending();
        _index.Rebuilt += OnRebuilt;
        _one.Release();
    }

    // At the hold's end (Storage.DataHold.Waiting), before its rebuild, which then starts the migrations. It unsubscribes
    // as it starts, so a hold that begins and ends again meanwhile doesn't run it twice. The record is read again: a
    // fresh answer (believed Missing, or Corrupt and moved aside) is no record, and isn't read; any answer that leaves
    // the file unread again (Unavailable, or a Missing after a Read: Missing once) keeps _one and the hold, and waits
    // for the next hold's end. A believed second Missing makes the answer fresh, so it can't loop.
    private void LateCleanUp()
    {
        Storage.DataHold.Waiting -= LateCleanUp;
        if (_stopping.IsCancellationRequested)
        {
            return; // raised just as it was stopped
        }

        while (true)
        {
            var job = _runningFile.Reread<RunningJob>();
            if (!_runningFile.Unread)
            {
                CleanUpKilledJob(job);
                ReportPending();
                break;
            }

            lock (_pendingLock)
            {
                if (_stopping.IsCancellationRequested
                    || Storage.DataHold.IfHeld(() => _runningFile.Unread, () => Storage.DataHold.Waiting += LateCleanUp))
                {
                    return;
                }
            }

            // read again by its timer between the two: read once more
        }

        lock (_pendingLock)
        {
            InsideLateCleanUpLock?.Invoke();
            if (_stopping.IsCancellationRequested)
            {
                return; // stopped or disposed meanwhile: no subscription, and _one isn't let go after its disposal
            }

            _index.Rebuilt += OnRebuilt;
            _one.Release();
        }
    }

    // Under _pendingLock (StopAsync and Dispose).
    private void Stop()
    {
        _stopping.Cancel();
        _index.Rebuilt -= OnRebuilt;
        _books.FavoriteSaved -= OnFavoriteSaved;
        _books.ChaptersHeld -= ChaptersHeld;
        _books.FilesHeld -= FilesHeld;
        _books.RecordAwaited -= RecordAwaited;
        _listing.Added -= KeepMatch;
        Storage.DataHold.Waiting -= LateCleanUp;
    }

    // Before any job can run. Never fails the start: a hosted service's StartAsync that throws stops Jellyfin's
    // (jellyfin-server v12.4 `Jellyfin.Server/Program.cs:235`), at every start while the record stays.
    private void CleanUpKilledJob(RunningJob? job)
    {
        try
        {
            if (job is not null && CleanUp(job))
            {
                _runningFile.Delete();
            }
        }
        catch (Exception ex)
        {
            // Kept beside it for reading (what moved where), out of the way of the next start and of new jobs.
            var aside = _runningFile.Path + ".failed-" + DateTime.UtcNow.ToString("yyyyMMddHHmmss", System.Globalization.CultureInfo.InvariantCulture);
            try
            {
                File.Move(_runningFile.Path, aside, true);
            }
            catch (Exception moveEx) when (moveEx is IOException or UnauthorizedAccessException)
            {
                aside = _runningFile.Delete() ? "(deleted: it couldn't be moved)" : "(still in place: it couldn't be moved or deleted)";
            }

            _logger.LogError(ex, "DogEar couldn't clean up after the change the server was stopped in ({Folder}); its record is set aside as {Aside}", job?.Folder, aside);
        }
    }

    // Returns false when the record must stay: an original that couldn't be put back is tried again at the next start, and a
    // drive that isn't there is waited for (StuckJob).
    private bool CleanUp(RunningJob job)
    {
        // Its files taken for gone, the record was deleted, and the originals it says how to put back were left for good,
        // offered for deletion as if the change had finished.
        if (Unreachable(job))
        {
            job.Waiting = true;
            lock (_stuckLock)
            {
                _stuck = job;
            }

            _logger.LogWarning("DogEar: the server was stopped while it changed the files of {Folder}, which isn't there: it cleans up once the drive is", job.Folder);
            return false;
        }

        if (job.Undoing)
        {
            var back = RestoreOriginals(job.Folder, Aside(job));
            _listing.Report(job.Folder); // some may have come back
            if (!back)
            {
                KeepUndo(job);
                _logger.LogError("DogEar: not every original of {Folder} could be put back yet: the next start tries again", job.Folder);
                return false;
            }

            _logger.LogWarning("DogEar: put back the originals of {Folder} that an earlier change couldn't", job.Folder);
            return true;
        }

        // The new files the commit placed: there, with their partial file gone (moved to them). A file of that name that
        // came since, with its partial still there, isn't the job's.
        var placed = job.Finals.Where((f, i) => File.Exists(f) && !File.Exists(job.Partials[i])).ToList();
        var finished = placed.Count == job.Finals.Count && job.Originals.All(m => File.Exists(m.To) && !File.Exists(m.From));
        // An original in neither place (removed by hand since, the record left behind): the new files may be all the book has,
        // so nothing is undone.
        var undo = job.Committing && !finished && job.Originals.All(m => File.Exists(m.To) || File.Exists(m.From));
        KillWriters(job.Partials);
        // In an order that the next start can go on from when this one is cut off too: the originals first, the partial files last.
        // An original aside whose place something else has taken can't go back: the undo says so (KeepUndo).
        var allBack = !undo || UndoCommit(job.Folder, Aside(job), job.Migration, job.NewPaths);
        var left = undo ? DeleteNewFiles(placed) : [];
        job.Partials.ForEach(f => TryDelete(f));
        TryDeleteWork(job.Work);
        string what;
        if (!job.Committing)
        {
            what = "its unfinished new files were deleted, and the book is as it was";
        }
        else if (finished)
        {
            _listing.Report(job.Folder, job.NewPaths); // the server may have stopped before the new files were listed
            what = "the change had finished, and is kept";
        }
        else if (undo)
        {
            _listing.Report(job.Folder); // new files went, and originals came back, even when not all of them could
            if (!allBack)
            {
                KeepUndo(job);
                _logger.LogError("DogEar: the server was stopped while it changed the files of {Folder}, and not every original could be put back yet: the next start tries again", job.Folder);
                return false;
            }

            what = left.Count == 0 ? "the change was undone, and the book is as it was" : "the change was undone, but some of its new files are still beside the originals: delete them by hand";
        }
        else
        {
            what = "some of its original files are gone, so its new files were left as they are";
        }

        _logger.LogWarning("DogEar: the server was stopped while it changed the files of {Folder}; {What}", job.Folder, what);
        return true;

        static List<(string From, string To)> Aside(RunningJob job) => job.Originals.Where(m => File.Exists(m.To)).Select(m => (m.From, m.To)).ToList();
    }

    // The ffmpeg of a killed server goes on writing a partial file with no one waiting for it. Found by its command line,
    // which names the file (Linux; elsewhere it ends with the stop of the server's own process group, or runs out).
    private void KillWriters(IReadOnlyCollection<string> partials)
    {
        if (!OperatingSystem.IsLinux() || partials.Count == 0)
        {
            return;
        }

        foreach (var dir in Directory.EnumerateDirectories("/proc"))
        {
            try
            {
                if (!int.TryParse(Path.GetFileName(dir), out var pid))
                {
                    continue;
                }

                var args = File.ReadAllText(Path.Combine(dir, "cmdline")).Split('\0');
                if (args.Length > 1 && Path.GetFileNameWithoutExtension(args[0]).Contains("ffmpeg", StringComparison.OrdinalIgnoreCase)
                    && args.FirstOrDefault(a => partials.Contains(a)) is { } partial)
                {
                    using var writer = Process.GetProcessById(pid);
                    writer.Kill();
                    _logger.LogWarning("DogEar: stopped the ffmpeg (process {Pid}) still writing {File} after the server was stopped", pid, partial);
                }
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException or InvalidOperationException or System.ComponentModel.Win32Exception)
            {
                // gone meanwhile, or not ours to read or stop
            }
        }
    }

    /// <summary>The job running, on record so that a start after the server was killed can clean up after it.</summary>
    public sealed class RunningJob
    {
        /// <summary>Gets or sets the book's folder.</summary>
        public string Folder { get; set; } = string.Empty;

        /// <summary>Gets or sets the job's work folder.</summary>
        public string Work { get; set; } = string.Empty;

        /// <summary>Gets or sets the files ffmpeg writes, each moved to its final name in the commit.</summary>
        public List<string> Partials { get; set; } = new();

        /// <summary>Gets or sets the new files' final names, in the order of <see cref="Partials"/>.</summary>
        public List<string> Finals { get; set; } = new();

        /// <summary>Gets or sets a value indicating whether the commit has begun (set just before its migration is recorded).</summary>
        public bool Committing { get; set; }

        /// <summary>Gets or sets the book's files once changed (its recorded migration's).</summary>
        public List<string> NewPaths { get; set; } = new();

        /// <summary>Gets or sets the id of the migration the commit records (PendingMigration.Id): an undo forgets it.</summary>
        public Guid Migration { get; set; }

        /// <summary>
        /// Gets or sets a value indicating whether an undo left the originals in <see cref="Originals"/> aside: only they
        /// are put back (KeepUndo).
        /// </summary>
        public bool Undoing { get; set; }

        /// <summary>Gets or sets a value indicating whether the cleanup waits for the drive the folder is on.</summary>
        [System.Text.Json.Serialization.JsonIgnore]
        public bool Waiting { get; set; }

        /// <summary>Gets or sets where each original goes in the commit.</summary>
        public List<RunningMove> Originals { get; set; } = new();
    }

    /// <summary>An original's move into the originals folder.</summary>
    public sealed class RunningMove
    {
        public string From { get; set; } = string.Empty;

        public string To { get; set; } = string.Empty;
    }
}
