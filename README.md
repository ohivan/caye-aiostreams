# caye-aiostreams

Unofficial AIOStreams plugin (`io.github.ohivan.aiostreams`) for [Caye](https://usecaye.com).

Got tired of Caye's generic Stremio plugin mangling AIOStreams results, so I wrote a native one (well my clanker did). It uses the Search API directly for real filenames, Caye badges, SeaDex flags, and faster loads (~4s vs ~9s cold below). It also queries anime by season-specific AniList/MAL IDs so Season 2 doesn't pull Season 1 episodes, and handles stale links and random playback errors a bit better.

## Comparison

![Built in Stremio plugin](docs/stremio-plugin.webp)
*Built in Stremio plugin (~9s cold): stripped titles, also no codec/cached/SeaDex badges.*

![caye-aiostreams](docs/aiostreams-plugin.webp)
*`caye-aiostreams` (~4s cold, YES AFTER CACHE WIPE): real filenames, native badges, working SeaDex toggle.*

## Install

In Caye, go to **Plugins -> Repositories -> Add repository** and paste:

```text
ohivan/caye-aiostreams
```

Then install **AIOStreams** from Browse and paste your AIOStreams `manifest.json` URL in the connection settings. If your AIOStreams instance is on localhost, LAN, or Tailscale, enable **Reach devices on your local network** under the connection's permissions.

![How to install caye-aiostreams](docs/install.webp)

## Disclaimer

I'm not one of the [AIOStreams](https://github.com/Viren070/AIOStreams) devs and this isn't an official plugin, just an unofficial third-party plugin that talks to your AIOStreams instance. If something breaks with it, open an issue here instead of bugging the AIOStreams team.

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
