import { describe, expect, test } from "bun:test";
import { fetchSearchApi, mapSearchApiResult, mapStremioStream } from "../src/aiostreams";
import { parseConfig } from "../src/config";
import { buildReleasesAndOptions, decodeOptionId } from "../src/options";
import { sanitizeReleaseGroup } from "../src/release";
import type { API, SearchApiResult, StremioStream } from "../src/types";
import { makeMockApi, mockEncoding, mockReleaseParser } from "./helpers";

const releaseApi: Pick<API, "release"> = { release: mockReleaseParser };

describe("Search API mapping, deduplication, and Stremio fallback", () => {
  test("maps SearchApiResult to full untruncated DownloadOption with metadata, facts, and SeaDex best", () => {
    const raw: SearchApiResult = {
      url: "https://proxy.example.com/stream/abc123",
      filename:
        "[Feibanyama] Black Clover S02E01 [IQIYI WebRip 1440p H265 Veryslow AAC Multi-Subs].mkv",
      folderName: "Black Clover",
      size: 1707862083,
      seeders: 42,
      cached: true,
      seadex: true,
      seadexBest: false,
      addon: "Meteor",
      parsedFile: {
        resolution: "1440p",
        releaseGroup: "Feibanyama",
      },
    };

    const normalized = mapSearchApiResult(releaseApi, raw)!;
    const { options, releases } = buildReleasesAndOptions({
      streams: [normalized],
      target: { type: "anime", id: "anilist:195604:1" },
      cachedOnly: false,
      bestOnly: false,
      itemId: "item-1",
    });

    expect(options).toHaveLength(1);
    const opt = options[0];
    expect(opt.name).toBe(raw.filename!);
    expect(opt.kind).toBe("direct");
    expect(opt.group).toBe("Feibanyama");
    expect(opt.resolution).toBe("1440p");
    expect(opt.size).toBe(1707862083);
    expect(opt.seeders).toBe(42);
    expect(opt.best).toBe(true);
    expect(opt.cached).toBe(true);
    expect(opt.availability).toBe("ready");
    expect(opt.streamOnly).toBeUndefined();
    expect(opt.files[0]?.itemIds).toEqual(["item-1"]);
    expect(opt.facts.map((f) => [f.field, f.value])).toEqual([
      ["size", { kind: "number", number: 1707862083 }],
      ["seeders", { kind: "number", number: 42 }],
      ["source", { kind: "text", text: "WEBRip" }],
      ["codec", { kind: "text", text: "HEVC" }],
      ["audio", { kind: "text", text: "AAC" }],
      ["subtitles", { kind: "number", number: 2 }],
    ]);

    const decoded = decodeOptionId(opt.id);
    expect(decoded?.targetType).toBe("anime");
    expect(decoded?.targetId).toBe("anilist:195604:1");
    expect(releases[0].candidates).toHaveLength(1);
    expect(releases[0].option).toEqual(opt);
  });

  test("skips api.release.parse fallback when parsedFile already supplies all metadata fields", () => {
    let parseCalls = 0;
    const trackingApi: Pick<API, "release"> = {
      release: {
        parse(name: string) {
          parseCalls++;
          return mockReleaseParser.parse(name);
        },
      },
    };

    const mapped = mapSearchApiResult(trackingApi, {
      url: "https://proxy.example.com/1",
      filename: "Show.S01E01.1080p.WEB-DL.HEVC.DDP.mkv",
      parsedFile: {
        releaseGroup: "NTb",
        resolution: "1080p",
        quality: "WEB-DL",
        encode: "HEVC",
        audioTags: ["DDP"],
        languages: ["English", "Japanese"],
        subtitles: ["English", "Spanish"],
      },
    })!;

    expect(parseCalls).toBe(0);
    expect(mapped.group).toBe("NTb");
    expect(mapped.resolution).toBe("1080p");
    expect(mapped.source).toBe("WEB-DL");
    expect(mapped.codec).toBe("HEVC");
    expect(mapped.audioCodec).toBe("E-AC3");
    expect(mapped.audioTrackCount).toBe(2);
    expect(mapped.subtitleCount).toBe(2);
  });

  test("deduplicates identical releases across proxies while keeping ranked order and fallback candidates", () => {
    const fname = "[SubsPlease] Black Clover - 171 (1080p) [9A8B7C6D].mkv";
    const s1 = mapSearchApiResult(releaseApi, {
      url: "https://cometorz.example.com/playback/1",
      filename: fname,
      size: 1450000000,
      cached: true,
      addon: "ComeTorz",
      infoHash: "abcdef1234567890abcdef1234567890abcdef12",
      fileIdx: 0,
      parsedFile: { resolution: "1080p", releaseGroup: "SubsPlease" },
    })!;
    const s2 = mapSearchApiResult(releaseApi, {
      url: "https://meteor.example.com/playback/2",
      filename: fname,
      size: 1450000000,
      cached: true,
      addon: "Meteor",
      infoHash: null,
      seadexBest: true,
      parsedFile: { resolution: "1080p", releaseGroup: "SubsPlease" },
    })!;
    const s3 = mapSearchApiResult(releaseApi, {
      url: "https://storz.example.com/playback/3",
      filename: fname,
      size: 1450000000,
      cached: true,
      addon: "STorz",
      infoHash: "abcdef1234567890abcdef1234567890abcdef12",
      fileIdx: 0,
      parsedFile: { resolution: "1080p", releaseGroup: "SubsPlease" },
    })!;
    const s4 = mapSearchApiResult(releaseApi, {
      url: "https://meteor.example.com/playback/4",
      filename: "[Erai-raws] Black Clover - 171 [1080p].mkv",
      size: 1380000000,
      cached: false,
      addon: "Meteor",
      parsedFile: { resolution: "1080p", releaseGroup: "Erai-raws" },
    })!;

    const { options, releases } = buildReleasesAndOptions({
      streams: [s1, s2, s3, s4],
      target: { type: "anime", id: "anilist:195604:1" },
      cachedOnly: false,
      bestOnly: false,
    });

    expect(options).toHaveLength(2);
    expect(options[0].name).toBe(fname);
    expect(options[0].best).toBe(true);
    expect(releases[0].candidates.map((c) => c.addon)).toEqual(["ComeTorz", "Meteor", "STorz"]);

    expect(options[1].name).toBe("[Erai-raws] Black Clover - 171 [1080p].mkv");
    expect(options[1].availability).toBe("unknown");

    const cachedOnly = buildReleasesAndOptions({
      streams: [s1, s2, s3, s4],
      target: { type: "anime", id: "anilist:195604:1" },
      cachedOnly: true,
      bestOnly: false,
    });
    expect(cachedOnly.options).toHaveLength(1);

    const bestOnly = buildReleasesAndOptions({
      streams: [s1, s2, s3, s4],
      target: { type: "anime", id: "anilist:195604:1" },
      cachedOnly: false,
      bestOnly: true,
    });
    expect(bestOnly.options).toHaveLength(1);
    expect(bestOnly.options[0].group).toBe("SubsPlease");
  });

  test("marks HLS streams streamOnly and maps raw infoHash-only results as torrent", () => {
    const hls = mapSearchApiResult(releaseApi, {
      url: "https://cdn.example.com/video/master.m3u8?token=1",
      filename: "Episode 1 1080p.m3u8",
      cached: true,
    })!;
    const torrent = mapSearchApiResult(releaseApi, {
      infoHash: "0123456789abcdef0123456789abcdef01234567",
      fileIdx: 2,
      filename: "[Judas] Anime - 01 [1080p][HEVC].mkv",
      size: 600_000_000,
      seeders: 15,
    })!;

    const { options } = buildReleasesAndOptions({
      streams: [hls, torrent],
      target: { type: "anime", id: "anilist:1:1" },
      cachedOnly: false,
      bestOnly: false,
    });

    expect(options[0].kind).toBe("direct");
    expect(options[0].streamOnly).toBe(true);

    expect(options[1].kind).toBe("torrent");
    expect(options[1].magnet).toContain("xt=urn:btih:0123456789abcdef0123456789abcdef01234567");
    expect(options[1].availability).toBe("unknown");
  });

  test("Stremio fallback prefers behaviorHints.filename over Toad's Super Formatter and keeps anime filenames without S02E01", () => {
    const formattedStream: StremioStream = {
      name: "⚡ TorBox | 1080p",
      description: "🎬 1080p HEVC • 💾 1.42 GB • 👥 88\nToad's Super Formatter Truncated...",
      url: "https://stremthru.example.com/stream/xyz",
      behaviorHints: {
        filename: "[SubsPlease] Black Clover - 171 (1080p) [F00BA123].mkv",
        videoSize: 1524713390,
        proxyHeaders: {
          request: {
            "User-Agent": "CustomUA/1.0",
            Host: "should-be-stripped",
            Authorization: "secret:nope",
          },
        },
      },
    };

    const mapped = mapStremioStream(releaseApi, formattedStream)!;
    expect(mapped.filename).toBe("[SubsPlease] Black Clover - 171 (1080p) [F00BA123].mkv");
    expect(mapped.group).toBe("SubsPlease");
    expect(mapped.resolution).toBe("1080p");
    expect(mapped.codec).toBe("HEVC");
    expect(mapped.size).toBe(1524713390);
    expect(mapped.seeders).toBe(88);
    expect(mapped.requestHeaders).toEqual({ "User-Agent": "CustomUA/1.0" });
  });

  test("filters false-positive release groups like Subs while preserving real groups", () => {
    const parserApi: Pick<API, "release"> = {
      release: {
        parse(name: string) {
          if (name.includes("Shades.of.Guilt")) return { group: "Subs" };
          return { group: "NTb", sources: ["WEB-DL"], videoTerms: ["HEVC"], audioTerms: ["DDP"] };
        },
      },
    };

    const badGroup = mapSearchApiResult(parserApi, {
      url: "https://proxy.example.com/1",
      filename: "Shades.of.Guilt.S01E01.HC.Eng.Subs.mp4",
      size: 708_000_000,
      cached: true,
      parsedFile: { releaseGroup: "Subs" },
    })!;
    expect(badGroup.group).toBeUndefined();

    expect(sanitizeReleaseGroup("Subs")).toBeUndefined();
    expect(sanitizeReleaseGroup("Eng")).toBeUndefined();
    expect(sanitizeReleaseGroup("MP4")).toBeUndefined();
    expect(sanitizeReleaseGroup("SubsPlease")).toBe("SubsPlease");
    expect(sanitizeReleaseGroup("Erai-raws")).toBe("Erai-raws");
    expect(sanitizeReleaseGroup("NTb")).toBe("NTb");
  });

  test("emits native dual-audio, multi-subs, source, and codec facts and merges them across duplicates", () => {
    const s1 = mapSearchApiResult(releaseApi, {
      url: "https://proxy1.example.com/1",
      filename: "Breaking.Bad.S01E01.1080p.BluRay.REMUX.AVC.DTS-HD.MA.5.1-EPSiLON.mkv",
      size: 12_000_000_000,
      cached: false,
      addon: "Proxy1",
    })!;
    const s2 = mapSearchApiResult(releaseApi, {
      url: "https://proxy2.example.com/2",
      filename: "Breaking.Bad.S01E01.1080p.BluRay.REMUX.AVC.DTS-HD.MA.5.1-EPSiLON.mkv",
      size: 12_000_000_000,
      cached: true,
      addon: "Proxy2",
      parsedFile: {
        quality: "BluRay REMUX",
        encode: "AVC",
        audioTags: ["DTS-HD MA"],
        languages: ["English", "Spanish"],
        subtitles: ["English", "Spanish", "French"],
        releaseGroup: "EPSiLON",
      },
    })!;

    const { options } = buildReleasesAndOptions({
      streams: [s1, s2],
      target: { type: "series", id: "tt0903747:1:1" },
      cachedOnly: false,
      bestOnly: false,
    });

    expect(options).toHaveLength(1);
    const opt = options[0];
    expect(opt.cached).toBe(true);
    expect(opt.availability).toBe("ready");
    expect(opt.group).toBe("EPSiLON");
    expect(opt.facts.map((f) => [f.field, f.value])).toEqual([
      ["size", { kind: "number", number: 12_000_000_000 }],
      ["source", { kind: "text", text: "REMUX" }],
      ["codec", { kind: "text", text: "AVC" }],
      ["audio", { kind: "number", number: 2 }],
      ["subtitles", { kind: "number", number: 3 }],
    ]);
  });

  test("fetchSearchApi preserves subpath prefix from manifestUrl", async () => {
    const { api, calls } = makeMockApi({
      async http() {
        return { status: 200, body: JSON.stringify({ success: true, data: { results: [] } }) };
      },
    });

    const cfg = parseConfig(
      {
        config: {
          manifestUrl:
            "https://media.example.com/aiostreams/stremio/11111111-2222-4333-8444-555555555555/encPayload/manifest.json",
        },
      },
      { encoding: mockEncoding },
    );
    const outcome = await fetchSearchApi(api, cfg, {
      type: "movie",
      id: "tt0050976",
      source: "imdb",
    });
    expect(outcome.supported).toBe(true);
    expect(calls.map((c) => c.url)).toEqual([
      "https://media.example.com/aiostreams/api/v1/search?type=movie&id=tt0050976",
    ]);
  });

  test("produces the same release key regardless of infoHash presence, library flag, or stream merge order", () => {
    const fname = "[SubsPlease] Black Clover - 171 (1080p) [9A8B7C6D].mkv";
    const hash = "abcdef1234567890abcdef1234567890abcdef12";
    const target = { type: "anime" as const, id: "anilist:195604:6" };

    const withHash = mapSearchApiResult(releaseApi, {
      url: "https://meteor.example.com/playback/torrent",
      filename: fname,
      size: 1_450_000_000,
      cached: true,
      library: false,
      addon: "Meteor",
      infoHash: hash,
      fileIdx: 0,
    })!;
    const withoutHash = mapSearchApiResult(releaseApi, {
      url: "https://meteor.example.com/playback/library",
      filename: fname,
      size: 1_450_000_000,
      cached: true,
      library: true,
      addon: "Meteor",
      infoHash: null,
      fileIdx: null,
    })!;
    const withoutFileIdxOrSize = mapSearchApiResult(releaseApi, {
      url: "https://cometorz.example.com/playback/alt",
      filename: fname,
      cached: true,
      addon: "ComeTorz",
      infoHash: hash,
    })!;

    const onlyWithHash = buildReleasesAndOptions({
      streams: [withHash],
      target,
      cachedOnly: false,
      bestOnly: false,
    });
    const onlyWithoutHash = buildReleasesAndOptions({
      streams: [withoutHash],
      target,
      cachedOnly: false,
      bestOnly: false,
    });
    const mergedHashFirst = buildReleasesAndOptions({
      streams: [withHash, withoutHash, withoutFileIdxOrSize],
      target,
      cachedOnly: false,
      bestOnly: false,
    });
    const mergedLibraryFirst = buildReleasesAndOptions({
      streams: [withoutHash, withoutFileIdxOrSize, withHash],
      target,
      cachedOnly: false,
      bestOnly: false,
    });

    expect(onlyWithHash.releases[0].key).toBe(onlyWithoutHash.releases[0].key);
    expect(onlyWithHash.options[0].id).toBe(onlyWithoutHash.options[0].id);
    expect(mergedHashFirst.releases).toHaveLength(1);
    expect(mergedLibraryFirst.releases).toHaveLength(1);
    expect(mergedHashFirst.releases[0].key).toBe(mergedLibraryFirst.releases[0].key);
    expect(mergedHashFirst.options[0].id).toBe(onlyWithHash.options[0].id);
    expect(mergedLibraryFirst.releases[0].infoHash).toBe(hash);
    expect(mergedLibraryFirst.releases[0].fileIdx).toBe(0);
    expect(mergedLibraryFirst.releases[0].expectedSize).toBe(1_450_000_000);
  });

  test("produces the same release key between Search API (with infoHash) and Stremio fallback (without infoHash)", () => {
    const fname = "[SubsPlease] Black Clover - 171 (1080p) [F00BA123].mkv";
    const target = { type: "anime" as const, id: "anilist:195604:6" };

    const fromSearch = mapSearchApiResult(releaseApi, {
      url: "https://meteor.example.com/playback/1",
      filename: fname,
      size: 1_524_713_390,
      cached: true,
      infoHash: "0123456789abcdef0123456789abcdef01234567",
      fileIdx: 0,
    })!;
    const fromStremio = mapStremioStream(releaseApi, {
      name: "TorBox | 1080p",
      url: "https://stremthru.example.com/stream/xyz",
      behaviorHints: {
        filename: fname,
        videoSize: 1_524_713_390,
      },
    })!;

    const searchBuilt = buildReleasesAndOptions({
      streams: [fromSearch],
      target,
      cachedOnly: false,
      bestOnly: false,
    });
    const stremioBuilt = buildReleasesAndOptions({
      streams: [fromStremio],
      target,
      cachedOnly: false,
      bestOnly: false,
    });

    expect(searchBuilt.releases[0].key).toBe(stremioBuilt.releases[0].key);
    expect(searchBuilt.options[0].id).toBe(stremioBuilt.options[0].id);
  });

  test("keys unnamed torrents by infoHash and upgrades synthetic filenames when merged", () => {
    const target = { type: "movie" as const, id: "tt0050976" };
    const unnamedA = mapSearchApiResult(releaseApi, {
      infoHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      fileIdx: 0,
      addon: "Meteor",
    })!;
    const unnamedB = mapSearchApiResult(releaseApi, {
      infoHash: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
      fileIdx: 0,
      addon: "Meteor",
    })!;

    const unnamedBuilt = buildReleasesAndOptions({
      streams: [unnamedA, unnamedB],
      target,
      cachedOnly: false,
      bestOnly: false,
    });
    expect(unnamedBuilt.releases).toHaveLength(2);
    expect(unnamedBuilt.releases[0].key).not.toBe(unnamedBuilt.releases[1].key);

    const namedA = mapSearchApiResult(releaseApi, {
      url: "https://proxy.example.com/a",
      infoHash: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
      fileIdx: 0,
      filename: "The.Seventh.Seal.1957.1080p.BluRay.mkv",
      size: 8_500_000_000,
    })!;
    const mergedUnnamedFirst = buildReleasesAndOptions({
      streams: [unnamedA, namedA],
      target,
      cachedOnly: false,
      bestOnly: false,
    });
    const mergedNamedFirst = buildReleasesAndOptions({
      streams: [namedA, unnamedA],
      target,
      cachedOnly: false,
      bestOnly: false,
    });

    expect(mergedUnnamedFirst.releases).toHaveLength(1);
    expect(mergedUnnamedFirst.options[0].name).toBe("The.Seventh.Seal.1957.1080p.BluRay.mkv");
    expect(mergedUnnamedFirst.releases[0].key).toBe(mergedNamedFirst.releases[0].key);
  });
});
