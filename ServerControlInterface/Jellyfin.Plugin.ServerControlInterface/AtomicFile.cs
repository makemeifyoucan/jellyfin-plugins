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
    public static void Write(string path, byte[] bytes) => Write(path, bytes, false, null, null);

    /// <summary>
    /// Writes as <see cref="Write(string, byte[])"/> does, a file only the account Jellyfin runs as can read, from the
    /// moment it is made (on Windows, one with its folder's permissions).
    /// </summary>
    public static void WritePrivate(string path, byte[] bytes) => Write(path, bytes, false, UnixFileMode.UserRead | UnixFileMode.UserWrite, null);

    /// <summary>
    /// Writes the settings file as <see cref="Write(string, byte[])"/> does, beside the file a link points to (the link
    /// stays one), with the old file's mode where the drive keeps one. Where the new file is refused beside it (a folder
    /// the server can't write in, or a read-only one, a name too long for a temporary name beside it) or can't be moved
    /// over it (a file mounted on its own into a container: a rename over it fails), in place, as Jellyfin writes it
    /// (Emby.Server.Implementations/Serialization/MyXmlSerializer.cs:72-78), then flushed. Any other failure is thrown,
    /// not tried in place (a full disk, no inodes left, a quota reached, a share's I/O error, a write that fails
    /// part-way): truncating would free the space another process can take, or leave the file empty.
    /// </summary>
    public static void WriteSettings(string path, byte[] bytes) => Write(Target(path), bytes, true, null, null);

    /// <summary>
    /// Writes as <see cref="WriteSettings"/> does, and keeps the old file beside the new one as <paramref name="aside"/>.
    /// Never in place, which would lose the old one. The new one can be read by Jellyfin even where the old one couldn't.
    /// </summary>
    public static void WriteSettingsAside(string path, byte[] bytes, string aside) => Write(Target(path), bytes, true, null, aside);

    /// <summary>The file a link points to in the end, whether it is there or not; of any other path, itself.</summary>
    public static string Target(string path)
    {
        var file = new FileInfo(path);
        return file.LinkTarget is null ? path : file.ResolveLinkTarget(true)!.FullName;
    }

    private static void Write(string path, byte[] bytes, bool orInPlace, UnixFileMode? mode, string? aside)
    {
        var folder = Path.GetDirectoryName(Path.GetFullPath(path))!;
        Directory.CreateDirectory(folder);
        RemoveLeftovers(folder, Path.GetFileName(path));
        var temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        var step = Step.Making;
        try
        {
            var options = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write };
            if (mode is not null && !OperatingSystem.IsWindows())
            {
                options.UnixCreateMode = mode;
            }

            using (var stream = new FileStream(temp, options))
            {
                step = Step.Writing;
                if (orInPlace)
                {
                    KeepMode(stream, path, aside is not null);
                }

                stream.Write(bytes);
                stream.Flush(true);
            }

            if (aside is not null)
            {
                File.Move(path, aside, true);
            }

            step = Step.Moving;
            File.Move(temp, path, true);
        }
        catch (Exception ex) when (orInPlace && aside is null && InPlaceAfter(step, ex))
        {
            Remove(temp);
            using var stream = new FileStream(path, FileMode.Create, FileAccess.Write);
            stream.Write(bytes);
            stream.Flush(true);
        }
        catch
        {
            Remove(temp);
            if (aside is not null && step == Step.Moving)
            {
                File.Move(aside, path, true);
            }

            throw;
        }
    }

    // In place only where the new file is refused beside the settings file (EACCES, a folder the server can't write in:
    // UnauthorizedAccessException; EROFS, a read-only folder; ENAMETOOLONG: PathTooLongException) or can't be moved over
    // it (EBUSY, a file mounted on its own; EXDEV). Not for want of room or a drive's error (ENOSPC, EDQUOT, EIO, ESTALE).
    // On Unix .NET gives the errno as an IOException's HResult.
    private static bool InPlaceAfter(Step step, Exception ex) => step switch
    {
        Step.Making => ex is UnauthorizedAccessException or PathTooLongException or IOException { HResult: ReadOnlyDrive },
        Step.Moving => ex is UnauthorizedAccessException or IOException { HResult: Busy or OtherDrive },
        _ => false
    };

    // The old file's mode, best effort: a drive that keeps no modes or a share that refuses chmod (vfat, exFAT, some SMB
    // and NFS mounts: EPERM) still gets the new file written beside the old one and moved over it.
    private static void KeepMode(FileStream stream, string path, bool readable)
    {
        if (OperatingSystem.IsWindows() || !File.Exists(path))
        {
            return;
        }

        try
        {
            File.SetUnixFileMode(stream.SafeFileHandle, File.GetUnixFileMode(path) | (readable ? UnixFileMode.UserRead | UnixFileMode.UserWrite : 0));
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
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

    /// <summary>
    /// Removes what interrupted writes of a file left in its folder, once old enough. <paramref name="name"/> can hold
    /// wildcards, for files that are each written once.
    /// </summary>
    public static void RemoveLeftovers(string folder, string name)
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

    private const int Busy = 16; // EBUSY

    private const int OtherDrive = 18; // EXDEV

    private const int ReadOnlyDrive = 30; // EROFS

    private enum Step
    {
        Making,
        Writing,
        Moving
    }
}
