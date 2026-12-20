using System;
using System.IO;

namespace Jellyfin.Plugin.DogEar.Storage;

/// <summary>What reading a stored file found: the four answers every read of DogEar's own files gives.</summary>
public enum StoredAnswer
{
    /// <summary>No file: opening it threw FileNotFoundException.</summary>
    Missing,

    /// <summary>The file opened and parsed.</summary>
    Read,

    /// <summary>The file opened but doesn't parse: it is there, and broken.</summary>
    Corrupt,

    /// <summary>The file is there but can't be read for now (any other error): never taken as missing or broken.</summary>
    Unavailable,
}

/// <summary>
/// The read rule for DogEar's stored files (its JSON data files and its settings): opens a file and says which of the
/// four <see cref="StoredAnswer"/>s it gives. It never asks File.Exists first, which answers false on any error (a
/// folder that can't be listed, a stalled mount), so a file that is there but out of reach was taken as no file, and
/// the next save replaced it. Only FileNotFoundException is Missing: a DirectoryNotFoundException means a file or a
/// dangling link stands where the file's folder should be (every read makes the folder first), which mustn't be taken
/// as missing either.
/// </summary>
public static class StoredRead
{
    /// <summary>
    /// Gets or sets how a file is opened for reading (a test sets its own, to fail a read on demand). Reads share the file
    /// with other readers, as File.ReadAllText does.
    /// </summary>
    internal static Func<string, Stream> Opener { get; set; } = path => new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.Read);

    /// <summary>
    /// Opens <paramref name="path"/> and parses it with <paramref name="parse"/>. <paramref name="isCorrupt"/> says which of
    /// the parser's exceptions mean a broken file; any other exception is <see cref="StoredAnswer.Unavailable"/>.
    /// </summary>
    /// <typeparam name="T">What the file holds.</typeparam>
    /// <param name="path">The file.</param>
    /// <param name="parse">Reads the file's contents.</param>
    /// <param name="isCorrupt">Whether an exception from reading or parsing means the file is broken.</param>
    /// <param name="value">What the file holds, when it was read.</param>
    /// <param name="error">Why it wasn't, otherwise (null for Missing).</param>
    /// <returns>The answer.</returns>
    public static StoredAnswer Read<T>(string path, Func<Stream, T> parse, Func<Exception, bool> isCorrupt, out T? value, out Exception? error)
    {
        value = default;
        error = null;
        Stream stream;
        try
        {
            stream = Opener(path);
        }
        catch (FileNotFoundException)
        {
            return StoredAnswer.Missing;
        }
        catch (Exception ex)
        {
            error = ex;
            return StoredAnswer.Unavailable;
        }

        try
        {
            using (stream)
            {
                value = parse(stream);
            }

            return StoredAnswer.Read;
        }
        catch (Exception ex)
        {
            error = ex;
            return isCorrupt(ex) ? StoredAnswer.Corrupt : StoredAnswer.Unavailable;
        }
    }
}
