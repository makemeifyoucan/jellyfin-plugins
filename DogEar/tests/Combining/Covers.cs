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
        })
        {
            yield return t => t.InTheNewFile(kind, name, encode, codec);
        }

        yield return t => t.NoImage();
        yield return t => t.Damaged();
        yield return t => t.WorkFolder();
    }

    private async Task InTheNewFile(string kind, string name, string[] encode, string codec)
    {
        var book = await TwoFiles("Covered");
        var path = Path.Combine(work, name);
        await Make(path, "color=c=red:s=64x64", new[] { "-frames:v", "1" }.Concat(encode).ToArray());
        book.Representative.ImageInfos = Image(path);
        var (ok, said, cover) = await Combined(book);
        Check($"cover: {kind} is in the combined file", ok && cover == codec, $"{said} {cover}");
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

    private async Task Damaged()
    {
        var book = await TwoFiles("Covered by a file");
        var broken = Path.Combine(work, "broken.webp");
        await File.WriteAllTextAsync(broken, "RIFF    WEBPnothing");
        var good = Path.Combine(work, "good.png");
        await Make(good, "color=c=red:s=64x64", "-frames:v", "1");
        book.Representative.ImageInfos = Image(broken);
        book.Files[1].ImageInfos = Image(good);
        var (ok, said, cover) = await Combined(book);
        Check("cover: a damaged one gives way to a file's own", ok && cover == "png", $"{said} {cover}");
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
    private async Task<(bool Ok, string Said, string Cover)> Combined(Book book)
    {
        var refused = await combiner.StartAsync(book, true, AudioFormat.Aac, default);
        var status = await Done(book);
        var made = Path.Combine(book.FolderPath!, book.Title + ".m4b");
        return (status.State == "done", $"{status.State} {refused} {status.Message}", File.Exists(made) ? CoverCodec(await ProbeAll(made)) : "no file");
    }
}
