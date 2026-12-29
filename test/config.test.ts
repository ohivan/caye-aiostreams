import { describe, expect, test } from "bun:test";
import { isHttpUrl, parseConfig, redactSecrets } from "../src/config";
import { mockEncoding } from "./helpers";

const SAMPLE_UUID = "12345678-1234-4abc-9def-1234567890ab";
const SAMPLE_ENC = "eyJlbmNyeXB0ZWQiOiJzdXBlcnNlY3JldHRva2VuIn0=";
const apiWithEncoding = { encoding: mockEncoding };

describe("config & credential parsing", () => {
  test("extracts origin, stremioBase, and Basic Auth from /stremio/<uuid>/<encrypted>/manifest.json", () => {
    const cfg = parseConfig(
      {
        config: {
          manifestUrl: `https://aiostreams.example.com/stremio/${SAMPLE_UUID}/${SAMPLE_ENC}/manifest.json`,
        },
      },
      apiWithEncoding,
    );

    expect(cfg.origin).toBe("https://aiostreams.example.com");
    expect(cfg.apiBase).toBe("https://aiostreams.example.com");
    expect(cfg.stremioBase).toBe(
      `https://aiostreams.example.com/stremio/${SAMPLE_UUID}/${SAMPLE_ENC}`,
    );
    expect(cfg.searchAuth).toBe(
      `Basic ${Buffer.from(`${SAMPLE_UUID}:${SAMPLE_ENC}`).toString("base64")}`,
    );
    expect(cfg.cachedOnly).toBe(false);
    expect(cfg.preferAnimeIds).toBe(true);
    expect(cfg.retryErrorClip).toBe(true);
  });

  test("supports root /<uuid>/<encrypted>/manifest.json without /stremio prefix", () => {
    const cfg = parseConfig(
      {
        config: {
          manifestUrl: `https://aio.example.org/${SAMPLE_UUID}/${SAMPLE_ENC}/manifest.json`,
          cachedOnly: "true",
          preferAnimeIds: "false",
          retryErrorClip: "false",
        },
      },
      apiWithEncoding,
    );

    expect(cfg.searchAuth).toBe(
      `Basic ${Buffer.from(`${SAMPLE_UUID}:${SAMPLE_ENC}`).toString("base64")}`,
    );
    expect(cfg.cachedOnly).toBe(true);
    expect(cfg.preferAnimeIds).toBe(false);
    expect(cfg.retryErrorClip).toBe(false);
  });

  test("omits searchAuth when URL has no credentials or encoding is unavailable", () => {
    const noCreds = parseConfig(
      { config: { manifestUrl: "https://addon.example.com/custom/manifest.json" } },
      apiWithEncoding,
    );
    expect(noCreds.searchAuth).toBeUndefined();
    expect(noCreds.stremioBase).toBe("https://addon.example.com/custom");

    const noEncoding = parseConfig(
      {
        config: {
          manifestUrl: `https://aio.example.com/stremio/${SAMPLE_UUID}/${SAMPLE_ENC}/manifest.json`,
        },
      },
      {},
    );
    expect(noEncoding.searchAuth).toBeUndefined();
    expect(noEncoding.secretTokens).toContain(SAMPLE_UUID);
    expect(noEncoding.secretTokens).toContain(SAMPLE_ENC);
  });

  test("preserves reverse-proxy subpath in apiBase for both /stremio and root credential paths", () => {
    const withStremio = parseConfig(
      {
        config: {
          manifestUrl: `https://media.example.com/aiostreams/stremio/${SAMPLE_UUID}/${SAMPLE_ENC}/manifest.json`,
        },
      },
      apiWithEncoding,
    );
    expect(withStremio.origin).toBe("https://media.example.com");
    expect(withStremio.apiBase).toBe("https://media.example.com/aiostreams");
    expect(withStremio.stremioBase).toBe(
      `https://media.example.com/aiostreams/stremio/${SAMPLE_UUID}/${SAMPLE_ENC}`,
    );
    expect(withStremio.searchAuth).toBe(
      `Basic ${Buffer.from(`${SAMPLE_UUID}:${SAMPLE_ENC}`).toString("base64")}`,
    );

    const withoutStremio = parseConfig(
      {
        config: {
          manifestUrl: `https://media.example.com/aio/${SAMPLE_UUID}/${SAMPLE_ENC}/manifest.json`,
        },
      },
      apiWithEncoding,
    );
    expect(withoutStremio.apiBase).toBe("https://media.example.com/aio");
    expect(withoutStremio.searchAuth).toBe(withStremio.searchAuth);
  });

  test("accepts any valid http:// or https:// URL and rejects non-HTTP(S) schemes", () => {
    const validUrls = [
      `https://aio.example.com/stremio/${SAMPLE_UUID}/${SAMPLE_ENC}/manifest.json`,
      `http://127.0.0.1:3000/stremio/${SAMPLE_UUID}/${SAMPLE_ENC}/manifest.json`,
      `http://aiostreams:3000/stremio/${SAMPLE_UUID}/${SAMPLE_ENC}/manifest.json`,
      `http://aio.internal.example.com:3000/stremio/${SAMPLE_UUID}/${SAMPLE_ENC}/manifest.json`,
    ];

    for (const manifestUrl of validUrls) {
      const parsed = parseConfig({ config: { manifestUrl } }, apiWithEncoding);
      expect(isHttpUrl(parsed.manifestUrl)).toBe(true);
    }

    expect(isHttpUrl("ftp://example.com/file")).toBe(false);
    expect(isHttpUrl("not a url")).toBe(false);

    for (const badUrl of ["", "ftp://example.com/manifest.json", "javascript:alert(1)"]) {
      expect(() => parseConfig({ config: { manifestUrl: badUrl } }, apiWithEncoding)).toThrow();
    }
  });

  test("redacts Basic Auth headers, tokens, root credential paths, and manifest URLs", () => {
    const url = `https://aio.example.com/stremio/${SAMPLE_UUID}/${SAMPLE_ENC}/manifest.json`;
    const cfg = parseConfig({ config: { manifestUrl: url } }, apiWithEncoding);

    const leaked = `GET ${url} failed with Authorization: ${cfg.searchAuth} token=${SAMPLE_ENC}`;
    const safe = redactSecrets(leaked, cfg);

    expect(safe).not.toContain(SAMPLE_UUID);
    expect(safe).not.toContain(SAMPLE_ENC);
    expect(safe).not.toContain(cfg.searchAuth!);
    expect(safe).toContain("[REDACTED");

    const rootLeaked = `GET https://aio.example.com/${SAMPLE_UUID}/anotherSecretToken/manifest.json`;
    const rootSafe = redactSecrets(rootLeaked);
    expect(rootSafe).not.toContain(SAMPLE_UUID);
    expect(rootSafe).not.toContain("anotherSecretToken");
  });
});
