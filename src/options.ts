import { fingerprint } from "./config";
import {
  PROVIDER_ID,
  type DownloadOption,
  type Fact,
  type LookupTarget,
  type NormalizedStream,
  type ReleaseMeta,
  type StoredRelease,
  type StreamCandidate,
} from "./types";

const DEFAULT_TRACKERS = [
  "udp://tracker.opentrackr.org:1337/announce",
  "udp://open.demonii.com:1337/announce",
  "udp://tracker.openbittorrent.com:6969/announce",
  "http://nyaa.tracker.wf:7777/announce",
];

export const SIZE_TOLERANCE_BYTES = 1024;

type ReleaseGroup = ReleaseMeta & {
  primary: NormalizedStream;
  candidates: StreamCandidate[];
  candidateUrls: Set<string>;
  infoHash?: string;
  fileIdx?: number;
  size?: number;
  seeders?: number;
  cached?: boolean;
  best: boolean;
};

export function buildMagnet(infoHash: string, name?: string, extraSources?: string[]): string {
  const parts = [`xt=urn:btih:${infoHash.toLowerCase()}`];
  if (name && name.trim()) {
    parts.push(`dn=${encodeURIComponent(name.trim().slice(0, 200))}`);
  }
  const seen = new Set<string>();
  const trackers: string[] = [];
  for (const src of extraSources ?? []) {
    const trimmed = src.trim();
    if (trimmed.indexOf("tracker:") === 0) {
      trackers.push(trimmed.slice("tracker:".length));
    } else if (/^(?:udp|https?):\/\//i.test(trimmed)) {
      trackers.push(trimmed);
    }
  }
  for (const tr of [...trackers, ...DEFAULT_TRACKERS]) {
    if (!tr || seen.has(tr)) continue;
    seen.add(tr);
    parts.push(`tr=${encodeURIComponent(tr)}`);
  }
  return `magnet:?${parts.join("&")}`;
}

export function normalizeFilenameKey(filename: string): string {
  return filename.trim().toLowerCase().replace(/\s+/g, " ");
}

export function isGenericFilename(normName: string): boolean {
  return !normName || normName === "stream";
}

export function encodeOptionId(
  kind: "direct" | "torrent",
  key: string,
  target: Pick<LookupTarget, "type" | "id">,
): string {
  const prefix = kind === "direct" ? "d" : "t";
  return `aio-${prefix}-${key}-${encodeURIComponent(`${target.type}/${target.id}`)}`;
}

export function decodeOptionId(optionId: string): {
  kind: "direct" | "torrent";
  key: string;
  targetType: LookupTarget["type"];
  targetId: string;
} | undefined {
  const match = /^aio-([dt])-([0-9a-f]+(?:\.\d+)?)-(.+)$/.exec(optionId.trim());
  if (!match) return undefined;
  let decoded = "";
  try {
    decoded = decodeURIComponent(match[3]);
  } catch {
    return undefined;
  }
  const slash = decoded.indexOf("/");
  if (slash <= 0) return undefined;
  const targetType = decoded.slice(0, slash);
  const targetId = decoded.slice(slash + 1);
  if (targetType !== "anime" && targetType !== "series" && targetType !== "movie") return undefined;
  if (!targetId) return undefined;
  return {
    kind: match[1] === "d" ? "direct" : "torrent",
    key: match[2],
    targetType,
    targetId,
  };
}

function buildFacts(key: string, g: ReleaseGroup): Fact[] {
  const at = new Date().toISOString();
  const facts: Fact[] = [];
  const push = (field: string, value: Fact["value"]) => {
    facts.push({
      id: `${field}-${key}`,
      producerId: PROVIDER_ID,
      field,
      value,
      locale: "",
      region: "",
      status: "complete",
      at,
    });
  };

  if (g.size !== undefined && Number.isFinite(g.size) && g.size > 0) {
    push("size", { kind: "number", number: Math.round(g.size) });
  }
  if (g.seeders !== undefined && Number.isFinite(g.seeders) && g.seeders >= 0) {
    push("seeders", { kind: "number", number: Math.trunc(g.seeders) });
  }
  if (g.source) push("source", { kind: "text", text: g.source });
  if (g.codec) push("codec", { kind: "text", text: g.codec });
  // Caye's release picker reads the first "audio" fact for either dual/multi-audio count (number > 1)
  // or audio codec text. Emit numeric count when multi-audio is present so the Dual/Multi badge shows.
  if (g.audioTrackCount !== undefined && g.audioTrackCount > 1) {
    push("audio", { kind: "number", number: Math.trunc(g.audioTrackCount) });
  } else if (g.audioCodec) {
    push("audio", { kind: "text", text: g.audioCodec });
  }
  if (g.subtitleCount !== undefined && g.subtitleCount > 1) {
    push("subtitles", { kind: "number", number: Math.trunc(g.subtitleCount) });
  }
  return facts;
}

function buildDownloadOption(
  optionId: string,
  uniqueKey: string,
  kind: "direct" | "torrent",
  g: ReleaseGroup,
  itemId?: string,
): DownloadOption {
  const facts = buildFacts(uniqueKey, g);
  const primaryCandidate = g.candidates[0];
  const filename = g.primary.filename;
  const fileDisplayName = g.primary.fileDisplayName || filename;
  const fileEntry = {
    id: "0",
    name: fileDisplayName,
    ...(g.size !== undefined ? { size: g.size } : {}),
    itemIds: itemId ? [itemId] : [],
  };

  const option: DownloadOption =
    kind === "direct" && primaryCandidate
      ? {
          id: optionId,
          name: filename,
          kind: "direct",
          uri: primaryCandidate.url,
          files: [fileEntry],
          facts,
          availability:
            g.cached === true ? "ready" : g.cached === false ? "unknown" : "available",
          eligible: true,
          reasons: [],
          confirmed: true,
          ...(primaryCandidate.isHls ? { streamOnly: true } : {}),
        }
      : (() => {
          const magnet = g.infoHash
            ? buildMagnet(g.infoHash, filename, g.primary.sources)
            : "";
          return {
            id: optionId,
            name: filename,
            kind: "torrent",
            uri: magnet,
            files: g.primary.fileDisplayName ? [fileEntry] : [],
            facts,
            availability: "unknown",
            eligible: true,
            reasons: [],
            confirmed: true,
            magnet,
          };
        })();

  if (g.cached !== undefined) option.cached = g.cached;
  if (g.group) option.group = g.group;
  if (g.resolution) option.resolution = g.resolution;
  if (g.size !== undefined) option.size = g.size;
  if (g.seeders !== undefined) option.seeders = g.seeders;
  if (g.best) option.best = true;
  return option;
}

function dedupKeyFor(stream: NormalizedStream): string {
  if (stream.infoHash) {
    return `ih:${stream.infoHash.toLowerCase()}:${stream.fileIdx ?? "x"}`;
  }
  const normName = normalizeFilenameKey(stream.filename);
  const sizePart = stream.size !== undefined ? String(stream.size) : "x";
  return `fn:${normName}:${sizePart}`;
}

function hasGenericStreamFilename(stream: Pick<NormalizedStream, "filename" | "syntheticFilename">): boolean {
  return stream.syntheticFilename === true || isGenericFilename(normalizeFilenameKey(stream.filename));
}

function releaseKeyFor(
  g: Pick<ReleaseGroup, "primary" | "size" | "infoHash" | "fileIdx">,
): string {
  const normName = normalizeFilenameKey(g.primary.filename);
  if (!hasGenericStreamFilename(g.primary)) {
    const sizePart = g.size !== undefined ? String(g.size) : "x";
    return `fn:${normName}:${sizePart}`;
  }
  if (g.infoHash) {
    return `ih:${g.infoHash.toLowerCase()}:${g.fileIdx ?? "x"}`;
  }
  const sizePart = g.size !== undefined ? String(g.size) : "x";
  return `fn:${normName}:${sizePart}`;
}

export function buildReleasesAndOptions(params: {
  streams: NormalizedStream[];
  target: Pick<LookupTarget, "type" | "id">;
  cachedOnly: boolean;
  bestOnly: boolean;
  itemId?: string;
}): { releases: StoredRelease[]; options: DownloadOption[] } {
  const { streams, target, cachedOnly, bestOnly, itemId } = params;

  const groups: ReleaseGroup[] = [];
  const byDedupKey = new Map<string, ReleaseGroup>();
  const byInfoHashOnly = new Map<string, ReleaseGroup[]>();
  const byFilenameOnly = new Map<string, ReleaseGroup[]>();

  const indexInfoHash = (infoHash: string, group: ReleaseGroup) => {
    const key = infoHash.toLowerCase();
    const list = byInfoHashOnly.get(key) ?? [];
    if (!list.includes(group)) {
      list.push(group);
      byInfoHashOnly.set(key, list);
    }
  };

  const indexFilename = (normName: string, group: ReleaseGroup) => {
    if (isGenericFilename(normName)) return;
    const list = byFilenameOnly.get(normName) ?? [];
    if (!list.includes(group)) {
      list.push(group);
      byFilenameOnly.set(normName, list);
    }
  };

  for (const stream of streams) {
    if (cachedOnly && stream.cached === false) continue;

    const dKey = dedupKeyFor(stream);
    let existing = byDedupKey.get(dKey);

    // Secondary match by infoHash when one side omits fileIdx
    if (!existing && stream.infoHash) {
      const hashBucket = byInfoHashOnly.get(stream.infoHash.toLowerCase());
      if (hashBucket) {
        const incomingGeneric = hasGenericStreamFilename(stream);
        const incomingNorm = normalizeFilenameKey(stream.filename);
        existing = hashBucket.find((g) => {
          const idxCompatible =
            g.fileIdx === undefined ||
            stream.fileIdx === undefined ||
            g.fileIdx === stream.fileIdx;
          const sizeCompatible =
            g.size === undefined ||
            stream.size === undefined ||
            Math.abs(g.size - stream.size) <= SIZE_TOLERANCE_BYTES;
          const nameCompatible =
            incomingGeneric ||
            hasGenericStreamFilename(g.primary) ||
            normalizeFilenameKey(g.primary.filename) === incomingNorm;
          return idxCompatible && sizeCompatible && nameCompatible;
        });
      }
    }

    // Secondary match: same normalized filename when sizes match within 1 KiB (or one side omits size)
    // and infoHashes do not conflict (handles one addon omitting infoHash while another includes it).
    if (!existing && !hasGenericStreamFilename(stream)) {
      const bucket = byFilenameOnly.get(normalizeFilenameKey(stream.filename));
      if (bucket) {
        existing = bucket.find((g) => {
          const hashCompatible =
            !g.infoHash ||
            !stream.infoHash ||
            (g.infoHash === stream.infoHash &&
              (g.fileIdx === undefined ||
                stream.fileIdx === undefined ||
                g.fileIdx === stream.fileIdx));
          const sizeCompatible =
            g.size === undefined ||
            stream.size === undefined ||
            Math.abs(g.size - stream.size) <= SIZE_TOLERANCE_BYTES;
          return hashCompatible && sizeCompatible;
        });
      }
    }

    if (existing) {
      if (stream.url && !existing.candidateUrls.has(stream.url)) {
        existing.candidateUrls.add(stream.url);
        existing.candidates.push({
          url: stream.url,
          headers: stream.requestHeaders,
          addon: stream.addon,
          isHls: stream.isHls,
        });
      }
      if (hasGenericStreamFilename(existing.primary) && !hasGenericStreamFilename(stream)) {
        existing.primary = {
          ...existing.primary,
          filename: stream.filename,
          fileDisplayName: stream.fileDisplayName || stream.filename,
          syntheticFilename: undefined,
          ...(stream.sources && !existing.primary.sources ? { sources: stream.sources } : {}),
        };
        indexFilename(normalizeFilenameKey(stream.filename), existing);
      }
      if (existing.size === undefined && stream.size !== undefined) existing.size = stream.size;
      if (existing.seeders === undefined && stream.seeders !== undefined) existing.seeders = stream.seeders;
      if (!existing.group && stream.group) existing.group = stream.group;
      if (!existing.resolution && stream.resolution) existing.resolution = stream.resolution;
      if (!existing.source && stream.source) existing.source = stream.source;
      if (!existing.codec && stream.codec) existing.codec = stream.codec;
      if (!existing.audioCodec && stream.audioCodec) existing.audioCodec = stream.audioCodec;
      if (
        stream.audioTrackCount !== undefined &&
        (existing.audioTrackCount === undefined || stream.audioTrackCount > existing.audioTrackCount)
      ) {
        existing.audioTrackCount = stream.audioTrackCount;
      }
      if (
        stream.subtitleCount !== undefined &&
        (existing.subtitleCount === undefined || stream.subtitleCount > existing.subtitleCount)
      ) {
        existing.subtitleCount = stream.subtitleCount;
      }
      if (stream.best) existing.best = true;
      if (existing.cached !== true && stream.cached === true) existing.cached = true;
      if (!existing.infoHash && stream.infoHash) {
        existing.infoHash = stream.infoHash;
        existing.fileIdx = stream.fileIdx;
        byDedupKey.set(`ih:${stream.infoHash.toLowerCase()}:${stream.fileIdx ?? "x"}`, existing);
        indexInfoHash(stream.infoHash, existing);
      } else if (
        existing.infoHash &&
        stream.infoHash &&
        existing.infoHash === stream.infoHash &&
        existing.fileIdx === undefined &&
        stream.fileIdx !== undefined
      ) {
        existing.fileIdx = stream.fileIdx;
        byDedupKey.set(`ih:${stream.infoHash.toLowerCase()}:${stream.fileIdx}`, existing);
      }
      continue;
    }

    const candidates: StreamCandidate[] = [];
    const candidateUrls = new Set<string>();
    if (stream.url) {
      candidateUrls.add(stream.url);
      candidates.push({
        url: stream.url,
        headers: stream.requestHeaders,
        addon: stream.addon,
        isHls: stream.isHls,
      });
    }

    const group: ReleaseGroup = {
      primary: stream,
      candidates,
      candidateUrls,
      infoHash: stream.infoHash,
      fileIdx: stream.fileIdx,
      size: stream.size,
      seeders: stream.seeders,
      cached: stream.cached,
      best: stream.best,
      group: stream.group,
      resolution: stream.resolution,
      source: stream.source,
      codec: stream.codec,
      audioCodec: stream.audioCodec,
      audioTrackCount: stream.audioTrackCount,
      subtitleCount: stream.subtitleCount,
    };

    groups.push(group);
    byDedupKey.set(dKey, group);
    if (stream.infoHash) {
      indexInfoHash(stream.infoHash, group);
    }
    if (!hasGenericStreamFilename(stream)) {
      indexFilename(normalizeFilenameKey(stream.filename), group);
    }
  }

  const keyCounts = new Map<string, number>();
  const releases: StoredRelease[] = [];
  const options: DownloadOption[] = [];

  for (const g of groups) {
    if (bestOnly && !g.best) continue;

    const kind: "direct" | "torrent" = g.candidates.length > 0 ? "direct" : "torrent";
    const baseKey = fingerprint(releaseKeyFor(g));
    const count = keyCounts.get(baseKey) ?? 0;
    keyCounts.set(baseKey, count + 1);
    const uniqueKey = count === 0 ? baseKey : `${baseKey}.${count}`;
    const optionId = encodeOptionId(kind, uniqueKey, target);
    const option = buildDownloadOption(optionId, uniqueKey, kind, g, itemId);

    releases.push({
      key: uniqueKey,
      option,
      candidates: g.candidates,
      infoHash: g.infoHash,
      fileIdx: g.fileIdx,
      expectedSize: g.size,
    });
    options.push(option);
  }

  return { releases, options };
}
