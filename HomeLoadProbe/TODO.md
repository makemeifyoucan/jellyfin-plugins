# Home Load Probe: ideas for later

Ideas, not promises. Keep this list current: change, merge or replace an item when a better idea comes up, and remove
it once it ships (its changelog line is then the record). Rough effort: S (an afternoon), M (a few days), L (more).

## Small things

- **The web client's `index.html` goes out uncompressed, and never as a 304.** To edit it, `Web/ProbeInjection.cs`
  removes the request's `Accept-Encoding`, `If-None-Match` and `If-Modified-Since`, so Jellyfin sends the plain page and
  every load downloads it in full: about 6 KB where stock Jellyfin sends about 1.4 KB Brotli, or a 304 on a reload. Web
  Client Fixes has the change to copy (`Web/FixesInjection.cs`; on `main` with its next release), about 15 lines: in
  `Configure`, `app.UseWhen(IsIndex, b => b.UseResponseCompression())` ahead of the injection (only if
  `IResponseCompressionProvider` is registered), so Jellyfin's own compression wraps it; keep the request's
  `Accept-Encoding` and `If-None-Match` before removing them, and put `Accept-Encoding` back once the rest of the
  pipeline has run, before writing the edited page; set a strong ETag from a hash of the final bytes (with the plugin's
  own prefix) and answer a matching `If-None-Match` with 304 (`EntityTagHeaderValue.TryParseStrictList`). The plugins'
  middlewares wrap one another and only the outermost sees the device's headers: an inner one sees none and hands the
  page on plain, so nothing has to be shared between them. Home Load Probe is the outermost only without DogEar, or with
  DogEar's injection off (S).
