// DogEar's combining and converting of real sound files, with real ffmpeg: books in several formats, files that state no
// length, damaged ones, and channels of every kind. The rest of combining (what moves along, a stopped server, the
// originals) is in ../Integration. Each test has a Shop of its own, so several run at once.
var tests = MixedFormats.Tests().Select(Alone).Concat(GuessedLengths.Tests().Select(Alone)).Concat(Channels.Tests().Select(Alone)).Concat(Covers.Tests().Select(Alone)).Concat(Descriptions.Tests().Select(Alone));
// Half the processors: build.sh runs other suites beside this one, and ffmpeg itself uses more than one. No more than
// build.sh's --jobs, so --jobs 1 shows whether a test fails only beside others.
var most = Math.Max(2, Environment.ProcessorCount / 2);
var atOnce = new ParallelOptions { MaxDegreeOfParallelism = int.TryParse(Environment.GetEnvironmentVariable("BUILD_JOBS"), out var jobs) ? Math.Clamp(jobs, 1, most) : most };
await Parallel.ForEachAsync(DamagedFiles.Tests().Select(Alone).Concat(tests), atOnce, async (test, _) => await test());
await Alone<Covers>(t => t.NoTemporaryFolder())();
return Results.End();

static Func<Task> Alone<T>(Func<T, Task> test) where T : Shop, new() => async () =>
{
    try
    {
        using var shop = new T();
        await test(shop);
    }
    catch (Exception e)
    {
        Results.Check("a test runs to its end", false, e.ToString().ReplaceLineEndings(" "));
    }
};

static class Results
{
    private static readonly Lock Turn = new();
    private static int _pass, _fail;

    public static void Check(string name, bool ok, string? detail)
    {
        lock (Turn)
        {
            if (ok) { _pass++; return; }
            _fail++;
            Console.WriteLine($"FAIL {name} {detail}");
        }
    }

    public static int End()
    {
        Console.WriteLine($"\n{_pass} passed, {_fail} failed");
        return _fail == 0 ? 0 : 1;
    }
}
