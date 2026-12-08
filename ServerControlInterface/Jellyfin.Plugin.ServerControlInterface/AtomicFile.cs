using System;
using System.IO;

namespace Jellyfin.Plugin.ServerControlInterface;

/// <summary>How the plugin writes each of its files: aside, then moved over, so a cut-off write leaves the old file whole.</summary>
public static class AtomicFile
{
    /// <summary>
    /// Writes <paramref name="bytes"/> to <paramref name="path"/>, creating its folder. The temporary file has a name of its
    /// own (two copies of the plugin can write at once, see the remarks on <see cref="Plugin"/>) and is removed if the write
    /// or the move fails, which is then thrown.
    /// </summary>
    public static void Write(string path, byte[] bytes)
    {
        var temp = path + "." + Guid.NewGuid().ToString("N") + ".tmp";
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        try
        {
            File.WriteAllBytes(temp, bytes);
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
}
