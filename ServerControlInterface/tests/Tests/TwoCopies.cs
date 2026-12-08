// ---------------- Two copies of the plugin in one server
// Jellyfin 12.4 loads plugins only as it starts (its Restart starts it again in the same process). After an older version
// is installed over a newer one it loads both at the next start, each in a PluginLoadContext of its own: the newer one is
// marked superseded, its folder kept for that, then marked active again since nothing newer is enabled. Both copies'
// hosted services, middleware and controllers are then in the one server. The copy Jellyfin's plugin manager gives for
// the id (the first loaded, which the settings API uses too) acts; the other stands aside. Here each copy is loaded in a
// context of its own the same way, sharing Jellyfin's and ASP.NET Core's assemblies, with Jellyfin's settings serializer
// as 12.4 has it (which neither copy uses: the plugin keeps its settings file itself). After Web Client Fixes' tests of
// the same name.
using System.Net;
using System.Reflection;
using System.Runtime.Loader;
using Jellyfin.Plugin.ServerControlInterface;
using Jellyfin.Plugin.ServerControlInterface.Configuration;
using Jellyfin.Plugin.ServerControlInterface.Web;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Common.Net;
using MediaBrowser.Common.Plugins;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Configuration;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Net;
using MediaBrowser.Controller.Plugins;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Activity;
using MediaBrowser.Model.Plugins;
using MediaBrowser.Model.Serialization;
using MediaBrowser.Model.System;
using MediaBrowser.Model.Tasks;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Mvc.ApiExplorer;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Logging;

static class TwoCopies
{
    private const string Page = "<!DOCTYPE html><html><head><title>Jellyfin</title></head><body><script src=\"main.js\"></script></body></html>";

    public static async Task Run(Action<string, bool, string?> check)
    {
        var notRunning = Fake<IPlugin>.Of((_, _) => null);
        var anotherRunning = Fake<IPlugin>.Of((_, _) => null);
        var changing = Fake<IPluginManager>.Of((_, _) => throw new InvalidOperationException("Collection was modified"));
        bool? IsCurrentIn(IPluginManager manager, IPlugin self) => Plugin.IsCurrentCopy(Plugin.RunningCopy(manager), self);
        check("copies: the copy Jellyfin runs is the one its plugin manager gives; can't tell with no plugin, no instance yet, or its list changing",
            IsCurrentIn(Manager(() => notRunning), notRunning) == true && IsCurrentIn(Manager(() => anotherRunning), notRunning) == false
            && IsCurrentIn(Fake<IPluginManager>.Of((_, _) => null), notRunning) is null && IsCurrentIn(Manager(() => null), notRunning) is null
            && Plugin.RunningCopy(changing) is null && IsCurrentIn(changing, notRunning) is null, null);
        check("copies: a plugin alone (no instance: these tests) never stands aside", !Plugin.StandsAside, null);

        var copiesDir = Directory.CreateTempSubdirectory().FullName;
        var settingsFile = SettingsIn(copiesDir);
        var settingsSaved = File.ReadAllText(settingsFile);
        var jellyfinSerializer = new JellyfinXmlSerializer(); // one for the server, as Jellyfin has
        var pluginDll = typeof(Plugin).Assembly.Location;
        var copyA = new PluginCopy("SCI A").LoadPlugin(pluginDll);
        var copyB = new PluginCopy("SCI B").LoadPlugin(pluginDll);
        var linesA = new List<string>();
        var linesB = new List<string>();
        IPlugin? running = null;
        var manager = Manager(() => running);
        var pluginA = NewPlugin(copyA, PathsIn(copiesDir), jellyfinSerializer, manager, linesA);
        var pluginB = NewPlugin(copyB, PathsIn(copiesDir), jellyfinSerializer, manager, linesB);
        check("copies: two copies loaded apart, as Jellyfin loads them", pluginA.GetType() != pluginB.GetType() && pluginA.GetType() != typeof(Plugin), null);
        check("copies: before Jellyfin has given either copy its instance, both act (as a plugin alone does) and look again later",
            !StandsAsideIn(copyA) && !StandsAsideIn(copyB) && linesA.Count == 0 && linesB.Count == 0, null);
        running = pluginA;
        var asideOnce = StandsAsideIn(copyB) && StandsAsideIn(copyB) && !StandsAsideIn(copyA);
        check("copies: the copy Jellyfin runs acts, the other stands aside, and says so once, with both versions", asideOnce && linesA.Count == 0 && linesB.Count == 1
            && linesB[0].StartsWith("Warning: Server Control Interface " + pluginB.Version + " stands aside: Jellyfin runs Server Control Interface 0.1.0.0 as well", StringComparison.Ordinal), string.Join(" | ", linesB));
        check("copies: both read the settings file (countdown 9 minutes), neither through Jellyfin's serializer; the file as it was",
            CountdownIn(copyA) == 9 && CountdownIn(copyB) == 9 && jellyfinSerializer.Uses == 0 && File.ReadAllText(settingsFile) == settingsSaved, CountdownIn(copyA) + "/" + CountdownIn(copyB));
        check("copies: only the copy that acts offers its pages (the dashboard lists every copy's)",
            ((IHasWebPages)pluginA).GetPages().Count() == 4 && !((IHasWebPages)pluginB).GetPages().Any(), null);

        using var http = new HttpClient();

        // In one server, as Jellyfin registers them (each copy's PluginServiceRegistrator): B first, so its middleware is
        // outermost and sees every request first. Only the plugins' own controllers.
        var (both, bothBase) = await Host(PathsIn(copiesDir), manager, copyB, copyA);
        var page = await http.GetStringAsync(bothBase + "/web/index.html");
        check("copies: the page has one script tag, with the acting copy's settings", CountOf(page, ScriptInjectionStartupFilter.ScriptPath) == 1, page);
        var line = await http.GetAsync(bothBase + "/ServerControlInterface/Maintenance");
        check("copies: the API answers (both copies' routes, the one standing aside left out: not ambiguous)", line.StatusCode == HttpStatusCode.OK, line.StatusCode.ToString());
        var described = both.Services.GetRequiredService<IApiDescriptionGroupCollectionProvider>().ApiDescriptionGroups.Items
            .SelectMany(g => g.Items).Select(d => d.HttpMethod + " " + d.RelativePath).Where(d => d.Contains("ServerControlInterface/", StringComparison.Ordinal)).ToList();
        check("copies: the API description has each of the plugin's routes once (the copy standing aside left out)",
            described.Count > 0 && described.Count == described.Distinct().Count() && described.Contains("GET ServerControlInterface/Maintenance"), string.Join(" | ", described));
        await Task.Delay(1500); // a tick of the restart service: the acting copy notes this start
        await both.StopAsync();
        await both.DisposeAsync();
        var history = Path.Combine(copiesDir, "plugins", "configurations", "ServerControlInterface");
        check("copies: the acting copy's restart service ran (this start in the history, the stop noted)",
            File.Exists(Path.Combine(history, "history.json")) && File.Exists(Path.Combine(history, "stopping.json")), string.Join(",", Directory.Exists(history) ? Directory.GetFiles(history).Select(Path.GetFileName) : Array.Empty<string?>()));

        // The copy that stands aside alone in a server (its own folders), with maintenance mode on in its file: nothing it
        // does shows, and it writes nothing.
        var asideDir = Directory.CreateTempSubdirectory().FullName;
        var asideState = Path.Combine(asideDir, "plugins", "configurations", "ServerControlInterface", "maintenance.json");
        Directory.CreateDirectory(Path.GetDirectoryName(asideState)!);
        File.WriteAllText(asideState, "{\"on\":true,\"message\":\"Back soon\",\"mode\":\"now\",\"by\":\"admin\"}");
        var before = Files(asideDir);
        var (aside, asideBase) = await Host(PathsIn(asideDir), manager, copyB);
        check("copies: standing aside, the page goes out as Jellyfin's", await http.GetStringAsync(asideBase + "/web/index.html") == Page, null);
        var asideApi = await http.GetAsync(asideBase + "/ServerControlInterface/Maintenance");
        check("copies: standing aside, its controllers are left out", asideApi.StatusCode == HttpStatusCode.NotFound, asideApi.StatusCode.ToString());
        var asideGate = await http.SendAsync(new HttpRequestMessage(HttpMethod.Get, asideBase + "/UserViews") { Headers = { { "X-Emby-Token", "viewer" } } });
        check("copies: standing aside, its maintenance gate lets requests by", asideGate.StatusCode == HttpStatusCode.NotFound && !asideGate.Headers.Contains("X-Sci-Maintenance"), asideGate.StatusCode.ToString());
        await Task.Delay(1500);
        await aside.StopAsync();
        await aside.DisposeAsync();
        check("copies: standing aside, its services write nothing (no history, no stop noted, maintenance as it was)", Files(asideDir) == before, Files(asideDir));

        // Once the acting copy is uninstalled while the server runs, the other answers Jellyfin's settings API: it saves
        // new settings with its own serializer, which the file then has.
        var changed = Activator.CreateInstance(In(copyB, typeof(PluginConfiguration)))!;
        changed.GetType().GetProperty(nameof(PluginConfiguration.CountdownMinutes))!.SetValue(changed, 12);
        ((IHasPluginConfiguration)pluginB).UpdateConfiguration((BasePluginConfiguration)changed);
        check("copies: the copy that stood aside saves new settings the file then has, without Jellyfin's serializer",
            File.ReadAllText(settingsFile).Contains("<CountdownMinutes>12</CountdownMinutes>", StringComparison.Ordinal) && jellyfinSerializer.Uses == 0, File.ReadAllText(settingsFile));

        // A settings file that can't be read: the defaults, logged once, the file left as it is. No file yet: the
        // defaults, nothing written.
        var copyC = new PluginCopy("SCI C").LoadPlugin(pluginDll);
        var linesC = new List<string>();
        var brokenDir = Directory.CreateTempSubdirectory().FullName;
        var brokenFile = SettingsIn(brokenDir);
        File.WriteAllText(brokenFile, "<PluginConfiguration><CountdownMinutes>");
        IPlugin? runningC = null;
        runningC = NewPlugin(copyC, PathsIn(brokenDir), new JellyfinXmlSerializer(), Manager(() => runningC), linesC);
        check("copies: a settings file that can't be read: the defaults, logged once, the file as it was",
            CountdownIn(copyC) == 5 && linesC.Count == 1 && linesC[0].StartsWith("Error: Server Control Interface couldn't read its settings file", StringComparison.Ordinal)
            && File.ReadAllText(brokenFile) == "<PluginConfiguration><CountdownMinutes>", string.Join(" | ", linesC));
        var emptyDir = Directory.CreateTempSubdirectory().FullName;
        linesC.Clear();
        runningC = NewPlugin(copyC, PathsIn(emptyDir), new JellyfinXmlSerializer(), Manager(() => runningC), linesC);
        check("copies: no settings file yet: the defaults, nothing logged or written", CountdownIn(copyC) == 5 && linesC.Count == 0 && Files(emptyDir).Length == 0, Files(emptyDir));
    }

    private static IPluginManager Manager(Func<IPlugin?> running) => Fake<IPluginManager>.Of((m, _) => m.Name switch
    {
        nameof(IPluginManager.GetPlugin) => new LocalPlugin("/plugins/Server Control Interface_0.1.0.0", true,
            new PluginManifest { Id = Plugin.PluginGuid, Name = Plugin.PluginName, Version = "0.1.0.0" }) { Instance = running() },
        "get_Plugins" => Array.Empty<LocalPlugin>(),
        _ => null
    });

    private static IApplicationPaths PathsIn(string root) => Fake<IApplicationPaths>.Of((m, _) => m.Name switch
    {
        "get_PluginsPath" => Path.Combine(root, "plugins"),
        "get_PluginConfigurationsPath" => Path.Combine(root, "plugins", "configurations"),
        "get_LogDirectoryPath" => Path.Combine(root, "log"),
        _ => null
    });

    // The settings file as Jellyfin keeps it, with the countdown at 9 minutes (the default is 5).
    private static string SettingsIn(string root)
    {
        var file = Path.Combine(root, "plugins", "configurations", "Jellyfin.Plugin.ServerControlInterface.xml");
        Directory.CreateDirectory(Path.GetDirectoryName(file)!);
        new JellyfinXmlSerializer().SerializeToFile(new PluginConfiguration { CountdownMinutes = 9 }, file);
        return file;
    }

    private static Type In(Assembly copy, Type type) => copy.GetType(type.FullName!, true)!;

    private static IPlugin NewPlugin(Assembly copy, IApplicationPaths paths, IXmlSerializer serializer, IPluginManager manager, List<string> lines) =>
        (IPlugin)Activator.CreateInstance(In(copy, typeof(Plugin)), paths, serializer, manager, Activator.CreateInstance(typeof(Lines<>).MakeGenericType(In(copy, typeof(Plugin))), lines))!;

    private static bool StandsAsideIn(Assembly copy) => (bool)In(copy, typeof(Plugin)).GetProperty(nameof(Plugin.StandsAside))!.GetValue(null)!;

    private static int CountdownIn(Assembly copy)
    {
        var config = In(copy, typeof(Plugin)).GetProperty(nameof(Plugin.Config))!.GetValue(null)!;
        return (int)config.GetType().GetProperty(nameof(PluginConfiguration.CountdownMinutes))!.GetValue(config)!;
    }

    private static int CountOf(string text, string part) => (text.Length - text.Replace(part, string.Empty, StringComparison.Ordinal).Length) / part.Length;

    private static string Files(string root) => string.Join(",", Directory.GetFiles(root, "*", SearchOption.AllDirectories).Order(StringComparer.Ordinal)
        .Select(f => Path.GetRelativePath(root, f) + ":" + File.ReadAllText(f).GetHashCode()));

    // A server with the given copies registered as Jellyfin registers them, Jellyfin's services faked.
    private static async Task<(WebApplication App, string Url)> Host(IApplicationPaths paths, IPluginManager manager, params Assembly[] copies)
    {
        var web = Directory.CreateTempSubdirectory().FullName;
        File.WriteAllText(Path.Combine(web, "index.html"), Page);
        var server = Fake<IServerApplicationHost>.Of((m, _) => m.Name switch
        {
            "get_ApplicationVersion" => new Version(12, 4, 0),
            "get_CoreStartupHasCompleted" => true,
            _ => null
        });
        var builder = WebApplication.CreateBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        var services = builder.Services;
        services.AddSingleton(paths);
        services.AddSingleton(manager);
        services.AddSingleton(server);
        services.AddSingleton(Fake<ISystemManager>.Of((_, _) => null));
        services.AddSingleton(Fake<ITaskManager>.Of((m, _) => m.Name == "get_ScheduledTasks" ? Array.Empty<IScheduledTaskWorker>() : null));
        services.AddSingleton(Fake<ISessionManager>.Of((m, _) => m.Name == "get_Sessions" ? Array.Empty<SessionInfo>() : null));
        services.AddSingleton(Fake<IUserManager>.Of((_, _) => null));
        services.AddSingleton(Fake<IActivityManager>.Of((_, _) => null));
        // Every token is a viewer's, not an administrator's: the one kind of request maintenance mode refuses.
        services.AddSingleton(Fake<IAuthorizationContext>.Of((_, _) => Task.FromResult(new AuthorizationInfo { IsAuthenticated = true, DeviceId = "viewer-tv" })));
        services.AddSingleton(Fake<IServerConfigurationManager>.Of((m, _) => m.Name == "GetConfiguration" ? new NetworkConfiguration() : null));
        foreach (var copy in copies)
        {
            ((IPluginServiceRegistrator)Activator.CreateInstance(In(copy, typeof(PluginServiceRegistrator)))!).RegisterServices(services, server);
        }

        services.AddControllers().ConfigureApplicationPartManager(parts =>
        {
            parts.ApplicationParts.Clear();
            foreach (var copy in copies)
            {
                parts.ApplicationParts.Add(new Microsoft.AspNetCore.Mvc.ApplicationParts.AssemblyPart(copy));
            }
        });
        services.AddSingleton(typeof(ILogger<>), typeof(Microsoft.Extensions.Logging.Abstractions.NullLogger<>));
        var app = builder.Build();
        app.UseStaticFiles(new StaticFileOptions { FileProvider = new PhysicalFileProvider(web), RequestPath = "/web" });
        app.MapControllers();
        await app.StartAsync();
        return (app, app.Urls.First());
    }
}

// An interface answered by a function (Jellyfin's services, faked); value types get their default when it gives null.
class Fake<T> : DispatchProxy
    where T : class
{
    private Func<MethodInfo, object?[]?, object?> _answer = (_, _) => null;

    public static T Of(Func<MethodInfo, object?[]?, object?> answer)
    {
        var proxy = Create<T, Fake<T>>();
        ((Fake<T>)(object)proxy)._answer = answer;
        return proxy;
    }

    protected override object? Invoke(MethodInfo? targetMethod, object?[]? args)
    {
        var answer = _answer(targetMethod!, args);
        var type = targetMethod!.ReturnType;
        if (answer is null && type.IsValueType && type != typeof(void))
        {
            return type == typeof(Task) ? Task.CompletedTask : Activator.CreateInstance(type);
        }

        return answer ?? (type == typeof(Task) ? Task.CompletedTask : null);
    }
}

// A copy of the plugin loaded in a context of its own, as Jellyfin's PluginLoadContext loads each plugin folder: the
// plugin's assembly its own, Jellyfin's and ASP.NET Core's shared with the server.
sealed class PluginCopy : AssemblyLoadContext
{
    private Assembly? _own;

    public PluginCopy(string name)
        : base(name)
    {
    }

    public Assembly LoadPlugin(string path) => _own = LoadFromAssemblyPath(path);

    protected override Assembly? Load(AssemblyName name) => name.Name == _own?.GetName().Name ? _own : null;
}

// Jellyfin's settings serializer as 12.4 has it (MyXmlSerializer): one for the server, an XmlSerializer per type name,
// made at its first use, so a second copy's type fails. Uses: the files it was asked to read or write.
sealed class JellyfinXmlSerializer : IXmlSerializer
{
    private readonly System.Collections.Concurrent.ConcurrentDictionary<string, System.Xml.Serialization.XmlSerializer> _serializers = new();
    private int _uses;

    public int Uses => _uses;

    public object? DeserializeFromStream(Type type, Stream stream)
    {
        using var reader = System.Xml.XmlReader.Create(stream);
        return For(type).Deserialize(reader);
    }

    public void SerializeToStream(object obj, Stream stream)
    {
        using var writer = new StreamWriter(stream, null, -1, true);
        using var xml = new System.Xml.XmlTextWriter(writer) { Formatting = System.Xml.Formatting.Indented };
        For(obj.GetType()).Serialize(xml, obj);
    }

    public void SerializeToFile(object obj, string file)
    {
        Interlocked.Increment(ref _uses);
        using var stream = new FileStream(file, FileMode.Create, FileAccess.Write);
        SerializeToStream(obj, stream);
    }

    public object? DeserializeFromFile(Type type, string file)
    {
        Interlocked.Increment(ref _uses);
        using var stream = File.OpenRead(file);
        return DeserializeFromStream(type, stream);
    }

    public object? DeserializeFromBytes(Type type, byte[] buffer)
    {
        using var stream = new MemoryStream(buffer, false);
        return DeserializeFromStream(type, stream);
    }

    private System.Xml.Serialization.XmlSerializer For(Type type) => _serializers.GetOrAdd(type.FullName!, _ => new System.Xml.Serialization.XmlSerializer(type));
}

// A logger for any category, another copy's types too: each line as "Level: message", into a list it shares.
sealed class Lines<T> : ILogger<T>
{
    private readonly List<string> _lines;

    public Lines(List<string> lines) => _lines = lines;

    public IDisposable? BeginScope<TState>(TState state)
        where TState : notnull => null;

    public bool IsEnabled(LogLevel logLevel) => true;

    public void Log<TState>(LogLevel logLevel, EventId eventId, TState state, Exception? exception, Func<TState, Exception?, string> formatter)
    {
        lock (_lines)
        {
            _lines.Add(logLevel + ": " + formatter(state, exception));
        }
    }
}
