// The book's cover in the new file, whatever kind of image it is, and the folder a change works in.
using Jellyfin.Plugin.DogEar.Combine;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Model.Entities;
using static Sound;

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
        yield return t => t.WorkFolder();
    }

    private async Task InTheNewFile(string kind, string name, string[] encode, string codec)
    {
        var (book, _) = await MixedBook("Covered", new[] { (".mp3", mp3Tone), (".mp3", mp3Tone) });
        var cover = Path.Combine(work, name);
        await Make(cover, "color=c=red:s=64x64", new[] { "-frames:v", "1" }.Concat(encode).ToArray());
        var (state, made) = await Combined(book, cover);
        var video = made is { } probe && Cover(probe) ? probe.GetProperty("streams").EnumerateArray().First(s => s.GetProperty("codec_type").GetString() == "video").GetProperty("codec_name").GetString() : "none";
        Check($"cover: {kind} is in the combined file", state.StartsWith("done", StringComparison.Ordinal) && video == codec, $"{state} {video}");
    }

    private async Task NoImage()
    {
        var (book, _) = await MixedBook("Not covered", new[] { (".mp3", mp3Tone), (".mp3", mp3Tone) });
        var cover = Path.Combine(work, "folder.jpg");
        await File.WriteAllTextAsync(cover, "<html>Not found</html>");
        var (state, made) = await Combined(book, cover);
        Check("cover: one that is no image is left out, and the book combined", state.StartsWith("done", StringComparison.Ordinal) && made is { } probe && !Cover(probe), state);

        var (second, _) = await MixedBook("Covered by a file", new[] { (".mp3", mp3Tone), (".mp3", mp3Tone) });
        var broken = Path.Combine(work, "broken.webp");
        await File.WriteAllTextAsync(broken, "RIFF    WEBPnothing");
        var good = Path.Combine(work, "good.png");
        await Make(good, "color=c=red:s=64x64", "-frames:v", "1");
        second.Files[0].ImageInfos = new[] { new ItemImageInfo { Path = good, Type = ImageType.Primary } };
        (state, made) = await Combined(second, broken);
        Check("cover: a damaged one gives way to a file's own", state.StartsWith("done", StringComparison.Ordinal) && made is { } covered && Cover(covered), state);
    }

    // Another user of the server's computer made the folder first, under the name a change of this book used to take, with a
    // link in it to a file of the server's.
    private async Task WorkFolder()
    {
        var (book, _) = await MixedBook("Watched", new[] { (".mp3", mp3Tone), (".mp3", mp3Tone) });
        var theirs = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "abp-combine-" + book.Id.ToString("N"))).FullName;
        var file = Path.Combine(work, "of-the-server.txt");
        await File.WriteAllTextAsync(file, "kept");
        File.CreateSymbolicLink(Path.Combine(theirs, "metadata.txt"), file);
        var (state, _) = await Combined(book, null);
        var text = await File.ReadAllTextAsync(file);
        Check("work folder: a link put in one of the old name is not written through", state.StartsWith("done", StringComparison.Ordinal) && text == "kept", $"{state} {text}");
        if (Directory.Exists(theirs)) { Directory.Delete(theirs, true); }
    }

    private async Task<(string State, System.Text.Json.JsonElement? Made)> Combined(Jellyfin.Plugin.DogEar.Library.Book book, string? cover)
    {
        if (cover is not null) { book.Representative.ImageInfos = new[] { new ItemImageInfo { Path = cover, Type = ImageType.Primary } }; }
        var refused = await combiner.StartAsync(book, true, AudioFormat.Aac, default);
        var status = await Done(book);
        var made = Path.Combine(book.FolderPath!, book.Title + ".m4b");
        return ($"{status.State} {refused} {status.Message}", File.Exists(made) ? await ProbeAll(made) : null);
    }
}
