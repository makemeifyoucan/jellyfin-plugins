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

    // At start, before any job can run.
    private void CleanUpKilledJob()
    {
        if (_runningFile.Read<RunningJob>() is not { } job)
        {
            return;
        }

        foreach (var partial in job.Partials)
        {
            KillWriter(partial);
            TryDelete(partial);
        }

        try
        {
            if (Directory.Exists(job.Work))
            {
                Directory.Delete(job.Work, true);
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            _logger.LogWarning(ex, "DogEar couldn't delete the work folder {Folder} of a change the server was stopped in", job.Work);
        }

        var finished = job.Committing && job.Finals.All(File.Exists) && job.Originals.All(m => File.Exists(m.To) && !File.Exists(m.From));
        if (job.Committing && !finished)
        {
            // Cut off in its commit: the new files placed so far go (each has a name of its own: FreeName), and the
            // originals moved so far come back.
            job.Finals.ForEach(TryDelete);
            RestoreOriginals(job.Folder, job.Originals.Where(m => File.Exists(m.To) && !File.Exists(m.From)).Select(m => (m.From, m.To)).ToList());
            ForgetMigration(job.NewPaths);
            _monitor.ReportFileSystemChanged(job.Folder);
        }

        _logger.LogWarning(
            "DogEar: the server was stopped while it changed the files of {Folder}; {What}",
            job.Folder,
            !job.Committing ? "its unfinished new files were deleted, and the book is as it was" : finished ? "the change had finished, and is kept" : "the change was undone, and the book is as it was");
        _runningFile.Delete();
    }

    // The ffmpeg of a killed server goes on writing a partial file with no one waiting for it. Found by its command line,
    // which names the file (Linux; elsewhere it ends with the stop of the server's own process group, or runs out).
    private void KillWriter(string partial)
    {
        if (!OperatingSystem.IsLinux())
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
                    && args.Contains(partial, StringComparer.Ordinal))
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
