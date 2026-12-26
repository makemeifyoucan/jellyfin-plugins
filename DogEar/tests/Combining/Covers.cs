// The book's cover in the new file, whatever kind of image it is, and the folder a change works in.
using Jellyfin.Plugin.DogEar.Combine;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Model.Entities;
using static Sound;
using Book = Jellyfin.Plugin.DogEar.Library.Book;

sealed class Covers : Shop
{
    public static IEnumerable<Func<Covers, Task>> Tests()
    {
        foreach (var (kind, name, encode, codec) in new (string, string, string[], string)[]
        {
            ("a JPEG", "folder.jpg", new[] { "-c:v", "mjpeg", "-f", "image2" }, "mjpeg"),
            ("a PNG named .jpg", "folder.jpg", new[] { "-c:v", "png", "-f", "image2" }, "png"),
            ("a WebP named .jpg", "folder.jpg", new[] { "-c:v", "libwebp", "-f", "webp" }, "mjpeg"),
            ("a WebP", "folder.webp", new[] { "-c:v", "libwebp", "-f", "webp" }, "mjpeg"),
            ("a GIF named .jpg", "folder.jpg", new[] { "-f", "gif" }, "mjpeg"),
            ("a BMP named .jpg", "folder.jpg", new[] { "-c:v", "bmp", "-f", "image2" }, "mjpeg"),
            // ffmpeg goes by the name of a file whose path has a "?" in it, without a look at its bytes.
            ("a WebP named .jpg in a folder with a ?", "Who?/folder.jpg", new[] { "-c:v", "libwebp", "-f", "webp" }, "mjpeg"),
            ("a PNG named .jpg in a folder with a ?", "Who?/folder.jpg", new[] { "-c:v", "png", "-f", "image2pipe" }, "png"),
        })
        {
            yield return t => t.InTheNewFile(kind, name, encode, codec);
        }

        yield return t => t.BytesAfterItsEnd();
        yield return t => t.GoneMeanwhile();
        yield return t => t.NoImage();
        foreach (var (kind, start, locked) in new (string, byte[], bool)[]
        {
            ("a damaged JPEG", [0xFF, 0xD8, 0xFF, 0xE0, 0, 16, .. "JFIF"u8], false),
            ("a damaged PNG", [0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, .. "nothing"u8], false),
            ("a damaged WebP", [.. "RIFF    WEBPnothing"u8], false),
            ("a GIF with no picture", [.. "GIF89a"u8, 1, 0, 1, 0, 0, 0, 0], false),
            ("one that can't be opened", [.. "RIFF    WEBPnothing"u8], true),
        })
        {
            yield return t => t.GivesWay(kind, start, locked);
        }

        yield return t => t.FullDisk();
        yield return t => t.WorkFolder();
    }

    private async Task InTheNewFile(string kind, string name, string[] encode, string codec)
    {
        var book = await TwoFiles("Covered");
        var path = Path.Combine(work, name);
        Directory.CreateDirectory(Path.GetDirectoryName(path)!);
        await Make(path, "color=c=red:s=64x64", new[] { "-frames:v", "1" }.Concat(encode).ToArray());
        book.Representative.ImageInfos = Image(path);
        var (ok, said, cover) = await Combined(book);
        Check($"cover: {kind} is in the combined file", ok && cover == codec, $"{said} {cover}");
    }

    // ffmpeg, left to tell the kind by the bytes, takes a JPEG with no JFIF header and a second end marker for no image.
    private async Task BytesAfterItsEnd()
    {
        var book = await TwoFiles("Covered");
        var path = Path.Combine(work, "folder.jpg");
        await Make(path, "color=c=red:s=64x64", "-frames:v", "1");
        var jpeg = await File.ReadAllBytesAsync(path);
        var header = 4 + ((jpeg[4] << 8) | jpeg[5]); // FF D8, FF E0, and the length of what follows, itself included
        await File.WriteAllBytesAsync(path, [0xFF, 0xD8, .. jpeg[header..], 0xFF, 0xD9]);
        book.Representative.ImageInfos = Image(path);
        var (ok, said, cover) = await Combined(book);
        Check("cover: a JPEG with bytes after its end is in the combined file", ok && cover == "mjpeg", $"{said} {cover}");
    }

    // A new cover of another kind takes the old one's place while the first of two files is made: Jellyfin deletes the old one.
    private async Task GoneMeanwhile()
    {
        if (OperatingSystem.IsWindows()) { return; }

        var book = await TwoFiles("Covered");
        var path = Path.Combine(work, "folder.jpg");
        await Make(path, "color=c=red:s=64x64", "-frames:v", "1");
        book.Representative.ImageInfos = Image(path);
        var deletes = Path.Combine(work, "deletes");
        await WriteProgram(deletes, $"#!/bin/sh\nffmpeg \"$@\" || exit\ncase \"$*\" in *-progress*) rm -f '{path}' ;; esac\n");
        var deleting = NewCombiner(EncoderAt(deletes));
        await deleting.StartAsync(book, false, AudioFormat.Aac, default);
        var status = await Done(book, deleting);
        var covers = new List<string>();
        foreach (var made in Directory.GetFiles(book.FolderPath!, "*.m4b")) { covers.Add(CoverCodec(await ProbeAll(made))); }
        Check("cover: one replaced during the change is in every new file", status.State == "done" && covers.SequenceEqual(["mjpeg", "mjpeg"]) && !File.Exists(path), $"{status.State} {status.Message} {string.Join(",", covers)}");
    }

    private async Task NoImage()
    {
        var book = await TwoFiles("Not covered");
        var path = Path.Combine(work, "folder.jpg");
        await File.WriteAllTextAsync(path, "<html>Not found</html>");
        book.Representative.ImageInfos = Image(path);
        var (ok, said, cover) = await Combined(book);
        Check("cover: one that is no image is left out, and the book combined", ok && cover == "", $"{said} {cover}");
    }

    // The book's own cover, an image by its first bytes alone, can't be used: the second file's is.
    private async Task GivesWay(string kind, byte[] start, bool locked)
    {
        var book = await TwoFiles("Covered by a file");
        var broken = Path.Combine(work, "broken.webp");
        await File.WriteAllBytesAsync(broken, start);
        var good = Path.Combine(work, "good.png");
        await Make(good, "color=c=red:s=64x64", "-frames:v", "1");
        book.Representative.ImageInfos = Image(broken);
        book.Files[1].ImageInfos = Image(good);
        using var held = locked ? new FileStream(broken, FileMode.Open, FileAccess.ReadWrite, FileShare.None) : null;
        var (ok, said, cover) = await Combined(book);
        Check($"cover: {kind} gives way to a file's own", ok && cover == "png", $"{said} {cover}");
    }

    // An ffmpeg that can't write the JPEG it makes of the book's WebP, as on a full disk: that says nothing against the cover.
    private async Task FullDisk()
    {
        if (OperatingSystem.IsWindows()) { return; }

        var book = await TwoFiles("Covered");
        var (own, other) = (Path.Combine(work, "folder.webp"), Path.Combine(work, "other.png"));
        await Make(own, "color=c=red:s=64x64", "-frames:v", "1", "-c:v", "libwebp", "-f", "webp");
        await Make(other, "color=c=red:s=64x64", "-frames:v", "1");
        book.Representative.ImageInfos = Image(own);
        book.Files[1].ImageInfos = Image(other);
        var full = Path.Combine(work, "full");
        await WriteProgram(full, "#!/bin/sh\nfor out; do :; done\ncase \"$out\" in *.jpg) echo 'No space left on device' >&2; exit 1 ;; esac\nexec ffmpeg \"$@\"\n");
        var (ok, said, cover) = await Combined(book, NewCombiner(EncoderAt(full)));
        Check("cover: a full disk doesn't put a file's cover in for the book's", ok && cover == "mjpeg", $"{said} {cover}");
    }

    // The temporary folder is gone (a cache cleared at a restart). Run by itself: it is the whole program's.
    public async Task NoTemporaryFolder()
    {
        var book = await TwoFiles("Nowhere to work");
        var before = Environment.GetEnvironmentVariable("TMPDIR");
        Environment.SetEnvironmentVariable("TMPDIR", Path.Combine(work, "gone", "tmp"));
        try
        {
            var (ok, said, _) = await Combined(book);
            Check("work folder: made though the temporary folder is missing", ok, said);
        }
        finally
        {
            Environment.SetEnvironmentVariable("TMPDIR", before);
        }
    }

    // Another user of the server's computer made the folder first, under the name a change of this book used to take, with a
    // link in it to a file of the server's.
    private async Task WorkFolder()
    {
        var book = await TwoFiles("Watched");
        var theirs = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "abp-combine-" + book.Id.ToString("N"))).FullName;
        var file = Path.Combine(work, "of-the-server.txt");
        await File.WriteAllTextAsync(file, "kept");
        File.CreateSymbolicLink(Path.Combine(theirs, "metadata.txt"), file);
        var (ok, said, _) = await Combined(book);
        var text = await File.ReadAllTextAsync(file);
        Check("work folder: a link put in one of the old name is not written through", ok && text == "kept", $"{said} {text}");
        if (Directory.Exists(theirs)) { Directory.Delete(theirs, true); }
    }

    private async Task<Book> TwoFiles(string title) => (await MixedBook(title, new[] { (".mp3", mp3Tone), (".mp3", mp3Tone) }, 1)).Item1;

    private static ItemImageInfo[] Image(string path) => new[] { new ItemImageInfo { Path = path, Type = ImageType.Primary } };

    // Whether the combine was done, what it said, and the kind of cover in the new file ("": none).
    private async Task<(bool Ok, string Said, string Cover)> Combined(Book book, M4bCombiner? by = null)
    {
        var refused = await (by ?? combiner).StartAsync(book, true, AudioFormat.Aac, default);
        var status = await Done(book, by);
        var made = Path.Combine(book.FolderPath!, book.Title + ".m4b");
        return (status.State == "done", $"{status.State} {refused} {status.Message}", File.Exists(made) ? CoverCodec(await ProbeAll(made)) : "no file");
    }
}
