using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Globalization;
using System.IO;
using System.Linq;
using System.Threading.Tasks;

namespace Jellyfin.Plugin.ServerControlInterface.Sessions;

/// <summary>How hard the server works: CPU of Jellyfin and of its ffmpeg processes, and memory.</summary>
public sealed class LoadLine
{
    /// <summary>Gets or sets Jellyfin's own share of the machine's CPU, 0-100 (all cores together).</summary>
    public double JellyfinCpu { get; set; }

    /// <summary>Gets or sets the share of the machine's CPU used by Jellyfin's ffmpeg processes (converting), 0-100.</summary>
    public double FfmpegCpu { get; set; }

    public int FfmpegProcesses { get; set; }

    /// <summary>Gets or sets the cores Jellyfin may use (a container's CPU limit included).</summary>
    public int Cores { get; set; }

    public long JellyfinMemoryBytes { get; set; }

    /// <summary>Gets or sets the machine's memory, or the container's limit when it has one; null when unknown.</summary>
    public long? MemoryTotalBytes { get; set; }

    /// <summary>Gets or sets the memory still available (the container's room left under its limit, when it has one).</summary>
    public long? MemoryAvailableBytes { get; set; }

    /// <summary>Gets or sets a value indicating whether the memory figures are a container's limit rather than the machine's.</summary>
    public bool MemoryIsContainerLimit { get; set; }
}

/// <summary>
/// Samples CPU time between two looks: the first look (or one after a long gap) waits half a second for a second
/// sample, later looks use the previous one.
/// </summary>
public sealed class ServerLoad
{
    private static readonly TimeSpan Fresh = TimeSpan.FromSeconds(30);

    private readonly object _lock = new();
    private DateTime _at;
    private TimeSpan _self;
    private Dictionary<int, TimeSpan> _ffmpeg = new();

    /// <summary>A share of all cores, 0-100, from CPU time used over a stretch of wall time.</summary>
    public static double CpuPercent(TimeSpan cpu, TimeSpan wall, int cores)
    {
        if (wall <= TimeSpan.Zero || cores <= 0 || cpu <= TimeSpan.Zero)
        {
            return 0;
        }

        return Math.Round(Math.Min(100, cpu.TotalMilliseconds / wall.TotalMilliseconds / cores * 100), 1);
    }

    /// <summary>MemTotal and MemAvailable from /proc/meminfo's text, in bytes.</summary>
    public static (long? Total, long? Available) ParseMemInfo(string text)
    {
        long? Read(string key)
        {
            var line = text.Split('\n').FirstOrDefault(l => l.StartsWith(key + ":", StringComparison.Ordinal));
            var number = line?.Split(new[] { ' ', '\t' }, StringSplitOptions.RemoveEmptyEntries).Skip(1).FirstOrDefault();
            return long.TryParse(number, NumberStyles.Integer, CultureInfo.InvariantCulture, out var kb) ? kb * 1024 : null;
        }

        return (Read("MemTotal"), Read("MemAvailable"));
    }

    /// <summary>A cgroup v2 memory file (memory.max, memory.current) in bytes; null for "max" or anything unreadable.</summary>
    public static long? ParseCgroupBytes(string? text)
    {
        return long.TryParse(text?.Trim(), NumberStyles.Integer, CultureInfo.InvariantCulture, out var bytes) && bytes > 0 && bytes < long.MaxValue / 2 ? bytes : null;
    }

    public async Task<LoadLine> SampleAsync(string ffmpegName)
    {
        var (at, self, ffmpeg) = Take(ffmpegName);
        DateTime prevAt;
        TimeSpan prevSelf;
        Dictionary<int, TimeSpan> prevFfmpeg;
        lock (_lock)
        {
            prevAt = _at;
            prevSelf = _self;
            prevFfmpeg = _ffmpeg;
        }

        if (prevAt == default || at - prevAt > Fresh)
        {
            prevAt = at;
            prevSelf = self;
            prevFfmpeg = ffmpeg;
            await Task.Delay(500).ConfigureAwait(false);
            (at, self, ffmpeg) = Take(ffmpegName);
        }

        lock (_lock)
        {
            _at = at;
            _self = self;
            _ffmpeg = ffmpeg;
        }

        var wall = at - prevAt;
        var cores = Environment.ProcessorCount;
        // A process that started since the last look counts from zero; one that ended is gone from both.
        var ffmpegCpu = ffmpeg.Sum(p => (p.Value - (prevFfmpeg.TryGetValue(p.Key, out var was) ? was : TimeSpan.Zero)).Ticks);
        var load = new LoadLine
        {
            JellyfinCpu = CpuPercent(self - prevSelf, wall, cores),
            FfmpegCpu = CpuPercent(TimeSpan.FromTicks(Math.Max(0, ffmpegCpu)), wall, cores),
            FfmpegProcesses = ffmpeg.Count,
            Cores = cores,
            JellyfinMemoryBytes = Environment.WorkingSet
        };
        Memory(load);
        return load;
    }

    private static (DateTime At, TimeSpan Self, Dictionary<int, TimeSpan> Ffmpeg) Take(string ffmpegName)
    {
        var ffmpeg = new Dictionary<int, TimeSpan>();
        foreach (var p in Process.GetProcessesByName(ffmpegName))
        {
            try
            {
                ffmpeg[p.Id] = p.TotalProcessorTime;
            }
            catch (Exception ex) when (ex is InvalidOperationException or System.ComponentModel.Win32Exception or NotSupportedException)
            {
                // ended meanwhile, or not ours to read
            }
            finally
            {
                p.Dispose();
            }
        }

        using var self = Process.GetCurrentProcess();
        return (DateTime.UtcNow, self.TotalProcessorTime, ffmpeg);
    }

    private static void Memory(LoadLine load)
    {
        try
        {
            var limit = ParseCgroupBytes(ReadOrNull("/sys/fs/cgroup/memory.max"));
            var used = ParseCgroupBytes(ReadOrNull("/sys/fs/cgroup/memory.current"));
            var (total, available) = File.Exists("/proc/meminfo") ? ParseMemInfo(File.ReadAllText("/proc/meminfo")) : (null, null);
            if (limit is { } l && used is { } u && (total is null || l < total))
            {
                load.MemoryTotalBytes = l;
                load.MemoryAvailableBytes = Math.Max(0, l - u);
                load.MemoryIsContainerLimit = true;
                return;
            }

            load.MemoryTotalBytes = total ?? GC.GetGCMemoryInfo().TotalAvailableMemoryBytes;
            load.MemoryAvailableBytes = available;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            load.MemoryTotalBytes = null;
        }
    }

    private static string? ReadOrNull(string path)
    {
        try
        {
            return File.Exists(path) ? File.ReadAllText(path) : null;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            return null;
        }
    }
}
