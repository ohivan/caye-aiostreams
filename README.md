# caye-aiostreams

AIOStreams acquisition plugin (`io.github.ohivan.aiostreams`) for [Caye](https://usecaye.com).

## Features

- **One-field setup**: Paste your AIOStreams `manifest.json` URL (for example `https://<host>/stremio/<uuid>/<encrypted>/manifest.json`, including reverse-proxy subpaths and local/LAN HTTP instances). The plugin extracts Basic Auth credentials for `GET /api/v1/search` and falls back automatically to Stremio's `/stream/{type}/{id}.json` when the Search API is disabled.
- **Anime season ID resolution**: Resolves season-specific AniList and MAL IDs (`anime/anilist:<id>:<ep>`, `anime/mal:<id>:<ep>`) before TMDB, TVDB, and IMDb so multi-season anime episodes do not collide with Season 1.
- **Native Caye release picker metadata**: Preserves clean original filenames while populating native Caye badges for cached status, resolution, source (`BD`, `REMUX`, `WEB-DL`, `WEBRip`), video codec (`HEVC`, `AVC`, `AV1`), audio codec / dual-audio, multiple subtitles, seeders, file size, and SeaDex `best` flags.
- **Deduplication with multi-proxy fallback**: Collapses duplicate releases across proxy addons into one entry while retaining alternate proxy URLs in `caye.cache`.
- **Error-clip and stale-link recovery**: Detects StremThru static error MP4s (such as `download_failed.mp4`), tiny handles, and expired cached proxy links, retrying and failing over across alternate proxies or refreshing from AIOStreams before failing over to the next release.

## Development

```sh
bun install
bun run check
```

## Validating and packing with Caye CLI

Build the package into `dist/`, then validate or pack it using the `caye` CLI:

```sh
bun run build
caye package test --dir dist --verbose
caye package pack --dir dist --out dist/io.github.ohivan.aiostreams.caye.zip
```

To push an ephemeral development build to a running Caye server, create a development link in Caye (**Plugins -> Development**), then run:

```sh
CAYE_SERVER=http://127.0.0.1:24130 \
CAYE_DEV_LINK=<link-id> \
CAYE_DEV_TOKEN=<token> \
caye package dev --dir dist --once --json
```
