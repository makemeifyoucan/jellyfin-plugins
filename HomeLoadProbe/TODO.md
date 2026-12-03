# Home Load Probe: ideas for later

Ideas, not promises. Keep this list current: change, merge or replace an item when a better idea comes up, and remove
it once it ships (its changelog line is then the record). Rough effort: S (an afternoon), M (a few days), L (more).

## Small things

- **The web client's `index.html` goes out uncompressed, and never as a 304.** To edit it, `Web/ProbeInjection.cs`
  removes the request's `Accept-Encoding`, `If-None-Match` and `If-Modified-Since`, so Jellyfin sends the plain page
  and every load downloads it in full: about 6 KB where stock Jellyfin sends about 1.4 KB Brotli, or a 304 on a
  reload. Fix: keep the client's original headers (in `HttpContext.Items`, unless another plugin's middleware already
  saved them), and after editing, compress the result (Brotli, else gzip, as the client accepts), set an ETag of the
  edited bytes, and answer a matching `If-None-Match` with 304. Only the outermost of the plugins' middlewares sees
  the client's headers, so all three plugins have to use the same `Items` keys for this to work with several
  installed. Web Client Fixes is getting this first: copy its version so the three match (S).
