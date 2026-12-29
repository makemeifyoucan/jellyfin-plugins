// ---------------- empty-images on the server: a resized picture sent before it is whole
// The fix as the plugin registers it, before stand-ins for Jellyfin's image encoder and image processor that do what 12.4's
// do with the file a picture is kept in (SkiaEncoder.EncodeImage; ImageProcessor.ProcessImage, ImageProcessor.cs 195-220).
using Jellyfin.Plugin.WebClientFixes;
using Jellyfin.Plugin.WebClientFixes.Api;
using Jellyfin.Plugin.WebClientFixes.Retirement;
using Jellyfin.Plugin.WebClientFixes.Web;
using MediaBrowser.Controller;
using MediaBrowser.Controller.Drawing;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Model.Drawing;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;
using Microsoft.Extensions.Logging.Abstractions;

static class EmptyImagesTests
{
    private const string Whole = "the whole picture";

    public static async Task Run(Action<string, bool, string?> check, Func<string, FixRetirement> retirement, Func<string, FixRetirement> retiredByJellyfin)
    {
        var retire = retirement(EmptyImages.FixId);
        retire.OnStartup(new Version(12, 4, 0), Plugin.Config);
        Plugin.Config.FixEmptyImages = true;
        foreach (var byFactory in new[] { false, true }) // another copy of the plugin has been there
        {
            using var server = new Server(byFactory);
            var sent = await server.TwoAtOnce("poster");
            check($"empty-images: a picture asked for again while it is made is sent whole to both, and counted ({byFactory})", sent == $"{Whole}, {Whole}" && server.Made == 1 && server.Stepped == 1 && server.Files == "poster.webp", $"{sent} | {server.Stepped} | {server.Files}");
            sent = await server.Ask("poster");
            check($"empty-images: ...and kept: it isn't made again ({byFactory})", sent == Whole && server.Made == 1 && server.Stepped == 1, $"{sent} {server.Made}");
        }

        using (var server = new Server(false))
        {
            var sent = await server.Ask("alone");
            check("empty-images: a picture asked for once is made once, not counted, and leaves no other file", sent == Whole && server.Made == 1 && server.Stepped == 0 && server.Files == "alone.webp", $"{sent} {server.Made} {server.Stepped} {server.Files}");

            // Left empty by a Jellyfin killed as it made it.
            server.Leave("left", string.Empty);
            var both = await Task.WhenAll(server.Ask("left"), server.Ask("left"));
            check("empty-images: a file left empty is made again as it is asked for, by two at once too", both.All(s => s == Whole) && server.Stepped is 1 or 2 && server.Files == "alone.webp,left.webp", $"{string.Join(", ", both)} {server.Stepped} {server.Files}");
            server.Leave("taken", string.Empty);
            server.Found = File.Delete;
            sent = await server.Ask("taken");
            server.Found = null;
            check("empty-images: ...and by the one of two that finds the other has deleted it and is still making it", sent == Whole, sent);
            server.Leave("fine", "another picture");
            var made = server.Made;
            check("empty-images: a file of another format is sent as it is", await server.Ask("fine") == "another picture" && server.Made == made, null);

            foreach (var (name, left) in new[] { ("short", "RIF"u8.ToArray()), ("zeros", new byte[500]) })
            {
                server.Leave(name, left);
                check($"empty-images: ...but not one of a few bytes, or of nothing but zeros (a power cut): {name}", await server.Ask(name) == Whole, null);
            }

            // What the encoder can answer besides a picture made.
            server.Encoder.Original = true;
            sent = await server.Ask("small");
            server.Encoder.Original = false;
            check("empty-images: a picture that needs no resizing is sent as it is", sent == "original" && !server.Files.Contains("small", StringComparison.Ordinal), $"{sent} {server.Files}");
            foreach (var (fails, what) in new[] { (Failure.Throws, "fails halfway"), (Failure.Empty, "writes nothing (a full disk)") })
            {
                server.Encoder.Failure = fails;
                sent = await server.Ask("bad");
                server.Encoder.Failure = Failure.None;
                check($"empty-images: where the encoder {what}, the original is sent, and no file is left", sent == "original" && !server.Files.Contains("bad", StringComparison.Ordinal), $"{sent} {server.Files}");
            }

            // The formats Skia writes, whole and cut off (a disk that fills up as it writes).
            foreach (var (format, whole) in new[]
            {
                ("webp", (byte[])[.. "RIFF"u8, 12, 0, 0, 0, .. "WEBPVP8 abcd"u8]), ("jpeg", [0xFF, 0xD8, .. "a picture"u8, 0xFF, 0xD9]),
                ("png", [0x89, .. "PNGa picture"u8, .. "IEND"u8, 0xAE, 0x42, 0x60, 0x82])
            })
            {
                server.Encoder.Writes = whole[..^1];
                sent = await server.Ask(format);
                var none = !server.Files.Contains(format + ".webp", StringComparison.Ordinal);
                server.Encoder.Writes = whole;
                await server.Ask(format);
                server.Leave(format + "-left", whole[..^1]);
                await server.Ask(format + "-left");
                check($"empty-images: a {format} a full disk or a crash left cut off is made again as it is asked for", server.Size(format + "-left") == whole.Length, server.Files);
                check($"empty-images: a {format} cut off as it is written is dropped, the original sent, and a whole one kept", sent == "original" && none && server.Files.Contains(format + ".webp", StringComparison.Ordinal), $"{sent} {server.Files}");
            }

            server.Encoder.Writes = null;
            server.Encoder.Failure = Failure.ThrowsOnce;
            sent = await server.TwoAtOnce("once");
            check("empty-images: where the first of two fails, it gets the original and the second makes the picture", sent == $"original, {Whole}", sent);
            check("empty-images: ...and the picture is made the next time", await server.Ask("bad") == Whole, null);
            check("empty-images: the encoder's and the processor's other answers are Jellyfin's", server.Services.GetRequiredService<IImageEncoder>().Name == "stand-in" && server.Services.GetRequiredService<IImageProcessor>().SupportsImageCollageCreation, null);
            var original = Path.Combine(server.Root, "empty-original.jpg");
            File.WriteAllText(original, string.Empty);
            server.Encoder.Original = true;
            await server.Ask("any", original);
            server.Encoder.Original = false;
            check("empty-images: an empty file that isn't one of Jellyfin's resized pictures is never deleted", File.Exists(original), null);
        }

        // The bug itself: switched off, and retired.
        Plugin.Config.FixEmptyImages = false;
        await Bug("switched off");
        Plugin.Config.FixEmptyImages = true;
        retiredByJellyfin(EmptyImages.FixId);
        await Bug("retired");

        async Task Bug(string when)
        {
            using var server = new Server(false);
            var sent = await server.TwoAtOnce("poster");
            server.Leave("left", string.Empty);
            var left = await server.Ask("left");
            check($"empty-images: {when}, the bug: the second gets an empty picture, one left empty stays so, and nothing is counted", sent == $"{Whole}, " && left.Length == 0 && server.Stepped == 0, $"{sent} | {left} | {server.Stepped}");
        }
    }

    private enum Failure
    {
        None,
        Throws,
        ThrowsOnce,
        Empty
    }

    private sealed class Server : IDisposable
    {
        private readonly FixLog _log = new(new ListLogger());

        public Server(bool byFactory)
        {
            Root = Directory.CreateTempSubdirectory().FullName;
            var paths = Fake<IServerApplicationPaths>.Of((m, _) => m.Name == "get_ImageCachePath" ? Path.Combine(Root, "images") : null);
            var services = new ServiceCollection();
            services.AddSingleton(paths).AddSingleton(_log).AddSingleton(typeof(ILogger<>), typeof(NullLogger<>));
            services.AddSingleton(Encoder);
            if (byFactory)
            {
                services.AddSingleton<IImageEncoder>(sp => new StandInEncoder(sp.GetRequiredService<Encoding>()));
            }
            else
            {
                services.AddSingleton(typeof(IImageEncoder), typeof(StandInEncoder));
            }

            services.AddSingleton<IImageProcessor>(sp => Processor(sp.GetRequiredService<IImageEncoder>()));
            EmptyImages.Register(services);
            Services = services.BuildServiceProvider();
        }

        public string Root { get; }

        public ServiceProvider Services { get; }

        public Encoding Encoder { get; } = new();

        // Called with a file Jellyfin finds there, before it answers with it.
        public Action<string>? Found { get; set; }

        public int Made => Encoder.Made;

        public int Stepped => _log.Status().Single(x => x.Id == EmptyImages.FixId).Count;

        public string Files => string.Join(",", Directory.GetFiles(Resized).Select(Path.GetFileName).Order(StringComparer.Ordinal));

        private string Resized => Directory.CreateDirectory(Path.Combine(Root, "images", "resized-images")).FullName;

        public void Leave(string name, string text) => File.WriteAllText(Path.Combine(Resized, name + ".webp"), text);

        public void Leave(string name, byte[] picture) => File.WriteAllBytes(Path.Combine(Resized, name + ".webp"), picture);

        public long Size(string name) => new FileInfo(Path.Combine(Resized, name + ".webp")).Length;

        // What a device is sent, read as soon as the processor answers.
        public async Task<string> Ask(string name, string? original = null)
        {
            if (original is null)
            {
                original = Path.Combine(Root, "original.jpg");
                File.WriteAllText(original, "original");
            }

            var options = new ImageProcessingOptions { Item = null!, Image = new ItemImageInfo { Path = original }, BackgroundColor = name };
            var (path, _, _) = await Services.GetRequiredService<IImageProcessor>().ProcessImage(options);
            if (!File.Exists(path))
            {
                return "no file";
            }

            using var reader = new StreamReader(new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete));
            return await reader.ReadToEndAsync();
        }

        // A second request comes when the first has its file open and nothing written yet; the first goes on once the
        // second has been answered, or has found no file and asks the encoder for it too.
        public async Task<string> TwoAtOnce(string name)
        {
            Encoder.Hold();
            var first = Task.Run(() => Ask(name));
            await Encoder.Opened.Task.WaitAsync(TimeSpan.FromSeconds(10));
            var second = Task.Run(() => Ask(name));
            await Task.WhenAny(second, Encoder.AskedTwice.Task).WaitAsync(TimeSpan.FromSeconds(10));
            Encoder.Gate!.SetResult();
            Encoder.Gate = null;
            return $"{await first}, {await second}";
        }

        public void Dispose()
        {
            Services.Dispose();
            Directory.Delete(Root, true);
        }

        private IImageProcessor Processor(IImageEncoder encoder) => Fake<IImageProcessor>.Of((m, args) => m.Name switch
        {
            "get_SupportsImageCollageCreation" => true,
            nameof(IImageProcessor.ProcessImage) => Task.Run(() => Process(encoder, (ImageProcessingOptions)args![0]!)),
            _ => null
        });

        private (string Path, string? MimeType, DateTime DateModified) Process(IImageEncoder encoder, ImageProcessingOptions options)
        {
            var (original, file) = (options.Image.Path, Path.Combine(Resized, options.BackgroundColor + ".webp"));
            try
            {
                if (File.Exists(file))
                {
                    Found?.Invoke(file);
                }
                else if (Encoder.Ask() && encoder.EncodeImage(original, default, file, false, null, 90, options, ImageFormat.Webp) == original)
                {
                    return (original, "image/jpeg", default);
                }

                return (file, "image/webp", File.GetLastWriteTimeUtc(file));
            }
            catch (Exception)
            {
                return (original, "image/jpeg", default);
            }
        }
    }

    // What the stand-in encoder is to do, and what it did.
    private sealed class Encoding
    {
        private int _made;
        private int _asked;

        public bool Original { get; set; }

        // What it writes, instead of Whole.
        public byte[]? Writes { get; set; }

        public Failure Failure { get; set; }

        // Held, the encoder stops with its file open until the gate opens.
        public TaskCompletionSource? Gate { get; set; }

        public TaskCompletionSource Opened { get; private set; } = new();

        public TaskCompletionSource AskedTwice { get; private set; } = new();

        public int Made => _made;

        public void Hold()
        {
            _asked = 0;
            (Gate, Opened, AskedTwice) = (new(), new(TaskCreationOptions.RunContinuationsAsynchronously), new(TaskCreationOptions.RunContinuationsAsynchronously));
        }

        // Jellyfin is about to ask for a picture.
        public bool Ask()
        {
            if (Interlocked.Increment(ref _asked) == 2)
            {
                AskedTwice.TrySetResult();
            }

            return true;
        }

        public string Encode(string input, string output)
        {
            if (Original)
            {
                return input;
            }

            Interlocked.Increment(ref _made);
            using var file = new FileStream(output, FileMode.Create, FileAccess.Write, FileShare.ReadWrite | FileShare.Delete); // as SKFileWStream: emptied as it opens
            var gate = Gate;
            Opened.TrySetResult();
            gate?.Task.Wait(TimeSpan.FromSeconds(10));
            var failure = Failure;
            if (failure is Failure.Throws or Failure.ThrowsOnce)
            {
                Failure = failure == Failure.ThrowsOnce ? Failure.None : failure;
                throw new InvalidDataException("broken");
            }

            if (failure != Failure.Empty)
            {
                file.Write(Writes ?? System.Text.Encoding.UTF8.GetBytes(Whole));
            }

            return output;
        }
    }

    private sealed class StandInEncoder(Encoding encoding) : IImageEncoder
    {
        public IReadOnlyCollection<string> SupportedInputFormats => ["jpg"];

        public IReadOnlyCollection<ImageFormat> SupportedOutputFormats => [ImageFormat.Webp];

        public string Name => "stand-in";

        public bool SupportsImageCollageCreation => true;

        public bool SupportsImageEncoding => true;

        public ImageDimensions GetImageSize(string path) => default;

        public string GetImageBlurHash(int xComp, int yComp, string path) => string.Empty;

        public string EncodeImage(string inputPath, DateTime dateModified, string outputPath, bool autoOrient, ImageOrientation? orientation, int quality, ImageProcessingOptions options, ImageFormat outputFormat) => encoding.Encode(inputPath, outputPath);

        public void CreateImageCollage(ImageCollageOptions options, string? libraryName)
        {
        }

        public void CreateSplashscreen(IReadOnlyList<string> posters, IReadOnlyList<string> backdrops)
        {
        }

        public int CreateTrickplayTile(ImageCollageOptions options, int quality, int imgWidth, int? imgHeight) => 0;
    }
}
