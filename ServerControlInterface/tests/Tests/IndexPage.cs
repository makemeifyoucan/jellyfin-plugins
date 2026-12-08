// ---------------- The edited index.html, as devices get it
// The page goes out as Jellyfin's own would: compressed by Jellyfin's response compression as the device asks (Brotli,
// gzip or plain), with a weak ETag from the edited page's bytes, and as a 304 to a device that has it already. A request
// marked X-Outer goes through StripsLikeAnOuterPlugin first, standing for a plugin wrapping index.html the same way
// outside this one (DogEar, Home Load Probe): it takes off Accept-Encoding and If-None-Match before this one sees them.
// After Web Client Fixes' tests of its own page edit.
using System.IO.Compression;
using System.Net;
using System.Text;
using Jellyfin.Plugin.ServerControlInterface;
using Jellyfin.Plugin.ServerControlInterface.Maintenance;
using Jellyfin.Plugin.ServerControlInterface.Web;
using MediaBrowser.Common.Configuration;
using MediaBrowser.Controller.Library;
using MediaBrowser.Controller.Session;
using MediaBrowser.Model.Activity;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.FileProviders;
using Microsoft.Extensions.Logging;

static class IndexPage
{
    // jellyfin-web's page is about 6 KB: preload links make this one big enough for compression to show.
    private static readonly string Page = "<!DOCTYPE html><html><head><meta charset=\"utf-8\">"
        + string.Concat(Enumerable.Repeat("<link rel=\"preload\" href=\"chunk.js\" as=\"script\">", 60))
        + "<script defer src=\"main.jellyfin.bundle.js\"></script></head><body><div id=\"reactRoot\"></div></body></html>";

    public static async Task Run(Action<string, bool, string?> check)
    {
        var root = Directory.CreateTempSubdirectory("sci-index-").FullName;
        try
        {
            await Checks(check, root);
        }
        finally
        {
            Directory.Delete(root, true);
        }
    }

    private static async Task Checks(Action<string, bool, string?> check, string root)
    {
        var someTag = ScriptInjectionStartupFilter.EntityTag(Encoding.UTF8.GetBytes(Page));
        var someStrong = someTag.Substring(2); // the same tag without W/, as a device or proxy may send it back
        check("page: the ETag is weak (Brotli, gzip and plain share it), \"sci-\" and 16 hex digits of the page's SHA-256, and another page has another",
            System.Text.RegularExpressions.Regex.IsMatch(someTag, "^W/\"sci-[0-9a-f]{16}\"$") && someTag != ScriptInjectionStartupFilter.EntityTag(Encoding.UTF8.GetBytes(Page + " ")), someTag);
        check("page: If-None-Match parsed with care: tabs and a comma inside a tag are read right; junk, an unclosed quote or a bare tag match nothing",
            ScriptInjectionStartupFilter.NoneMatchHas("\t\"a,b\" ,\t" + someTag, someTag) && !ScriptInjectionStartupFilter.NoneMatchHas("junk, " + someTag, someTag)
            && !ScriptInjectionStartupFilter.NoneMatchHas("\"open", someTag) && !ScriptInjectionStartupFilter.NoneMatchHas(someStrong.Trim('"'), someTag)
            && !ScriptInjectionStartupFilter.NoneMatchHas(string.Empty, someTag) && ScriptInjectionStartupFilter.NoneMatchHas(someStrong, someTag), null);

        var web = Path.Combine(root, "web");
        Directory.CreateDirectory(web);
        File.WriteAllText(Path.Combine(web, "index.html"), Page);
        var paths = Fake<IApplicationPaths>.Of((m, _) => m.Name == "get_PluginConfigurationsPath" ? Path.Combine(root, "configurations") : null);

        var builder = WebApplication.CreateBuilder();
        builder.Logging.ClearProviders();
        builder.WebHost.UseUrls("http://127.0.0.1:0");
        builder.Services.AddResponseCompression(); // as Jellyfin registers it: its defaults, so nothing over HTTPS
        builder.Services.AddSingleton(paths);
        builder.Services.AddSingleton(Fake<ISessionManager>.Of((m, _) => m.Name == "get_Sessions" ? Array.Empty<SessionInfo>() : null));
        builder.Services.AddSingleton(Fake<IUserManager>.Of((_, _) => null));
        builder.Services.AddSingleton(Fake<IActivityManager>.Of((_, _) => null));
        builder.Services.AddSingleton<MaintenanceService>();
        builder.Services.AddTransient<IStartupFilter, StripsLikeAnOuterPlugin>();
        builder.Services.AddTransient<IStartupFilter, ScriptInjectionStartupFilter>();
        var app = builder.Build();
        app.UseResponseCompression(); // Jellyfin's own, inside the plugins' startup filters
        app.UseDefaultFiles(new DefaultFilesOptions { FileProvider = new PhysicalFileProvider(web), RequestPath = "/web" });
        app.UseStaticFiles(new StaticFileOptions { FileProvider = new PhysicalFileProvider(web), RequestPath = "/web", OnPrepareResponse = c => c.Context.Response.Headers.CacheControl = "no-cache" });
        await app.StartAsync();
        var maintenance = app.Services.GetRequiredService<MaintenanceService>();
        var url = app.Urls.First() + "/web/";

        using var http = new HttpClient(new HttpClientHandler { AutomaticDecompression = DecompressionMethods.None });
        async Task<(HttpResponseMessage Resp, byte[] Raw)> Load(string acceptEncoding, string? ifNoneMatch = null, bool outer = false)
        {
            var req = new HttpRequestMessage(HttpMethod.Get, url);
            if (acceptEncoding.Length > 0)
            {
                req.Headers.TryAddWithoutValidation("Accept-Encoding", acceptEncoding);
            }

            if (ifNoneMatch is not null)
            {
                req.Headers.TryAddWithoutValidation("If-None-Match", ifNoneMatch);
            }

            if (outer)
            {
                req.Headers.Add("X-Outer", "1");
            }

            var resp = await http.SendAsync(req);
            return (resp, await resp.Content.ReadAsByteArrayAsync());
        }

        string Coding(HttpResponseMessage r) => string.Join(",", r.Content.Headers.ContentEncoding);
        string Tag(HttpResponseMessage r) => r.Headers.ETag?.ToString() ?? string.Empty;
        bool Varies(HttpResponseMessage r) => r.Headers.Vary.Contains("Accept-Encoding", StringComparer.OrdinalIgnoreCase);
        var version = typeof(Plugin).Assembly.GetName().Version!.ToString();
        string Edited() => ScriptInjectionStartupFilter.Inject(Page, version, Plugin.Config, maintenance.IsOn);
        var edited = Edited();

        var br = await Load("gzip, deflate, br, zstd");
        var etag = Tag(br.Resp);
        var tagged = br.Resp.Headers.ETag is { IsWeak: true } && etag.StartsWith("W/\"sci-", StringComparison.Ordinal);
        check("page: Brotli where the device takes br, the edited page inside, a weak sci- ETag, Vary",
            br.Resp.StatusCode == HttpStatusCode.OK && Coding(br.Resp) == "br" && Unbrotli(br.Raw) == edited && edited.Contains(ScriptInjectionStartupFilter.ScriptPath, StringComparison.Ordinal)
            && tagged && Varies(br.Resp) && br.Raw.Length * 3 < Encoding.UTF8.GetByteCount(edited), $"{Coding(br.Resp)} {etag} {br.Raw.Length} of {Encoding.UTF8.GetByteCount(edited)} B");
        var gz = await Load("gzip, deflate");
        check("page: gzipped where the device takes gzip and not br, the same page and ETag",
            gz.Resp.StatusCode == HttpStatusCode.OK && Coding(gz.Resp) == "gzip" && Gunzip(gz.Raw) == edited && tagged && Tag(gz.Resp) == etag && Varies(gz.Resp), $"{Coding(gz.Resp)} {Tag(gz.Resp)}");
        var plain = await Load(string.Empty);
        check("page: plain where the device says nothing, the same page and ETag, its length",
            plain.Resp.StatusCode == HttpStatusCode.OK && Coding(plain.Resp) == string.Empty && Encoding.UTF8.GetString(plain.Raw) == edited
            && plain.Resp.Content.Headers.ContentLength == plain.Raw.Length && tagged && Tag(plain.Resp) == etag && Varies(plain.Resp), $"{Coding(plain.Resp)} {Tag(plain.Resp)}");
        var reload = await Load("gzip, deflate, br, zstd", etag);
        check("page: a reload with the page's ETag gets a 304: no body, the ETag, Vary, Jellyfin's Cache-Control",
            reload.Resp.StatusCode == HttpStatusCode.NotModified && reload.Raw.Length == 0 && Tag(reload.Resp) == etag && Varies(reload.Resp)
            && reload.Resp.Headers.CacheControl?.NoCache == true && tagged, $"{reload.Resp.StatusCode} {reload.Raw.Length} B {reload.Resp.Headers.CacheControl}");
        var listed = await Load("br", "\"older\", " + etag);
        var strong = await Load("br", etag.Substring(2));
        var any = await Load(string.Empty, "*");
        check("page: If-None-Match read as a list, weakly (the tag without W/ matches too), and \"*\"",
            new[] { listed, strong, any }.All(p => p.Resp.StatusCode == HttpStatusCode.NotModified && p.Raw.Length == 0) && tagged, $"{listed.Resp.StatusCode} {strong.Resp.StatusCode} {any.Resp.StatusCode}");
        var other = await Load("br", "\"sci-0000000000000000\", W/\"x\"");
        check("page: another ETag: the page in full", other.Resp.StatusCode == HttpStatusCode.OK && Unbrotli(other.Raw) == edited && Tag(other.Resp) == etag && tagged, other.Resp.StatusCode.ToString());

        // Maintenance mode changes the page (the script's address says so): its ETag changes, and back.
        await maintenance.TurnOnAsync("admin", Guid.Empty, "Back soon", "now", null, CancellationToken.None);
        var during = await Load("br", etag);
        check("page: maintenance mode on changes the page and its ETag; the old ETag gets the page in full",
            during.Resp.StatusCode == HttpStatusCode.OK && Unbrotli(during.Raw) == Edited() && Edited().Contains("&m=1", StringComparison.Ordinal) && Tag(during.Resp) != etag && tagged, $"{during.Resp.StatusCode} {Tag(during.Resp)}");
        await maintenance.TurnOffAsync("admin", Guid.Empty);
        var after = await Load("br", etag);
        check("page: ...and off: the first ETag answers 304 again", after.Resp.StatusCode == HttpStatusCode.NotModified && tagged, after.Resp.StatusCode.ToString());

        var wrapped = await Load("gzip, deflate, br", etag, outer: true);
        check("page: inside a plugin that took Accept-Encoding and If-None-Match off: plain, in full, with the ETag (the outermost one decides what the device gets)",
            wrapped.Resp.StatusCode == HttpStatusCode.OK && Coding(wrapped.Resp) == string.Empty && Encoding.UTF8.GetString(wrapped.Raw) == edited && Tag(wrapped.Resp) == etag && tagged,
            $"{wrapped.Resp.StatusCode} {Coding(wrapped.Resp)} {Tag(wrapped.Resp)}");

        var asset = await http.GetAsync(app.Urls.First() + "/web/index.html?x");
        check("page: index.html by name is the same page", Encoding.UTF8.GetString(await asset.Content.ReadAsByteArrayAsync()) == edited, null);
        await app.StopAsync();
        await app.DisposeAsync();
    }

    private static string Unbrotli(byte[] b) => new StreamReader(new BrotliStream(new MemoryStream(b), CompressionMode.Decompress)).ReadToEnd();

    private static string Gunzip(byte[] b) => new StreamReader(new GZipStream(new MemoryStream(b), CompressionMode.Decompress)).ReadToEnd();
}

// Stands for a plugin wrapping index.html the same way outside this one (DogEar, Home Load Probe): on a request marked
// X-Outer it takes off what the device asked for, so this plugin sees none of it.
sealed class StripsLikeAnOuterPlugin : IStartupFilter
{
    public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
    {
        app.Use(async (context, inner) =>
        {
            if (context.Request.Headers.ContainsKey("X-Outer"))
            {
                context.Request.Headers.Remove("Accept-Encoding");
                context.Request.Headers.Remove("If-None-Match");
                context.Request.Headers.Remove("If-Modified-Since");
            }

            await inner();
        });
        next(app);
    };
}
