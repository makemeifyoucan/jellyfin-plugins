using System;
using System.IO;

namespace Jellyfin.Plugin.WebClientFixes;

/// <summary>How the settings file is written (as Server Control Interface's AtomicFile.WriteSettings does).</summary>
public static class SettingsFile
{
    private const int Busy = 16; // EBUSY

    private const int OtherDrive = 18; // EXDEV

    private const int ReadOnlyDrive = 30; // EROFS

    private enum Step
    {
        Making,
        Writing,
        Moving
    }

    /// <summary>
    /// Writes a new file beside the old one (beside the file a link points to: the link stays one), with its mode where the
    /// drive keeps one, then moves it over: a write cut off or refused (a full disk) leaves the old file whole, and is
    /// thrown. In place only where the new file is refused beside it (a folder the server can't write in, or a read-only
    /// one, a name too long) or can't be moved over it (a file mounted on its own into a container).
    /// </summary>
    public static void Write(string path, byte[] bytes)
    {
        var file = new FileInfo(path);
        path = file.ResolveLinkTarget(true)?.FullName ?? file.FullName;
        Directory.CreateDirectory(Path.GetDirectoryName(path)!); // the folder of a file, never a root
        var temp = path + ".tmp";
        var step = Step.Making;
        try
        {
            using (var stream = new FileStream(temp, FileMode.Create, FileAccess.Write))
            {
                step = Step.Writing;
                KeepMode(stream, path);
                stream.Write(bytes);
                stream.Flush(true);
            }

            step = Step.Moving;
            File.Move(temp, path, true);
        }
        catch (Exception ex) when (InPlaceAfter(step, ex))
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

    // Not for want of room or a drive's error (ENOSPC, EDQUOT, EIO): writing in place would empty the file first. On Unix
    // .NET gives the errno as an IOException's HResult.
    private static bool InPlaceAfter(Step step, Exception ex) => step switch
    {
        Step.Making => ex is UnauthorizedAccessException or PathTooLongException or IOException { HResult: ReadOnlyDrive },
        Step.Moving => ex is UnauthorizedAccessException or IOException { HResult: Busy or OtherDrive },
        _ => false
    };

    // Best effort: some drives keep no modes, and some shares refuse to change one.
    private static void KeepMode(FileStream stream, string path)
    {
        if (OperatingSystem.IsWindows() || !File.Exists(path))
        {
            return;
        }

        try
        {
            File.SetUnixFileMode(stream.SafeFileHandle, File.GetUnixFileMode(path));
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
}
