import { fetchSearchApi, fetchStremioFallback } from "./aiostreams";
import { fingerprint, isHttpUrl, redactSecrets, type ParsedConfig } from "./config";
import { failure, limited } from "./errors";
import {
  buildReleasesAndOptions,
  decodeOptionId,
  isGenericFilename,
  normalizeFilenameKey,
  SIZE_TOLERANCE_BYTES,
} from "./options";
import type {
  API,
  Context,
  HTTPResponse,
  LookupTarget,
  NormalizedStream,
  ReleaseIdentity,
  Source,
  StoredRelease,
  StreamCandidate,
} from "./types";

export const CACHE_TTL_SECONDS = 4 * 60 * 60;
export const IDENTITY_CACHE_TTL_SECONDS = 24 * 60 * 60;
export const SEARCH_UNSUPPORTED_TTL_SECONDS = 30 * 60;
const MAX_ERROR_CLIP_RETRIES = 2;
const MAX_CACHED_IDENTITIES = 200;

const TEN_MIB = 10 * 1024 * 1024;
const FIVE_TWELVE_KIB = 512 * 1024;
const HUNDRED_KIB = 100 * 1024;

const STATIC_STORE_PATH_RE = /\/v0\/store\/_\/static\//i;
const STATIC_ERROR_MP4_RE =
  /\/static\/(?:download_failed|not_cached|store_limit_exceeded|error|unavailable|no_matching_file)[^/]*\.mp4/i;

export function listKeyOf(
  config: Pick<ParsedConfig, "origin" | "stremioBase">,
  target: Pick<LookupTarget, "type" | "id">,
): string {
  return fingerprint(`${config.origin}|${config.stremioBase}|${target.type}|${target.id}`);
}

function cacheKeyOf(listKey: string): string {
  return `aiostreams:v2:links:${listKey}`;
}

function identityCacheKeyOf(listKey: string): string {
  return `aiostreams:v2:identities:${listKey}`;
}

function searchUnsupportedKeyOf(apiBase: string): string {
  return `aiostreams:search-unsupported:${fingerprint(apiBase)}`;
}

function identityFromRelease(release: StoredRelease, key = release.key): ReleaseIdentity {
  const size = release.expectedSize ?? release.option.size;
  return {
    key,
    filename: release.option.name,
    ...(size !== undefined ? { size } : {}),
    ...(release.infoHash ? { infoHash: release.infoHash.toLowerCase() } : {}),
    ...(release.fileIdx !== undefined ? { fileIdx: release.fileIdx } : {}),
  };
}

function mergeIdentity(
  prev: ReleaseIdentity | undefined,
  next: ReleaseIdentity,
): ReleaseIdentity {
  if (!prev) return next;
  const sameName = normalizeFilenameKey(prev.filename) === normalizeFilenameKey(next.filename);
  const sameHash = Boolean(
    prev.infoHash && next.infoHash && prev.infoHash.toLowerCase() === next.infoHash.toLowerCase(),
  );
  if (!sameName && !sameHash) return next;

  const infoHash = next.infoHash ?? prev.infoHash;
  const fileIdx =
    next.fileIdx !== undefined
      ? next.fileIdx
      : !next.infoHash || next.infoHash.toLowerCase() === prev.infoHash?.toLowerCase()
        ? prev.fileIdx
        : undefined;
  const size = next.size ?? prev.size;

  return {
    key: next.key,
    filename: next.filename,
    ...(size !== undefined ? { size } : {}),
    ...(infoHash ? { infoHash: infoHash.toLowerCase() } : {}),
    ...(fileIdx !== undefined ? { fileIdx } : {}),
  };
}

async function readIdentityMap(
  api: API,
  listKey: string,
): Promise<Record<string, ReleaseIdentity>> {
  try {
    const value = await api.cache.get({ key: identityCacheKeyOf(listKey) });
    if (value?.kind !== "text") return {};
    const parsed = JSON.parse(value.text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
    return parsed as Record<string, ReleaseIdentity>;
  } catch {
    return {};
  }
}

async function readCachedIdentity(
  api: API,
  listKey: string,
  key: string,
): Promise<ReleaseIdentity | undefined> {
  const map = await readIdentityMap(api, listKey);
  return map[key];
}

async function rememberIdentities(
  api: API,
  listKey: string,
  releases: StoredRelease[],
  aliases?: Record<string, StoredRelease>,
  preservedIdentity?: ReleaseIdentity,
): Promise<void> {
  const map = await readIdentityMap(api, listKey);

  if (preservedIdentity) {
    map[preservedIdentity.key] = mergeIdentity(map[preservedIdentity.key], preservedIdentity);
  }

  const upsert = (key: string, release: StoredRelease) => {
    const merged = mergeIdentity(map[key], identityFromRelease(release, key));
    delete map[key];
    map[key] = merged;
  };

  for (const r of releases) {
    upsert(r.key, r);
  }
  if (aliases) {
    for (const [aliasKey, release] of Object.entries(aliases)) {
      upsert(aliasKey, release);
    }
  }

  const keys = Object.keys(map);
  if (keys.length > MAX_CACHED_IDENTITIES) {
    const trimCount = keys.length - MAX_CACHED_IDENTITIES;
    for (let i = 0; i < trimCount; i++) {
      delete map[keys[i]];
    }
  }

  try {
    await api.cache.set({
      key: identityCacheKeyOf(listKey),
      ttlSeconds: IDENTITY_CACHE_TTL_SECONDS,
      value: { kind: "text", text: JSON.stringify(map) },
    });
  } catch {}
}

async function isSearchApiUnsupported(api: API, apiBase: string): Promise<boolean> {
  try {
    const cached = await api.cache.get({ key: searchUnsupportedKeyOf(apiBase) });
    return cached?.kind === "boolean" && cached.boolean === true;
  } catch {
    return false;
  }
}

async function markSearchApiUnsupported(api: API, apiBase: string): Promise<void> {
  try {
    await api.cache.set({
      key: searchUnsupportedKeyOf(apiBase),
      ttlSeconds: SEARCH_UNSUPPORTED_TTL_SECONDS,
      value: { kind: "boolean", boolean: true },
    });
  } catch {}
}

export async function rememberReleases(
  api: API,
  listKey: string,
  releases: StoredRelease[],
  aliases?: Record<string, StoredRelease>,
  preservedIdentity?: ReleaseIdentity,
): Promise<void> {
  const map: Record<string, StoredRelease> = {};
  for (const r of releases) {
    map[r.key] = r;
  }
  if (aliases) {
    for (const [aliasKey, release] of Object.entries(aliases)) {
      map[aliasKey] = release;
    }
  }

  try {
    await api.cache.set({
      key: cacheKeyOf(listKey),
      ttlSeconds: CACHE_TTL_SECONDS,
      value: { kind: "text", text: JSON.stringify(map) },
    });
  } catch (err) {
    try {
      await api.log(`aiostreams: failed to cache ${releases.length} releases: ${String(err)}`);
    } catch {}
  }

  if (releases.length > 0 || (aliases && Object.keys(aliases).length > 0)) {
    await rememberIdentities(api, listKey, releases, aliases, preservedIdentity);
  }
}

async function readCachedRelease(
  api: API,
  listKey: string,
  key: string,
): Promise<StoredRelease | undefined> {
  try {
    const value = await api.cache.get({ key: cacheKeyOf(listKey) });
    if (value?.kind !== "text") return undefined;
    const parsed = JSON.parse(value.text) as Record<string, StoredRelease | undefined>;
    return parsed[key];
  } catch {
    return undefined;
  }
}

export async function fetchTargetStreams(
  api: API,
  config: ParsedConfig,
  target: LookupTarget,
): Promise<{ streams: NormalizedStream[]; via: "search-api" | "stremio" }> {
  if (config.searchAuth && !(await isSearchApiUnsupported(api, config.apiBase))) {
    const searchOutcome = await fetchSearchApi(api, config, target);
    if (searchOutcome.supported) {
      return { streams: searchOutcome.streams, via: "search-api" };
    }
    await markSearchApiUnsupported(api, config.apiBase);
  }
  const fallbackStreams = await fetchStremioFallback(api, config, target);
  return { streams: fallbackStreams, via: "stremio" };
}

export type RecalledRelease = {
  release: StoredRelease;
  fromCache: boolean;
};

function sizesCompatible(a: number | undefined, b: number | undefined): boolean {
  return a === undefined || b === undefined || Math.abs(a - b) <= SIZE_TOLERANCE_BYTES;
}

function hashesCompatible(
  hashA: string | undefined,
  fileIdxA: number | undefined,
  hashB: string | undefined,
  fileIdxB: number | undefined,
): boolean {
  if (!hashA || !hashB) return true;
  if (hashA !== hashB) return false;
  return fileIdxA === undefined || fileIdxB === undefined || fileIdxA === fileIdxB;
}

function findByInfoHash(
  releases: StoredRelease[],
  identity: ReleaseIdentity,
): StoredRelease | undefined {
  if (!identity.infoHash) return undefined;
  const targetHash = identity.infoHash.toLowerCase();
  const matches = releases.filter(
    (r) =>
      r.infoHash?.toLowerCase() === targetHash &&
      (identity.fileIdx === undefined ||
        r.fileIdx === undefined ||
        r.fileIdx === identity.fileIdx),
  );
  if (matches.length === 0) return undefined;
  if (matches.length === 1) return matches[0];

  const exactIdx =
    identity.fileIdx !== undefined
      ? matches.filter((r) => r.fileIdx === identity.fileIdx)
      : matches;
  const pool = exactIdx.length > 0 ? exactIdx : matches;
  const targetName = normalizeFilenameKey(identity.filename);
  return (
    pool.find(
      (r) =>
        normalizeFilenameKey(r.option.name) === targetName &&
        sizesCompatible(identity.size, r.expectedSize),
    ) ?? pool[0]
  );
}

function findByFilenameAndSize(
  releases: StoredRelease[],
  identity: ReleaseIdentity,
): StoredRelease | undefined {
  const targetName = normalizeFilenameKey(identity.filename);
  if (isGenericFilename(targetName)) return undefined;

  const matches = releases.filter((r) => {
    if (normalizeFilenameKey(r.option.name) !== targetName) return false;
    if (
      !hashesCompatible(
        identity.infoHash?.toLowerCase(),
        identity.fileIdx,
        r.infoHash?.toLowerCase(),
        r.fileIdx,
      )
    ) {
      return false;
    }
    return sizesCompatible(identity.size, r.expectedSize);
  });

  if (matches.length === 0) return undefined;
  if (matches.length === 1) return matches[0];

  if (identity.size !== undefined) {
    let best = matches[0];
    let bestDelta =
      best.expectedSize !== undefined
        ? Math.abs(best.expectedSize - identity.size)
        : Number.POSITIVE_INFINITY;
    for (let i = 1; i < matches.length; i++) {
      const candidate = matches[i];
      const delta =
        candidate.expectedSize !== undefined
          ? Math.abs(candidate.expectedSize - identity.size)
          : Number.POSITIVE_INFINITY;
      if (delta < bestDelta) {
        best = candidate;
        bestDelta = delta;
      }
    }
    return best;
  }

  return matches[0];
}

function findByLegacyKey(
  releases: StoredRelease[],
  decodedKey: string,
): StoredRelease | undefined {
  // Pre-upgrade keys were hashed from ih:<infoHash>:<fileIdx|x>
  for (const r of releases) {
    if (!r.infoHash) continue;
    const hash = r.infoHash.toLowerCase();
    if (fingerprint(`ih:${hash}:${r.fileIdx ?? "x"}`) === decodedKey) return r;
    if (r.fileIdx !== undefined && fingerprint(`ih:${hash}:x`) === decodedKey) return r;
  }

  // Fallback for releases whose size was omitted initially (fn:<normName>:x) and populated on refresh
  const nameMatches = releases.filter((r) => {
    const normName = normalizeFilenameKey(r.option.name);
    if (isGenericFilename(normName)) return false;
    return fingerprint(`fn:${normName}:x`) === decodedKey;
  });
  if (nameMatches.length === 1) return nameMatches[0];
  return undefined;
}

export function findMatchingRelease(
  releases: StoredRelease[],
  decodedKey: string,
  knownIdentity?: ReleaseIdentity,
): StoredRelease | undefined {
  const exact = releases.find((r) => r.key === decodedKey);
  if (exact) {
    if (
      knownIdentity?.infoHash &&
      exact.infoHash &&
      exact.infoHash.toLowerCase() !== knownIdentity.infoHash.toLowerCase()
    ) {
      const byHash = findByInfoHash(releases, knownIdentity);
      if (byHash) return byHash;
    }
    return exact;
  }

  if (knownIdentity) {
    const byHash = findByInfoHash(releases, knownIdentity);
    if (byHash) return byHash;

    const byNameAndSize = findByFilenameAndSize(releases, knownIdentity);
    if (byNameAndSize) return byNameAndSize;
  }

  return findByLegacyKey(releases, decodedKey);
}

export async function recallRelease(
  api: API,
  config: ParsedConfig,
  optionId: string | undefined,
  opts?: { forceRefresh?: boolean },
): Promise<RecalledRelease | undefined> {
  if (!optionId) return undefined;
  const decoded = decodeOptionId(optionId);
  if (!decoded) return undefined;

  const target: LookupTarget = {
    type: decoded.targetType,
    id: decoded.targetId,
    source: "recall",
  };
  const listKey = listKeyOf(config, target);

  const cachedRelease = await readCachedRelease(api, listKey, decoded.key);
  if (!opts?.forceRefresh && cachedRelease) {
    return { release: cachedRelease, fromCache: true };
  }

  // Retain previously known release identity (from links cache or longer-lived identity cache)
  // before overwriting the links cache on refresh.
  const cachedIdentity = await readCachedIdentity(api, listKey, decoded.key);
  const knownIdentity = cachedRelease
    ? mergeIdentity(cachedIdentity, identityFromRelease(cachedRelease, decoded.key))
    : cachedIdentity;

  // Cache expired, invalidated, or fresh worker: re-query AIOStreams for the encoded target
  const { streams } = await fetchTargetStreams(api, config, target);
  const { releases } = buildReleasesAndOptions({
    streams,
    target,
    cachedOnly: config.cachedOnly,
    bestOnly: false,
  });
  const found = findMatchingRelease(releases, decoded.key, knownIdentity);
  const aliases = found && found.key !== decoded.key ? { [decoded.key]: found } : undefined;
  // Always overwrite links cache on refresh (even with an empty map) so stale URLs are not reused
  await rememberReleases(api, listKey, releases, aliases, knownIdentity);
  return found ? { release: found, fromCache: false } : undefined;
}

export type HandleCheckResult =
  | { ok: true }
  | { ok: false; isErrorClip: boolean; reason: string };

export function checkStreamHandle(
  response: HTTPResponse,
  candidate: StreamCandidate,
  expectedSize?: number,
): HandleCheckResult {
  const handle = response.handle;
  if (!handle) {
    return { ok: false, isErrorClip: false, reason: "The stream handle is unavailable." };
  }

  const mediaType = typeof handle.mediaType === "string" ? handle.mediaType : "";
  if (/^text\/html\b/i.test(mediaType)) {
    return {
      ok: false,
      isErrorClip: false,
      reason: "The proxy link returned an HTML page instead of video.",
    };
  }

  const finalUrl = String(response.url || handle.url || "");
  if (STATIC_STORE_PATH_RE.test(finalUrl) || STATIC_ERROR_MP4_RE.test(finalUrl)) {
    return {
      ok: false,
      isErrorClip: true,
      reason: "The proxy returned a static error video clip.",
    };
  }

  const isHls = candidate.isHls || /mpegurl/i.test(mediaType);
  const handleSize =
    typeof handle.size === "number" && Number.isFinite(handle.size) ? handle.size : 0;
  if (!isHls && handleSize > 0) {
    if (expectedSize !== undefined && expectedSize > TEN_MIB && handleSize < FIVE_TWELVE_KIB) {
      return {
        ok: false,
        isErrorClip: true,
        reason: `The proxy returned an unexpectedly small file (${handleSize} bytes vs ${expectedSize} expected).`,
      };
    }
    if (handleSize < HUNDRED_KIB) {
      return {
        ok: false,
        isErrorClip: true,
        reason: `The proxy returned a suspiciously small video (${handleSize} bytes).`,
      };
    }
  }

  return { ok: true };
}

function videoTrack(label: string) {
  return {
    id: "main",
    kind: "video" as const,
    language: "und",
    label: label.slice(0, 200) || "Video",
  };
}

export function torrentSource(
  context: Context,
  magnet: string,
  name: string,
  fileIndex?: number,
): Source {
  return {
    id: `t-${fingerprint(magnet)}`,
    capabilities: ["video"],
    origin: "torrent",
    expiresAt: context.deadline || new Date(Date.now() + 15 * 60 * 1000).toISOString(),
    tracks: [videoTrack(name)],
    ranges: [],
    torrent: {
      magnet,
      ...(fileIndex !== undefined ? { fileIndex } : {}),
    },
  };
}

export async function openReleaseStream(
  api: API,
  config: ParsedConfig,
  release: StoredRelease,
  context: Context,
): Promise<Source> {
  if (release.option.kind === "torrent" || release.candidates.length === 0) {
    const magnet = release.option.magnet || "";
    if (!magnet) {
      throw failure("unavailable", "No playable URL or torrent magnet is available for this release.");
    }
    return torrentSource(context, magnet, release.option.name, release.fileIdx);
  }

  let lastReason = "The stream is unavailable.";
  let errorClipRetriesRemaining = config.retryErrorClip ? MAX_ERROR_CLIP_RETRIES : 0;

  for (let i = 0; i < release.candidates.length; i++) {
    const candidate = release.candidates[i];
    if (!isHttpUrl(candidate.url)) {
      lastReason = "The proxy URL is not a valid HTTP(S) address.";
      continue;
    }

    let retriedThisCandidate = false;
    while (true) {
      let response: HTTPResponse;
      try {
        response = await api.http({
          url: candidate.url,
          mode: "handle",
          headers: {
            // Keep Caye's player User-Agent on media handle requests so debrid/proxy UA checks do not reject them.
            "User-Agent": "caye/1.0",
            ...candidate.headers,
          },
        });
      } catch (err) {
        const msg = redactSecrets(err instanceof Error ? err.message : String(err), config);
        lastReason = `Stream request failed: ${msg}`;
        try {
          await api.log(
            `aiostreams: candidate ${i + 1}/${release.candidates.length} (${candidate.addon ?? "proxy"}) request error: ${msg}`,
          );
        } catch {}
        break;
      }

      if (response.status === 429) {
        throw limited("AIOStreams", response.headers);
      }
      if (typeof response.status === "number" && (response.status < 200 || response.status >= 300)) {
        lastReason = `The proxy answered HTTP ${response.status}.`;
        try {
          await api.log(
            `aiostreams: candidate ${i + 1}/${release.candidates.length} (${candidate.addon ?? "proxy"}) rejected: ${lastReason}`,
          );
        } catch {}
        break;
      }

      const verdict = checkStreamHandle(response, candidate, release.expectedSize);
      if (verdict.ok && response.handle) {
        const mediaType =
          typeof response.handle.mediaType === "string" ? response.handle.mediaType : "";
        const isHls = candidate.isHls || /mpegurl/i.test(mediaType);
        return {
          id: `s${i}-${fingerprint(candidate.url)}`,
          capabilities: ["video"],
          origin: isHls ? "hls" : "http",
          expiresAt:
            response.handle.expiresAt ||
            context.deadline ||
            new Date(Date.now() + 15 * 60 * 1000).toISOString(),
          tracks: [videoTrack(release.option.name)],
          ranges: [],
          handle: response.handle,
        };
      }

      lastReason = verdict.ok ? "The stream handle is unavailable." : verdict.reason;
      const canRetry =
        !verdict.ok && verdict.isErrorClip && !retriedThisCandidate && errorClipRetriesRemaining > 0;
      try {
        await api.log(
          `aiostreams: candidate ${i + 1}/${release.candidates.length} (${candidate.addon ?? "proxy"}) rejected: ${lastReason}${canRetry ? " — retrying once" : ""}`,
        );
      } catch {}

      if (!canRetry) break;
      retriedThisCandidate = true;
      errorClipRetriesRemaining--;
    }
  }

  throw failure("unavailable", lastReason);
}
