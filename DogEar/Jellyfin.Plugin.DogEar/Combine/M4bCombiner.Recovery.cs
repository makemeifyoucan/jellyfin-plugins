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
/// its originals (dogear-convert-killed-leftovers). The running job is on record (combine-running.json, written before
/// its first file and again before its commit), and the next start cleans up after it: a commit that finished is kept,
/// one that didn't is undone, the book left as it was.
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

    // At start, before any job can run. Never fails the start: a hosted service's StartAsync that throws stops
    // Jellyfin's (jellyfin-server v12.4 `Jellyfin.Server/Program.cs:235`), at every start while the record stays.
    private void CleanUpKilledJob()
    {
        RunningJob? job = null;
        try
        {
            job = _runningFile.Read<RunningJob>();
            if (job is not null && CleanUp(job))
            {
                _runningFile.Delete();
            }
        }
        catch (Exception ex)
        {
            _logger.LogError(ex, "DogEar couldn't clean up after the change the server was stopped in ({Folder}); its record is set aside", job?.Folder);
            _runningFile.Delete();
        }
    }

    // Returns false when the record must stay: an original that couldn't be put back is tried again at the next start.
    private bool CleanUp(RunningJob job)
    {
        // The new files the commit placed: there, with their partial file gone (moved to them). A file of that name that
        // came since, with its partial still there, isn't the job's.
        var placed = job.Finals.Where((f, i) => File.Exists(f) && !File.Exists(job.Partials[i])).ToList();
        KillWriters(job.Partials);
        job.Partials.ForEach(TryDelete);
        TryDeleteWork(job.Work);
        string what;
        if (!job.Committing)
        {
            what = "its unfinished new files were deleted, and the book is as it was";
        }
        else if (placed.Count == job.Finals.Count && job.Originals.All(Moved))
        {
            what = "the change had finished, and is kept";
        }
        else if (job.Originals.All(m => Moved(m) || File.Exists(m.From)))
        {
            var back = UndoCommit(job.Folder, placed, job.Originals.Where(Moved).Select(m => (m.From, m.To)).ToList(), job.NewPaths);
            _monitor.ReportFileSystemChanged(job.Folder);
            if (!back)
            {
                _logger.LogError("DogEar: the server was stopped while it changed the files of {Folder}, and not every original could be put back yet: the next start tries again", job.Folder);
                return false;
            }

            what = "the change was undone, and the book is as it was";
        }
        else
        {
            // An original in neither place (removed by hand since, the record left behind): the new files may be all the
            // book has, so nothing is undone.
            what = "some of its original files are gone, so its new files were left as they are";
        }

        _logger.LogWarning("DogEar: the server was stopped while it changed the files of {Folder}; {What}", job.Folder, what);
        return true;

        static bool Moved(RunningMove m) => File.Exists(m.To) && !File.Exists(m.From);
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
