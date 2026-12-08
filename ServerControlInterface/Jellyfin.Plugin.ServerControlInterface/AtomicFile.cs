using System;
using System.IO;

namespace Jellyfin.Plugin.ServerControlInterface;

/// <summary>
/// How the plugin writes the files in its data folder: aside, then moved over, so a cut-off write leaves the old file
/// whole. Not the settings file, which is written in place, as Jellyfin writes it (<c>Plugin.SaveConfiguration</c>).
/// </summary>
public static class AtomicFile
{
    /// <summary>
    /// Writes <paramref name="bytes"/> to <paramref name="path"/>, creating its folder. The temporary file has a name of its
    /// own (two copies of the plugin can write at once, see the remarks on <see cref="Plugin"/>) and is removed if the write
    /// or the move fails, which is then thrown. It reaches the disk before the move, so a power cut can't leave the file
    /// empty; one an interrupted write left behind (the server killed) is removed by a later write, once it is old enough
    /// not to be another copy's write in progress.
    /// </summary>
    public static void Write(string path, byte[] bytes)
    {
        var folder = Path.GetDirectoryName(Path.GetFullPath(path))!;
        Directory.CreateDirectory(folder);
        RemoveLeftovers(folder, Path.GetFileName(path));
        var temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        try
        {
            using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write))
            {
                stream.Write(bytes);
                stream.Flush(true);
            }

            File.Move(temp, path, true);
        }
        catch
        {
            try
            {
                File.Delete(temp);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                // the failure that matters is the write's
            }

            throw;
        }
    }

    private static void RemoveLeftovers(string folder, string name)
    {
        try
        {
            foreach (var leftover in Directory.EnumerateFiles(folder, name + ".*.tmp"))
            {
                if (DateTime.UtcNow - File.GetLastWriteTimeUtc(leftover) > TimeSpan.FromMinutes(10))
                {
                    File.Delete(leftover);
                }
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            // tried again at the next write
        }
    }
}
