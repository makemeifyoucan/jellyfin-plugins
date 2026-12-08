using System;
using System.IO;

namespace Jellyfin.Plugin.ServerControlInterface;

/// <summary>
/// How the plugin writes its files: aside, then moved over, so a cut-off write leaves the old file whole. The settings
/// file (<see cref="WriteSettings"/>) too, but where that can't be done, in place.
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
    public static void Write(string path, byte[] bytes) => Write(path, bytes, false);

    /// <summary>
    /// Writes the settings file as <see cref="Write(string, byte[])"/> does, beside the file a link points to (the link
    /// stays one), with the old file's mode. Where the new file can't be made beside it (a folder the server can't write
    /// in) or moved over it (a file mounted on its own into a container: a rename over it fails), in place, as Jellyfin
    /// writes it (Emby.Server.Implementations/Serialization/MyXmlSerializer.cs:72-78), then flushed. A write that fails
    /// part-way (a full disk) is thrown, not tried in place: truncating would free the space another process can take.
    /// </summary>
    public static void WriteSettings(string path, byte[] bytes)
    {
        var file = new FileInfo(path);
        Write(file.LinkTarget is null ? path : file.ResolveLinkTarget(true)!.FullName, bytes, true);
    }

    private static void Write(string path, byte[] bytes, bool orInPlace)
    {
        var folder = Path.GetDirectoryName(Path.GetFullPath(path))!;
        Directory.CreateDirectory(folder);
        RemoveLeftovers(folder, Path.GetFileName(path));
        var temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        var writing = false;
        try
        {
            using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write))
            {
                if (orInPlace && !OperatingSystem.IsWindows() && File.Exists(path))
                {
                    File.SetUnixFileMode(stream.SafeFileHandle, File.GetUnixFileMode(path));
                }

                writing = true;
                stream.Write(bytes);
                stream.Flush(true);
                writing = false;
            }

            File.Move(temp, path, true);
        }
        catch (Exception ex) when (orInPlace && !writing && ex is IOException or UnauthorizedAccessException)
        {
            Remove(temp);
            using var stream = new FileStream(path, FileMode.Create, FileAccess.Write);
            stream.Write(bytes);
            stream.Flush(true);
        }
        catch
        {
            Remove(temp);
            throw;
        }
    }

    // The failure that matters is the write's.
    private static void Remove(string temp)
    {
        try
        {
            File.Delete(temp);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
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
