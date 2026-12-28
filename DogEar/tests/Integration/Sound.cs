// Sound files made and read by the tests, with real ffmpeg and ffprobe, and the jobs on them. Shared with ../Combining.
using System.Globalization;
using System.Reflection;
using System.Text.Json;
using Jellyfin.Plugin.DogEar.Api;
using Jellyfin.Plugin.DogEar.Combine;
using Jellyfin.Plugin.DogEar.Library;
using MediaBrowser.Controller.Entities;
using MediaBrowser.Controller.MediaEncoding;
using static Fakes;
using Book = Jellyfin.Plugin.DogEar.Library.Book;

static class Sound
{
    // Jellyfin's encoder, with an ffmpeg of the test's.
    public static IMediaEncoder EncoderAt(string ffmpeg, string ffprobe = "ffprobe") => Fake<IMediaEncoder>.Create((m, a) => m.Name == "get_EncoderPath" ? ffmpeg : m.Name == "get_ProbePath" ? ffprobe : m.Name == "SupportsEncoder" ? true : Nothing(m, a));

    // Runs ffmpeg on a made-up source (its lavfi filters).
    public static async Task Make(string file, string source, params string[] output)
    {
        var (code, _, err) = await FfTools.RunAsync("ffmpeg", new[] { "-v", "error", "-y", "-f", "lavfi", "-i", source }.Concat(output).Append(file), null, default);
        if (code != 0) { Console.WriteLine(err); }
    }

    public static async Task<JsonElement> ProbeAll(string file)
    {
        var (_, json, _) = await FfTools.RunAsync("ffprobe", new[] { "-v", "error", "-show_entries", "stream=codec_type,codec_name,sample_rate,channels:stream_disposition=attached_pic:format=duration:format_tags", "-show_chapters", "-of", "json", file }, null, default);
        return JsonDocument.Parse(string.IsNullOrWhiteSpace(json) ? "{}" : json).RootElement.Clone();
    }

    public static string Tag(JsonElement p, string name) => p.TryGetProperty("format", out var f) && f.TryGetProperty("tags", out var t)
        ? t.EnumerateObject().Where(x => string.Equals(x.Name, name, StringComparison.OrdinalIgnoreCase)).Select(x => x.Value.GetString()).FirstOrDefault() ?? "" : "";
    public static string Audio(JsonElement p) => p.TryGetProperty("streams", out var s)
        ? string.Join(" ", s.EnumerateArray().Where(x => x.GetProperty("codec_type").GetString() == "audio").Select(x => $"{x.GetProperty("codec_name").GetString()} {x.GetProperty("sample_rate").GetString()} {x.GetProperty("channels").GetInt32()}")) : "";
    public static bool Cover(JsonElement p) => CoverCodec(p).Length > 0;
    public static string CoverCodec(JsonElement p) => p.TryGetProperty("streams", out var s)
        ? string.Concat(s.EnumerateArray().Where(x => x.GetProperty("codec_type").GetString() == "video" && x.GetProperty("disposition").GetProperty("attached_pic").GetInt32() == 1).Select(x => x.GetProperty("codec_name").GetString())) : "";
    public static string Chapters(JsonElement p) => p.TryGetProperty("chapters", out var c) ? string.Join("|", c.EnumerateArray().Select(x => x.TryGetProperty("tags", out var t) && t.TryGetProperty("title", out var n) ? n.GetString() : "")) : "";
    public static List<double> ChapterStarts(JsonElement p) => p.TryGetProperty("chapters", out var c) ? c.EnumerateArray().Select(x => double.Parse(x.GetProperty("start_time").GetString()!, CultureInfo.InvariantCulture)).ToList() : new();
    public static double Seconds(JsonElement p) => p.TryGetProperty("format", out var f) && double.TryParse(f.GetProperty("duration").GetString(), System.Globalization.NumberStyles.Float, System.Globalization.CultureInfo.InvariantCulture, out var d) ? d : 0;

    public static string ListOf(params string[] files) => FfTools.ConcatList(files.Select(f => (f, (double?)null)));

    public static async Task<string> PacketHash(params string[] input)
    {
        var (_, hash, _) = await FfTools.RunAsync("ffmpeg", new[] { "-v", "error" }.Concat(input).Concat(new[] { "-map", "0:a", "-c", "copy", "-f", "streamhash", "-hash", "md5", "-" }), null, default);
        return hash.Trim();
    }

    public static AudioBook FileItem(string path, double seconds, string? name = null) => new AudioBook { Id = Guid.NewGuid(), Path = path, Name = name ?? Path.GetFileNameWithoutExtension(path), RunTimeTicks = TimeSpan.FromSeconds(seconds).Ticks, IsInMixedFolder = name is null };

    public static Book OneFileBook(AudioBook item, string dir, string title, Guid library) => new Book { Key = dir, Id = item.Id, LibraryIds = [library], Representative = item, Files = new[] { item }, Title = title, FolderTitle = title, Author = "Author", FolderPath = dir, DateAdded = DateTime.UtcNow, Keys = new[] { FileKey.From(new FileInfo(item.Path).Length, item.Path) } };

    // What a book's job has come to, once it has ended (or after a minute). It says so first, and only then deletes what
    // it leaves unfinished and lets go of its turn.
    public static async Task<CombineStatusDto> Ended(M4bCombiner by, Book book)
    {
        for (var w = 0; w < 3000 && (by.Status(book).State is "queued" or "running" or "verifying" || JobLock(by) == 0); w++) { await Task.Delay(20); }
        return by.Status(book);
    }

    // 0 while a job has its turn, or a hold keeps the next from it.
    public static int JobLock(M4bCombiner c) => ((SemaphoreSlim)typeof(M4bCombiner).GetField("_one", BindingFlags.Instance | BindingFlags.NonPublic)!.GetValue(c)!).CurrentCount;
}
