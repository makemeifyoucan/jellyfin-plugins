// Stand-ins for Jellyfin's interfaces. Shared with ../Combining.
using System.Reflection;
using System.Security.Claims;
using MediaBrowser.Controller;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;

// One whose every member runs the handler given.
public class Fake<T> : DispatchProxy where T : class
{
    public Func<MethodInfo, object?[]?, object?> Handler { get; set; } = (_, _) => null;
    protected override object? Invoke(MethodInfo? m, object?[]? args) => Handler(m!, args);
    public static T Create(Func<MethodInfo, object?[]?, object?> h)
    {
        var p = DispatchProxy.Create<T, Fake<T>>();
        ((Fake<T>)(object)p).Handler = h;
        return p;
    }
}

public static class Fakes
{
    // A handler for the members a test has no use for: nothing happens, and a default comes back.
    public static object? Nothing(MethodInfo m, object?[]? a) =>
        m.ReturnType == typeof(Task) ? Task.CompletedTask : m.ReturnType.IsValueType && m.ReturnType != typeof(void) ? Activator.CreateInstance(m.ReturnType) : null;

    // Jellyfin, its start-up done.
    public static IServerApplicationHost ReadyHost() => Fake<IServerApplicationHost>.Create((m, a) => m.Name == "get_CoreStartupHasCompleted" ? true : Nothing(m, a));

    // A request of the user with this id, as Jellyfin's sign-in leaves it: an API key's has an empty one.
    public static ControllerContext RequestOf(Guid userId) =>
        new() { HttpContext = new DefaultHttpContext { User = new ClaimsPrincipal(new ClaimsIdentity([new Claim("Jellyfin-UserId", userId.ToString("N"))], "test")) } };
}
