import { describe, expect, test } from "bun:test";
import { createHandlers } from "../src/backend";
import { fingerprint, parseConfig } from "../src/config";
import { encodeOptionId } from "../src/options";
import {
  CACHE_TTL_SECONDS,
  checkStreamHandle,
  IDENTITY_CACHE_TTL_SECONDS,
  listKeyOf,
  openReleaseStream,
  rememberReleases,
} from "../src/stream";
import type { StoredRelease } from "../src/types";
import { makeMockApi, mockEncoding } from "./helpers";

const UUID = "11111111-2222-4333-8444-555555555555";
const ENC = "encryptedConfigPayload12345";
const MANIFEST_URL = `https://aio.example.com/stremio/${UUID}/${ENC}/manifest.json`;

function makeStoredDirectRelease(
  candidates: StoredRelease["candidates"],
  expectedSize = 1_450_000_000,
): StoredRelease {
  return {
    key: "abc",
    expectedSize,
    candidates,
    option: {
      id: "aio-d-abc-anime%2Fanilist%3A195604%3A1",
      name: "[SubsPlease] Black Clover - 171 (1080p).mkv",
      kind: "direct",
      uri: candidates[0]?.url ?? "",
      files: [{ id: "0", name: "[SubsPlease] Black Clover - 171 (1080p).mkv", itemIds: [] }],
      facts: [],
      availability: "ready",
      eligible: true,
      reasons: [],
      confirmed: true,
    },
  };
}

describe("stream error-clip recovery, proxy fallback, and Search API -> Stremio fallback", () => {
  test("detects StremThru static error MP4s and tiny handles", () => {
    const candidate = {
      url: "https://proxy.example.com/video/1",
      headers: {},
      addon: "ComeTorz",
      isHls: false,
    };

    const staticMp4 = checkStreamHandle(
      {
        status: 200,
        url: "https://stremthru.example.com/v0/store/_/static/download_failed.mp4",
        handle: { mediaType: "video/mp4", size: 245_000, expiresAt: "2026-12-30T00:00:00Z" },
      },
      candidate,
      1_500_000_000,
    );
    expect(staticMp4.ok).toBe(false);
    if (!staticMp4.ok) expect(staticMp4.isErrorClip).toBe(true);

    const tinyHandle = checkStreamHandle(
      {
        status: 200,
        url: "https://proxy.example.com/real-path.mp4",
        handle: { mediaType: "video/mp4", size: 300_000, expiresAt: "2026-12-30T00:00:00Z" },
      },
      candidate,
      1_500_000_000,
    );
    expect(tinyHandle.ok).toBe(false);
    if (!tinyHandle.ok) expect(tinyHandle.isErrorClip).toBe(true);

    const htmlPage = checkStreamHandle(
      {
        status: 200,
        url: "https://proxy.example.com/video/1",
        handle: { mediaType: "text/html; charset=utf-8", size: 50_000 },
      },
      candidate,
      1_500_000_000,
    );
    expect(htmlPage.ok).toBe(false);
    if (!htmlPage.ok) expect(htmlPage.isErrorClip).toBe(false);

    const validVideo = checkStreamHandle(
      {
        status: 200,
        url: "https://cdn.torbox.app/dl/video.mkv",
        handle: { mediaType: "video/x-matroska", size: 1_500_000_000 },
      },
      candidate,
      1_500_000_000,
    );
    expect(validVideo.ok).toBe(true);
  });

  test("retries candidate 0 once when download_failed.mp4 is returned and succeeds on attempt 2", async () => {
    let attempts = 0;
    const { api, calls } = makeMockApi({
      async http() {
        attempts++;
        if (attempts === 1) {
          return {
            status: 200,
            url: "https://stremthru.example.com/v0/store/_/static/download_failed.mp4",
            handle: { mediaType: "video/mp4", size: 220_000, expiresAt: "2026-12-30T00:00:00Z" },
          };
        }
        return {
          status: 200,
          url: "https://cdn.torbox.app/dl/ok.mkv",
          handle: {
            mediaType: "video/x-matroska",
            size: 1_450_000_000,
            expiresAt: "2026-12-30T00:00:00Z",
          },
        };
      },
    });

    const config = parseConfig(
      { config: { manifestUrl: MANIFEST_URL, retryErrorClip: "true" } },
      { encoding: mockEncoding },
    );
    const release = makeStoredDirectRelease([
      { url: "https://cometorz.example.com/p/1", headers: {}, addon: "ComeTorz", isHls: false },
    ]);

    const source = await openReleaseStream(api, config, release, {
      deadline: "2026-12-30T00:00:00Z",
    });
    expect(attempts).toBe(2);
    expect(source.origin).toBe("http");
    expect(source.handle?.size).toBe(1_450_000_000);
    expect(calls[0]?.headers?.["User-Agent"]).toBe("caye/1.0");
  });

  test("retries error clips on later candidates too, capped at 2 retries total", async () => {
    const { api, calls } = makeMockApi({
      async http(input) {
        if (input.url.includes("p1") || input.url.includes("p2") || input.url.includes("p3")) {
          return {
            status: 200,
            url: "https://stremthru.example.com/v0/store/_/static/download_failed.mp4",
            handle: { mediaType: "video/mp4", size: 180_000 },
          };
        }
        return {
          status: 200,
          url: "https://cdn.torbox.app/dl/p4-ok.mkv",
          handle: {
            mediaType: "video/x-matroska",
            size: 1_450_000_000,
            expiresAt: "2026-12-30T00:00:00Z",
          },
        };
      },
    });

    const config = parseConfig(
      { config: { manifestUrl: MANIFEST_URL, retryErrorClip: "true" } },
      { encoding: mockEncoding },
    );
    const release = makeStoredDirectRelease([
      { url: "https://p1.example.com/1", headers: {}, addon: "P1", isHls: false },
      { url: "https://p2.example.com/2", headers: {}, addon: "P2", isHls: false },
      { url: "https://p3.example.com/3", headers: {}, addon: "P3", isHls: false },
      { url: "https://p4.example.com/4", headers: {}, addon: "P4", isHls: false },
    ]);

    const source = await openReleaseStream(api, config, release, {
      deadline: "2026-12-30T00:00:00Z",
    });
    // P1 retried once (1/2), P2 retried once (2/2), P3 tried once with no retry left, P4 succeeds
    expect(calls.map((c) => c.url)).toEqual([
      "https://p1.example.com/1",
      "https://p1.example.com/1",
      "https://p2.example.com/2",
      "https://p2.example.com/2",
      "https://p3.example.com/3",
      "https://p4.example.com/4",
    ]);
    expect(source.handle?.size).toBe(1_450_000_000);
  });

  test("throws unavailable when all proxy candidates fail", async () => {
    const { api } = makeMockApi({
      async http() {
        return {
          status: 200,
          url: "https://stremthru.example.com/static/not_cached.mp4",
          handle: { mediaType: "video/mp4", size: 150_000 },
        };
      },
    });

    const config = parseConfig(
      { config: { manifestUrl: MANIFEST_URL, retryErrorClip: "false" } },
      { encoding: mockEncoding },
    );
    const release = makeStoredDirectRelease([
      { url: "https://proxy1.example.com/p/1", headers: {}, addon: "P1", isHls: false },
      { url: "https://proxy2.example.com/p/2", headers: {}, addon: "P2", isHls: false },
    ]);

    try {
      await openReleaseStream(api, config, release, {});
      expect.unreachable("should throw unavailable");
    } catch (err) {
      expect((err as { code?: string }).code).toBe("unavailable");
    }
  });

  test("falls back automatically to Stremio endpoint when /api/v1/search returns 404", async () => {
    const { api, calls } = makeMockApi({
      async http(input) {
        if (input.url.includes("/api/v1/search")) {
          return { status: 404, body: "Not Found" };
        }
        if (input.url.includes("/stream/movie/tt0050976.json")) {
          return {
            status: 200,
            body: JSON.stringify({
              streams: [
                {
                  name: "TorBox 1080p",
                  url: "https://cdn.example.com/seventh-seal.mkv",
                  behaviorHints: {
                    filename: "The.Seventh.Seal.1957.1080p.BluRay.x264-GROUP.mkv",
                    videoSize: 8_500_000_000,
                  },
                },
              ],
            }),
          };
        }
        if (input.mode === "handle") {
          return {
            status: 200,
            url: "https://cdn.example.com/seventh-seal.mkv",
            handle: {
              mediaType: "video/x-matroska",
              size: 8_500_000_000,
              expiresAt: "2026-12-30T00:00:00Z",
            },
          };
        }
        return { status: 404, body: "" };
      },
    });

    const handlers = createHandlers(api);
    const ctx = { config: { manifestUrl: MANIFEST_URL }, deadline: "2026-12-30T00:00:00Z" };

    const page = await handlers.find(ctx, { text: "tt0050976" });
    expect(page.items).toHaveLength(1);
    expect(page.items[0].name).toBe("The.Seventh.Seal.1957.1080p.BluRay.x264-GROUP.mkv");
    expect(calls.some((c) => c.url.includes("/api/v1/search"))).toBe(true);
    expect(calls.some((c) => c.url.includes("/stream/movie/tt0050976.json"))).toBe(true);

    const resolved = await handlers.resolve(ctx, { optionId: page.items[0].id });
    expect(resolved.id).toBe(page.items[0].id);

    const streamed = await handlers.stream(ctx, { optionId: page.items[0].id });
    expect(streamed.origin).toBe("http");
    expect(streamed.handle?.size).toBe(8_500_000_000);

    // Subsequent searches skip /api/v1/search because unsupported status is cached in api.cache
    const searchCallsBefore = calls.filter((c) => c.url.includes("/api/v1/search")).length;
    await handlers.find(ctx, { text: "tt0050976" });
    const searchCallsAfter = calls.filter((c) => c.url.includes("/api/v1/search")).length;
    expect(searchCallsAfter).toBe(searchCallsBefore);
  });

  test("evicts stale cached URLs and refreshes from AIOStreams once when playback fails", async () => {
    let searchCount = 0;
    const { api, calls } = makeMockApi({
      async http(input) {
        if (input.url.includes("/api/v1/search")) {
          searchCount++;
          const streamUrl =
            searchCount === 1
              ? "https://proxy.example.com/expired-token"
              : "https://proxy.example.com/fresh-token";
          return {
            status: 200,
            body: JSON.stringify({
              success: true,
              data: {
                results: [
                  {
                    url: streamUrl,
                    filename: "Breaking.Bad.S01E01.1080p.BluRay.x265-GROUP.mkv",
                    size: 1_500_000_000,
                    cached: true,
                    addon: "Meteor",
                  },
                ],
              },
            }),
          };
        }
        if (input.url === "https://proxy.example.com/expired-token") {
          return { status: 410, body: "Gone" };
        }
        if (input.url === "https://proxy.example.com/fresh-token") {
          return {
            status: 200,
            url: "https://cdn.example.com/fresh.mkv",
            handle: {
              mediaType: "video/x-matroska",
              size: 1_500_000_000,
              expiresAt: "2026-12-30T00:00:00Z",
            },
          };
        }
        return { status: 404, body: "" };
      },
    });

    const handlers = createHandlers(api);
    const ctx = { config: { manifestUrl: MANIFEST_URL }, deadline: "2026-12-30T00:00:00Z" };

    const page = await handlers.find(ctx, { text: "tt0903747:1:1" });
    expect(page.items).toHaveLength(1);
    expect(searchCount).toBe(1);

    const source = await handlers.stream(ctx, { optionId: page.items[0].id });
    expect(searchCount).toBe(2);
    expect(source.origin).toBe("http");
    expect(source.handle?.size).toBe(1_500_000_000);
    expect(calls.filter((c) => c.mode === "handle").map((c) => c.url)).toEqual([
      "https://proxy.example.com/expired-token",
      "https://proxy.example.com/fresh-token",
    ]);
  });

  test("clears stale cache entry when forceRefresh returns 0 results", async () => {
    let searchCount = 0;
    const { api } = makeMockApi({
      async http(input) {
        if (input.url.includes("/api/v1/search")) {
          searchCount++;
          return {
            status: 200,
            body: JSON.stringify({
              success: true,
              data: {
                results:
                  searchCount === 1
                    ? [
                        {
                          url: "https://proxy.example.com/stale",
                          filename: "Movie.2024.1080p.WEB-DL.mkv",
                          size: 2_000_000_000,
                          cached: true,
                        },
                      ]
                    : [],
              },
            }),
          };
        }
        return { status: 410, body: "Gone" };
      },
    });

    const handlers = createHandlers(api);
    const ctx = { config: { manifestUrl: MANIFEST_URL } };
    const page = await handlers.find(ctx, { text: "tt0050976" });
    const optionId = page.items[0].id;

    // stream() fails on stale link, refreshes, gets 0 results, and overwrites cache with {}
    await expect(handlers.stream(ctx, { optionId })).rejects.toThrow(/410/);
    expect(searchCount).toBe(2);

    // Next resolve() must NOT return the old stale URL from cache
    await expect(handlers.resolve(ctx, { optionId })).rejects.toThrow(/expired/i);
    expect(searchCount).toBe(3);
  });

  test("isolates cached releases when manifestUrl changes because listKey is recomputed", async () => {
    let searchCount = 0;
    const { api } = makeMockApi({
      async http(input) {
        if (input.url.includes("/api/v1/search")) {
          searchCount++;
          return {
            status: 200,
            body: JSON.stringify({
              success: true,
              data: {
                results: [
                  {
                    url: `https://proxy.example.com/config-${searchCount}`,
                    filename: "Movie.2024.1080p.WEB-DL.mkv",
                    size: 2_000_000_000,
                    cached: true,
                  },
                ],
              },
            }),
          };
        }
        return { status: 404, body: "" };
      },
    });

    const handlers = createHandlers(api);
    const ctx1 = { config: { manifestUrl: MANIFEST_URL } };
    const ctx2 = {
      config: { manifestUrl: `https://aio.example.com/stremio/${UUID}/differentPayload999/manifest.json` },
    };

    const page = await handlers.find(ctx1, { text: "tt0050976" });
    expect(page.items[0].uri).toBe("https://proxy.example.com/config-1");

    // Resolving the same optionId under a different manifestUrl misses ctx1's cache and queries fresh
    const resolved = await handlers.resolve(ctx2, { optionId: page.items[0].id });
    expect(resolved.uri).toBe("https://proxy.example.com/config-2");
    expect(searchCount).toBe(2);
  });

  test("expires cache after CACHE_TTL_SECONDS and re-queries on recall", async () => {
    const realNow = Date.now;
    let now = 1_700_000_000_000;
    Date.now = () => now;
    try {
      let searchCount = 0;
      const { api } = makeMockApi({
        async http(input) {
          if (input.url.includes("/api/v1/search")) {
            searchCount++;
            return {
              status: 200,
              body: JSON.stringify({
                success: true,
                data: {
                  results: [
                    {
                      url: `https://proxy.example.com/v${searchCount}`,
                      filename: "Movie.2024.1080p.WEB-DL.mkv",
                      size: 2_000_000_000,
                      cached: true,
                    },
                  ],
                },
              }),
            };
          }
          return { status: 404, body: "" };
        },
      });

      const handlers = createHandlers(api);
      const ctx = { config: { manifestUrl: MANIFEST_URL } };
      const page = await handlers.find(ctx, { text: "tt0050976" });
      expect(searchCount).toBe(1);

      const beforeExpiry = await handlers.resolve(ctx, { optionId: page.items[0].id });
      expect(beforeExpiry.uri).toBe("https://proxy.example.com/v1");
      expect(searchCount).toBe(1);

      now += (CACHE_TTL_SECONDS + 1) * 1000;
      const afterExpiry = await handlers.resolve(ctx, { optionId: page.items[0].id });
      expect(afterExpiry.uri).toBe("https://proxy.example.com/v2");
      expect(searchCount).toBe(2);
    } finally {
      Date.now = realNow;
    }
  });

  test("detects HLS origin from handle mediaType and enforces HTTP status codes on handle calls", async () => {
    const config = parseConfig({ config: { manifestUrl: MANIFEST_URL } }, { encoding: mockEncoding });
    const release = makeStoredDirectRelease(
      [
        { url: "https://proxy1.example.com/stream/opaque-id", headers: {}, addon: "P1", isHls: false },
        { url: "https://proxy2.example.com/stream/hls-opaque", headers: {}, addon: "P2", isHls: false },
      ],
      undefined,
    );

    const { api } = makeMockApi({
      async http(input) {
        if (input.url.includes("proxy1")) {
          return { status: 502, handle: { mediaType: "video/mp4", size: 500_000 } };
        }
        return {
          status: 200,
          url: "https://cdn.example.com/live/playlist",
          handle: {
            mediaType: "application/vnd.apple.mpegurl",
            size: 4096,
            expiresAt: "2026-12-30T00:00:00Z",
          },
        };
      },
    });

    const source = await openReleaseStream(api, config, release, {});
    expect(source.origin).toBe("hls");

    const { api: rateApi } = makeMockApi({
      async http() {
        return { status: 429, headers: { "Retry-After": "42" } };
      },
    });
    try {
      await openReleaseStream(rateApi, config, release, {});
      expect.unreachable("should throw rate-limited");
    } catch (err) {
      expect((err as { code?: string }).code).toBe("rate-limited");
      expect((err as { retry_after?: number }).retry_after).toBe(42);
    }
  });

  test("handles empty resolve/stream inputs, torrent fallbacks, and auth/rate errors cleanly", async () => {
    const { api } = makeMockApi({
      async http() {
        return { status: 401, body: "Unauthorized" };
      },
    });
    const handlers = createHandlers(api);
    const ctx = { config: { manifestUrl: MANIFEST_URL } };

    const emptyResolve = await handlers.resolve(ctx, {});
    expect(emptyResolve.availability).toBe("unavailable");
    expect(emptyResolve.eligible).toBe(false);

    const emptyStream = await handlers.stream(ctx, {});
    expect(emptyStream.id).toBe("aio-empty");

    const hash = "0123456789abcdef0123456789abcdef01234567";
    const resolvedTorrent = await handlers.resolve(ctx, { infoHash: hash });
    expect(resolvedTorrent.kind).toBe("torrent");
    expect(resolvedTorrent.magnet).toContain(`xt=urn:btih:${hash}`);

    const streamedTorrent = await handlers.stream(ctx, { infoHash: hash });
    expect(streamedTorrent.origin).toBe("torrent");
    expect(streamedTorrent.torrent?.magnet).toContain(`xt=urn:btih:${hash}`);

    try {
      await handlers.find(ctx, { text: "tt0050976" });
      expect.unreachable("should throw needs-auth");
    } catch (err) {
      expect((err as { code?: string }).code).toBe("needs-auth");
    }
  });

  test("recalls stream and resolve after cache expiry when TorBox library strips infoHash", async () => {
    const realNow = Date.now;
    let now = 1_700_000_000_000;
    Date.now = () => now;
    try {
      expect(CACHE_TTL_SECONDS).toBeGreaterThanOrEqual(4 * 60 * 60);
      expect(IDENTITY_CACHE_TTL_SECONDS).toBeGreaterThan(CACHE_TTL_SECONDS);

      let searchCount = 0;
      const filename = "[SubsPlease] Black Clover - 171 (1080p) [9A8B7C6D].mkv";
      const infoHash = "abcdef1234567890abcdef1234567890abcdef12";

      const { api } = makeMockApi({
        async http(input) {
          if (input.url.includes("/api/v1/search")) {
            searchCount++;
            const isLibraryNow = searchCount > 1;
            return {
              status: 200,
              body: JSON.stringify({
                success: true,
                data: {
                  results: [
                    {
                      url: isLibraryNow
                        ? "https://meteor.example.com/library-v2"
                        : "https://meteor.example.com/torrent-v1",
                      filename,
                      size: 1_450_000_000,
                      cached: true,
                      library: isLibraryNow,
                      infoHash: isLibraryNow ? null : infoHash,
                      fileIdx: isLibraryNow ? null : 0,
                      addon: "Meteor",
                    },
                  ],
                },
              }),
            };
          }
          if (input.mode === "handle") {
            return {
              status: 200,
              url: input.url,
              handle: {
                url: input.url,
                mediaType: "video/x-matroska",
                size: 1_450_000_000,
                expiresAt: "2026-12-30T00:00:00Z",
              },
            };
          }
          return { status: 404, body: "" };
        },
      });

      const handlers = createHandlers(api);
      const ctx = { config: { manifestUrl: MANIFEST_URL }, deadline: "2026-12-30T00:00:00Z" };

      const page = await handlers.find(ctx, { text: "anilist:195604:6" });
      expect(page.items).toHaveLength(1);
      const optionId = page.items[0].id;

      // Mid-episode (20 minutes in): still hits links cache without re-querying AIOStreams
      now += 20 * 60 * 1000;
      const midStream = await handlers.stream(ctx, { optionId });
      expect(midStream.handle?.url).toBe("https://meteor.example.com/torrent-v1");
      expect(searchCount).toBe(1);

      // After CACHE_TTL_SECONDS: re-queries AIOStreams, which now returns library: true / infoHash: null
      now += (CACHE_TTL_SECONDS + 1) * 1000;
      const resolved = await handlers.resolve(ctx, { optionId });
      expect(resolved.uri).toBe("https://meteor.example.com/library-v2");
      expect(searchCount).toBe(2);

      const refreshedStream = await handlers.stream(ctx, { optionId });
      expect(refreshedStream.handle?.url).toBe("https://meteor.example.com/library-v2");
      expect(searchCount).toBe(2);
    } finally {
      Date.now = realNow;
    }
  });

  test("recalls stream on forceRefresh when cached proxy URL fails and AIOStreams switches infoHash -> library: true", async () => {
    let searchCount = 0;
    const filename = "[SubsPlease] Black Clover - 171 (1080p) [9A8B7C6D].mkv";

    const { api, calls } = makeMockApi({
      async http(input) {
        if (input.url.includes("/api/v1/search")) {
          searchCount++;
          const isLibraryNow = searchCount > 1;
          return {
            status: 200,
            body: JSON.stringify({
              success: true,
              data: {
                results: [
                  {
                    url: isLibraryNow
                      ? "https://meteor.example.com/library-fresh"
                      : "https://meteor.example.com/torrent-expired",
                    filename,
                    size: 1_450_000_000,
                    cached: true,
                    library: isLibraryNow,
                    infoHash: isLibraryNow
                      ? null
                      : "abcdef1234567890abcdef1234567890abcdef12",
                    fileIdx: isLibraryNow ? null : 0,
                    addon: "Meteor",
                  },
                ],
              },
            }),
          };
        }
        if (input.url === "https://meteor.example.com/torrent-expired") {
          return { status: 410, body: "Gone" };
        }
        if (input.url === "https://meteor.example.com/library-fresh") {
          return {
            status: 200,
            url: "https://cdn.torbox.app/dl/fresh.mkv",
            handle: {
              mediaType: "video/x-matroska",
              size: 1_450_000_000,
              expiresAt: "2026-12-30T00:00:00Z",
            },
          };
        }
        return { status: 404, body: "" };
      },
    });

    const handlers = createHandlers(api);
    const ctx = { config: { manifestUrl: MANIFEST_URL }, deadline: "2026-12-30T00:00:00Z" };

    const page = await handlers.find(ctx, { text: "anilist:195604:6" });
    const optionId = page.items[0].id;

    const source = await handlers.stream(ctx, { optionId });
    expect(searchCount).toBe(2);
    expect(source.handle?.size).toBe(1_450_000_000);
    expect(calls.filter((c) => c.mode === "handle").map((c) => c.url)).toEqual([
      "https://meteor.example.com/torrent-expired",
      "https://meteor.example.com/library-fresh",
    ]);

    // Subsequent refresh uses updated cache entry without re-querying
    const nextSource = await handlers.stream(ctx, { optionId });
    expect(searchCount).toBe(2);
    expect(nextSource.handle?.size).toBe(1_450_000_000);
  });

  test("recalls release in the reverse transition (initially infoHash: null, later infoHash populated)", async () => {
    const realNow = Date.now;
    let now = 1_700_000_000_000;
    Date.now = () => now;
    try {
      let searchCount = 0;
      const filename = "[SubsPlease] Black Clover - 171 (1080p) [9A8B7C6D].mkv";

      const { api } = makeMockApi({
        async http(input) {
          if (input.url.includes("/api/v1/search")) {
            searchCount++;
            const hasHashNow = searchCount > 1;
            return {
              status: 200,
              body: JSON.stringify({
                success: true,
                data: {
                  results: [
                    {
                      url: hasHashNow
                        ? "https://meteor.example.com/torrent-v2"
                        : "https://meteor.example.com/library-v1",
                      filename,
                      size: 1_450_000_000,
                      cached: true,
                      library: !hasHashNow,
                      infoHash: hasHashNow
                        ? "abcdef1234567890abcdef1234567890abcdef12"
                        : null,
                      fileIdx: hasHashNow ? 0 : null,
                      addon: "Meteor",
                    },
                  ],
                },
              }),
            };
          }
          if (input.mode === "handle") {
            return {
              status: 200,
              url: input.url,
              handle: {
                url: input.url,
                mediaType: "video/x-matroska",
                size: 1_450_000_000,
                expiresAt: "2026-12-30T00:00:00Z",
              },
            };
          }
          return { status: 404, body: "" };
        },
      });

      const handlers = createHandlers(api);
      const ctx = { config: { manifestUrl: MANIFEST_URL }, deadline: "2026-12-30T00:00:00Z" };

      const page = await handlers.find(ctx, { text: "anilist:195604:6" });
      const optionId = page.items[0].id;

      now += (CACHE_TTL_SECONDS + 1) * 1000;
      const resolved = await handlers.resolve(ctx, { optionId });
      expect(resolved.uri).toBe("https://meteor.example.com/torrent-v2");

      const source = await handlers.stream(ctx, { optionId });
      expect(source.handle?.url).toBe("https://meteor.example.com/torrent-v2");
      expect(searchCount).toBe(2);
    } finally {
      Date.now = realNow;
    }
  });

  test("falls back to longer-lived identity cache when primary key shifts (e.g. size drifts within 1 KiB) and aliases subsequent lookups", async () => {
    const realNow = Date.now;
    let now = 1_700_000_000_000;
    Date.now = () => now;
    try {
      let searchCount = 0;
      const filename = "[SubsPlease] Black Clover - 171 (1080p) [9A8B7C6D].mkv";

      const { api } = makeMockApi({
        async http(input) {
          if (input.url.includes("/api/v1/search")) {
            searchCount++;
            return {
              status: 200,
              body: JSON.stringify({
                success: true,
                data: {
                  results:
                    searchCount === 1
                      ? [
                          {
                            url: "https://meteor.example.com/v1",
                            filename,
                            size: 1_450_000_000,
                            cached: true,
                            infoHash: "abcdef1234567890abcdef1234567890abcdef12",
                            fileIdx: 0,
                          },
                        ]
                      : [
                          {
                            url: "https://meteor.example.com/unrelated",
                            filename,
                            size: 1_460_000_000,
                            cached: true,
                            infoHash: null,
                          },
                          {
                            url: "https://meteor.example.com/v2-drifted-size",
                            filename,
                            size: 1_450_000_512,
                            cached: true,
                            library: true,
                            infoHash: null,
                          },
                        ],
                },
              }),
            };
          }
          if (input.mode === "handle") {
            return {
              status: 200,
              url: input.url,
              handle: {
                url: input.url,
                mediaType: "video/x-matroska",
                size: 1_450_000_512,
                expiresAt: "2026-12-30T00:00:00Z",
              },
            };
          }
          return { status: 404, body: "" };
        },
      });

      const handlers = createHandlers(api);
      const ctx = { config: { manifestUrl: MANIFEST_URL }, deadline: "2026-12-30T00:00:00Z" };

      const page = await handlers.find(ctx, { text: "anilist:195604:6" });
      const optionId = page.items[0].id;

      // Expire links cache while 24h identity cache remains valid
      now += (CACHE_TTL_SECONDS + 1) * 1000;
      const source = await handlers.stream(ctx, { optionId });
      expect(searchCount).toBe(2);
      expect(source.handle?.url).toBe("https://meteor.example.com/v2-drifted-size");

      // Alias was written to links cache, so next handle refresh hits cache directly
      const followUp = await handlers.stream(ctx, { optionId });
      expect(searchCount).toBe(2);
      expect(followUp.handle?.url).toBe("https://meteor.example.com/v2-drifted-size");
    } finally {
      Date.now = realNow;
    }
  });

  test("preserves backwards compatibility with legacy ih:<infoHash>:<fileIdx> optionIds on cold cache and forceRefresh", async () => {
    const filename = "[SubsPlease] Black Clover - 171 (1080p) [9A8B7C6D].mkv";
    const infoHash = "abcdef1234567890abcdef1234567890abcdef12";
    const target = { type: "anime" as const, id: "anilist:195604:6" };
    const legacyKey = fingerprint(`ih:${infoHash}:0`);
    const legacyOptionId = encodeOptionId("direct", legacyKey, target);

    // 1. Cold cache: legacy optionId still recalls when AIOStreams returns that infoHash
    const { api: coldApi } = makeMockApi({
      async http(input) {
        if (input.url.includes("/api/v1/search")) {
          return {
            status: 200,
            body: JSON.stringify({
              success: true,
              data: {
                results: [
                  {
                    url: "https://meteor.example.com/from-legacy",
                    filename,
                    size: 1_450_000_000,
                    cached: true,
                    infoHash,
                    fileIdx: 0,
                  },
                ],
              },
            }),
          };
        }
        if (input.mode === "handle") {
          return {
            status: 200,
            url: input.url,
            handle: {
              url: input.url,
              mediaType: "video/x-matroska",
              size: 1_450_000_000,
              expiresAt: "2026-12-30T00:00:00Z",
            },
          };
        }
        return { status: 404, body: "" };
      },
    });
    const coldHandlers = createHandlers(coldApi);
    const ctx = { config: { manifestUrl: MANIFEST_URL }, deadline: "2026-12-30T00:00:00Z" };

    const coldResolved = await coldHandlers.resolve(ctx, { optionId: legacyOptionId });
    expect(coldResolved.uri).toBe("https://meteor.example.com/from-legacy");

    const coldStream = await coldHandlers.stream(ctx, { optionId: legacyOptionId });
    expect(coldStream.handle?.url).toBe("https://meteor.example.com/from-legacy");

    // 2. Warm legacy cache entry fails with 410, forceRefresh returns library: true / infoHash: null
    const { api: warmApi } = makeMockApi({
      async http(input) {
        if (input.url.includes("/api/v1/search")) {
          return {
            status: 200,
            body: JSON.stringify({
              success: true,
              data: {
                results: [
                  {
                    url: "https://meteor.example.com/library-rescued",
                    filename,
                    size: 1_450_000_000,
                    cached: true,
                    library: true,
                    infoHash: null,
                  },
                ],
              },
            }),
          };
        }
        if (input.url === "https://meteor.example.com/legacy-stale") {
          return { status: 410, body: "Gone" };
        }
        if (input.url === "https://meteor.example.com/library-rescued") {
          return {
            status: 200,
            url: input.url,
            handle: {
              url: input.url,
              mediaType: "video/x-matroska",
              size: 1_450_000_000,
              expiresAt: "2026-12-30T00:00:00Z",
            },
          };
        }
        return { status: 404, body: "" };
      },
    });
    const config = parseConfig(ctx, { encoding: mockEncoding });
    await rememberReleases(warmApi, listKeyOf(config, target), [
      {
        key: legacyKey,
        expectedSize: 1_450_000_000,
        candidates: [
          {
            url: "https://meteor.example.com/legacy-stale",
            headers: {},
            addon: "Meteor",
            isHls: false,
          },
        ],
        option: {
          id: legacyOptionId,
          name: filename,
          kind: "direct",
          uri: "https://meteor.example.com/legacy-stale",
          files: [{ id: "0", name: filename, size: 1_450_000_000, itemIds: [] }],
          facts: [],
          availability: "ready",
          eligible: true,
          reasons: [],
          confirmed: true,
        },
      },
    ]);

    const warmHandlers = createHandlers(warmApi);
    const rescued = await warmHandlers.stream(ctx, { optionId: legacyOptionId });
    expect(rescued.handle?.url).toBe("https://meteor.example.com/library-rescued");
  });

  test("does not falsely match a release with the same filename when size differs by more than 1 KiB", async () => {
    const realNow = Date.now;
    let now = 1_700_000_000_000;
    Date.now = () => now;
    try {
      let searchCount = 0;
      const filename = "Episode.01.1080p.mkv";

      const { api } = makeMockApi({
        async http(input) {
          if (input.url.includes("/api/v1/search")) {
            searchCount++;
            return {
              status: 200,
              body: JSON.stringify({
                success: true,
                data: {
                  results: [
                    {
                      url: `https://meteor.example.com/v${searchCount}`,
                      filename,
                      size: searchCount === 1 ? 1_450_000_000 : 1_450_002_048,
                      cached: true,
                      infoHash: null,
                    },
                  ],
                },
              }),
            };
          }
          return { status: 404, body: "" };
        },
      });

      const handlers = createHandlers(api);
      const ctx = { config: { manifestUrl: MANIFEST_URL } };
      const page = await handlers.find(ctx, { text: "anilist:195604:6" });

      now += (CACHE_TTL_SECONDS + 1) * 1000;
      await expect(handlers.resolve(ctx, { optionId: page.items[0].id })).rejects.toThrow(
        /expired/i,
      );
      expect(searchCount).toBe(2);
    } finally {
      Date.now = realNow;
    }
  });
});
