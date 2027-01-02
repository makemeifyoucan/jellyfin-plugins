using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Text.Json;
using MediaBrowser.Common.Configuration;
using Microsoft.Extensions.Logging;

namespace Jellyfin.Plugin.WebClientFixes;

/// <summary>
/// The plugin's own files next to its settings (applied.json, retirement.json): read as nothing when missing or
/// unreadable, written whole through a temporary file so a crash never leaves half of one.
/// </summary>
internal static class JsonFile
{
    public static string PathFor(IApplicationPaths paths, string name) => Path.Combine(paths.PluginConfigurationsPath, "WebClientFixes", name);

    /// <summary>The file's contents; null when it is missing, unreadable (logged, with what happens then) or null.</summary>
    public static T? Read<T>(string path, JsonSerializerOptions options, ILogger logger, string then)
        where T : class
    {
        try
        {
            if (File.Exists(path))
            {
                return JsonSerializer.Deserialize<T>(File.ReadAllText(path), options);
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException or NotSupportedException)
        {
            logger.LogWarning(ex, "Web Client Fixes: could not read {Path}; {Then}", path, then);
        }

        return null;
    }

    public static void Write<T>(string path, T data, JsonSerializerOptions options, ILogger logger)
    {
        try
        {
            Directory.CreateDirectory(Path.GetDirectoryName(path)!);
            var tmp = path + ".tmp";
            File.WriteAllText(tmp, JsonSerializer.Serialize(data, options));
            File.Move(tmp, path, true);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            logger.LogWarning(ex, "Web Client Fixes: could not save {Path}", path);
        }
    }

    /// <summary>A hand-edited file can hold nulls that deserialize without an error: they read as empty.</summary>
    public static Dictionary<string, T> WithoutNulls<T>(Dictionary<string, T>? map)
        where T : class
        => (map ?? new()).Where(p => p.Value is not null).ToDictionary(p => p.Key, p => p.Value);
}
