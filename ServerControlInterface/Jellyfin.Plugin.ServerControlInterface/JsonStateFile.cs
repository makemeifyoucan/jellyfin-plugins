using System;
using System.IO;
using System.Text.Json;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.ServerControlInterface;

/// <summary>
/// The plugin's own state files in its data folder (<see cref="Plugin.StateFolder"/>): maintenance.json, history.json,
/// stopping.json and failing-tasks.json. JSON in camelCase, written whole through <see cref="AtomicFile"/>.
/// </summary>
public static class JsonStateFile
{
    private static readonly JsonSerializerOptions Json = new() { PropertyNamingPolicy = JsonNamingPolicy.CamelCase };

    /// <summary>
    /// The file's value, or null when it is missing or can't be read: logged as a warning with <paramref name="then"/>,
    /// what the plugin does instead. Never throws: Jellyfin wouldn't start with a service that throws as it is made.
    /// </summary>
    public static T? Read<T>(string path, ILogger logger, string then)
        where T : class
    {
        try
        {
            return File.Exists(path) ? JsonSerializer.Deserialize<T>(File.ReadAllText(path), Json) : null;
        }
        catch (Exception ex)
        {
            logger.LogWarning(ex, "Server Control Interface: couldn't read {Path}; {Then}", path, then);
            return null;
        }
    }

    /// <summary>Saves the value; a failure is logged as an error, not thrown. Whether it was saved.</summary>
    public static bool Write<T>(string path, T value, ILogger logger)
    {
        try
        {
            AtomicFile.Write(path, JsonSerializer.SerializeToUtf8Bytes(value, Json));
            return true;
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Server Control Interface: couldn't save {Path}", path);
            return false;
        }
    }
}
