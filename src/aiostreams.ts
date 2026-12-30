import { isHttpUrl, redactSecrets, USER_AGENT, type ParsedConfig } from "./config";
import { failure, limited } from "./errors";
import {
  detectMultiAudio,
  detectMultiSubs,
  INFO_HASH_RE,
  normalizeAudioCodec,
  normalizeCodec,
  normalizeResolution,
  normalizeSource,
  parseReleaseFallback,
  sanitizeReleaseGroup,
  sanitizeRequestHeaders,
} from "./release";
import type {
  API,
  LookupTarget,
  NormalizedStream,
  SearchApiResponse,
  SearchApiResult,
  StremioStream,
  StremioStreamResponse,
} from "./types";

const STAT_EMOJI_RE = /[\u{1F464}\u{1F465}\u{1F4BE}]/u;

type StreamBase = {
  url?: string;
  infoHash?: string;
  fileIdx?: number;
  isHls: boolean;
  sources?: string[];
};

function extractStreamBase(input: {
  url?: string | null;
  infoHash?: string | null;
  fileIdx?: number | null;
  sources?: string[] | null;
}): StreamBase | undefined {
  const rawUrl = typeof input.url === "string" ? input.url.trim() : "";
  const url = rawUrl && isHttpUrl(rawUrl) ? rawUrl : undefined;

  const rawHash = typeof input.infoHash === "string" ? input.infoHash.trim() : "";
  const infoHash = INFO_HASH_RE.test(rawHash) ? rawHash.toLowerCase() : undefined;

  if (!url && !infoHash) return undefined;

  const fileIdx =
    typeof input.fileIdx === "number" && Number.isInteger(input.fileIdx) && input.fileIdx >= 0
      ? input.fileIdx
      : undefined;

  const sources = Array.isArray(input.sources)
    ? input.sources.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    : undefined;

  return {
    url,
    infoHash,
    fileIdx,
    isHls: Boolean(url && /\.m3u8(\?|#|$)/i.test(url)),
    sources,
  };
}

async function fetchJson<T>(
  api: API,
  config: ParsedConfig,
  opts: {
    url: string;
    label: string;
    authErrorMessage: string;
    headers?: Record<string, string>;
    allowStatuses?: number[];
  },
): Promise<{ status: number; data?: T }> {
  let response;
  try {
    response = await api.http({
      url: opts.url,
      method: "GET",
      headers: {
        Accept: "application/json",
        "User-Agent": USER_AGENT,
        ...opts.headers,
      },
    });
  } catch (err) {
    const msg = redactSecrets(err instanceof Error ? err.message : String(err), config);
    throw failure("unavailable", `${opts.label} request failed: ${msg}`);
  }

  if (opts.allowStatuses && opts.allowStatuses.indexOf(response.status) >= 0) {
    return { status: response.status };
  }
  if (response.status === 401 || response.status === 403) {
    throw failure("needs-auth", opts.authErrorMessage);
  }
  if (response.status === 429) {
    throw limited("AIOStreams", response.headers);
  }
  if (response.status < 200 || response.status >= 300) {
    throw failure("unavailable", `${opts.label} answered HTTP ${response.status}.`);
  }

  try {
    return { status: response.status, data: JSON.parse(response.body ?? "{}") as T };
  } catch {
    throw failure("unavailable", `${opts.label} returned malformed JSON.`);
  }
}

// --- AIOStreams /api/v1/search ---

function buildFallbackName(result: SearchApiResult): string {
  const parts: string[] = [];
  if (result.parsedFile?.title) parts.push(result.parsedFile.title);
  if (result.parsedFile?.resolution) parts.push(result.parsedFile.resolution);
  if (result.parsedFile?.quality) parts.push(result.parsedFile.quality);
  if (result.parsedFile?.releaseGroup) parts.push(result.parsedFile.releaseGroup);
  if (parts.length > 0) return parts.join(" ");
  if (result.addon) return `${result.addon} stream`;
  return "Stream";
}

export function mapSearchApiResult(
  api: Pick<API, "release">,
  result: SearchApiResult,
): NormalizedStream | undefined {
  const base = extractStreamBase(result);
  if (!base) return undefined;

  const rawFilename = typeof result.filename === "string" ? result.filename.trim() : "";
  const rawFolder = typeof result.folderName === "string" ? result.folderName.trim() : "";
  const hasExplicitName = Boolean(rawFilename || rawFolder);
  const filename = rawFilename || rawFolder || buildFallbackName(result);
  const fileDisplayName = rawFilename || rawFolder || filename;
  const hasParsedName = Boolean(
    result.parsedFile?.title ||
      result.parsedFile?.resolution ||
      result.parsedFile?.quality ||
      result.parsedFile?.releaseGroup,
  );
  const syntheticFilename = !hasExplicitName && !hasParsedName;

  const pf = result.parsedFile;
  let group = sanitizeReleaseGroup(pf?.releaseGroup);
  let resolution = normalizeResolution(pf?.resolution);
  let source = normalizeSource(pf?.quality);
  let codec = normalizeCodec(pf?.encode);

  let audioCodec: string | undefined;
  if (Array.isArray(pf?.audioTags)) {
    for (const tag of pf.audioTags) {
      audioCodec = normalizeAudioCodec(tag);
      if (audioCodec) break;
    }
  }

  let audioTrackCount: number | undefined;
  const pfLangs = Array.isArray(pf?.languages)
    ? pf.languages.filter((l): l is string => typeof l === "string" && l.trim().length > 0)
    : [];
  if (pfLangs.length > 1) {
    audioTrackCount = pfLangs.length;
  } else if (
    pf?.dubbed === true ||
    pfLangs.some((l) => /^(?:dual(?:\s*audio)?|multi(?:\s*audio)?)$/i.test(l.trim()))
  ) {
    audioTrackCount = 2;
  }

  let subtitleCount: number | undefined;
  const pfSubs = Array.isArray(pf?.subtitles)
    ? pf.subtitles.filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    : [];
  if (pfSubs.length > 1) {
    subtitleCount = pfSubs.length;
  } else if (pfSubs.some((s) => /^multi/i.test(s.trim()))) {
    subtitleCount = 2;
  }

  // Only fall back to filename parsing for fields missing from parsedFile
  if (
    !group ||
    !resolution ||
    !source ||
    !codec ||
    !audioCodec ||
    audioTrackCount === undefined ||
    subtitleCount === undefined
  ) {
    const fb = parseReleaseFallback(api, filename);
    if (!group) group = fb.group;
    if (!resolution) resolution = fb.resolution;
    if (!source) source = fb.source;
    if (!codec) codec = fb.codec;
    if (!audioCodec) audioCodec = fb.audioCodec;
    if (audioTrackCount === undefined) audioTrackCount = fb.audioTrackCount;
    if (subtitleCount === undefined) subtitleCount = fb.subtitleCount;
  }

  const size =
    typeof result.size === "number" && Number.isFinite(result.size) && result.size > 0
      ? Math.round(result.size)
      : typeof result.folderSize === "number" &&
          Number.isFinite(result.folderSize) &&
          result.folderSize > 0
        ? Math.round(result.folderSize)
        : undefined;

  const seeders =
    typeof result.seeders === "number" && Number.isFinite(result.seeders) && result.seeders >= 0
      ? Math.trunc(result.seeders)
      : undefined;

  const addon =
    typeof result.addon === "string" && result.addon.trim() ? result.addon.trim() : undefined;

  return {
    ...base,
    filename,
    fileDisplayName,
    ...(syntheticFilename ? { syntheticFilename: true } : {}),
    group,
    resolution,
    source,
    codec,
    audioCodec,
    audioTrackCount,
    subtitleCount,
    size,
    seeders,
    cached: typeof result.cached === "boolean" ? result.cached : undefined,
    best: result.seadexBest === true || result.seadex === true,
    addon,
    requestHeaders: sanitizeRequestHeaders(result.requestHeaders),
  };
}

export type SearchApiFetchOutcome = {
  supported: boolean;
  streams: NormalizedStream[];
};

export async function fetchSearchApi(
  api: API,
  config: ParsedConfig,
  target: LookupTarget,
): Promise<SearchApiFetchOutcome> {
  if (!config.searchAuth) {
    return { supported: false, streams: [] };
  }

  const url = `${config.apiBase}/api/v1/search?type=${encodeURIComponent(target.type)}&id=${encodeURIComponent(target.id)}`;
  const res = await fetchJson<SearchApiResponse>(api, config, {
    url,
    label: "AIOStreams search",
    authErrorMessage: "AIOStreams rejected the credentials from the manifest URL.",
    headers: { Authorization: config.searchAuth },
    allowStatuses: [404, 405],
  });

  if (res.status === 404 || res.status === 405 || !res.data) {
    return { supported: false, streams: [] };
  }

  if (res.data.success === false) {
    const errText = redactSecrets(
      res.data.error?.message || res.data.detail || "Search API error",
      config,
    );
    if (/disabled|not enabled|not found/i.test(errText)) {
      return { supported: false, streams: [] };
    }
    throw failure("unavailable", `AIOStreams search failed: ${errText}`);
  }

  const rawResults = Array.isArray(res.data.data?.results) ? res.data.data.results : [];
  const streams: NormalizedStream[] = [];
  for (const raw of rawResults) {
    if (!raw || typeof raw !== "object") continue;
    const mapped = mapSearchApiResult(api, raw);
    if (mapped) streams.push(mapped);
  }
  return { supported: true, streams };
}

// --- Stremio /stream/{type}/{id}.json fallback ---

function cleanLine(line: string): string {
  return line
    .replace(/^[\s|•·\-─━═]+/, "")
    .replace(/^(?:[\u2000-\u2bff\u{1F000}-\u{1FAFF}\ufe0f]+\s*)+/u, "")
    .trim();
}

function pickStremioFilename(stream: StremioStream): string {
  // Always prefer behaviorHints.filename so formatters like Toad's Super Formatter
  // or truncated descriptions never erase the real anime/release filename.
  const hintFilename =
    typeof stream.behaviorHints?.filename === "string" ? stream.behaviorHints.filename.trim() : "";
  if (hintFilename) return hintFilename;

  const candidates = [stream.description, stream.title, stream.name]
    .filter((s): s is string => typeof s === "string" && s.trim().length > 0)
    .flatMap((text) => text.split(/\r?\n/))
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  for (const raw of candidates) {
    const cleaned = cleanLine(raw);
    if (/\.(?:mkv|mp4|avi|webm|mov|m4v|ts|m2ts|m3u8)\b/i.test(cleaned)) {
      return cleaned;
    }
  }

  for (const raw of candidates) {
    if (STAT_EMOJI_RE.test(raw)) continue;
    const cleaned = cleanLine(raw);
    if (cleaned.length >= 4 && /[a-z0-9\u3040-\u9fff]/i.test(cleaned)) {
      return cleaned;
    }
  }

  const joined = [stream.name, stream.title, stream.description]
    .map((s) => (s ?? "").replace(/\s+/g, " ").trim())
    .filter((s) => s.length > 0)
    .join(" ");
  return joined || "Stream";
}

function parseStremioSize(stream: StremioStream): number | undefined {
  const exact = stream.behaviorHints?.videoSize;
  if (typeof exact === "number" && Number.isFinite(exact) && exact > 0) {
    return Math.round(exact);
  }
  const text = `${stream.name ?? ""} ${stream.title ?? ""} ${stream.description ?? ""}`;
  const match = /\b(\d+(?:[.,]\d+)?)\s*([KMGT])i?B\b/i.exec(text);
  if (!match) return undefined;
  const value = Number(match[1].replace(",", "."));
  if (!Number.isFinite(value) || value <= 0) return undefined;
  const power = "KMGT".indexOf(match[2].toUpperCase()) + 1;
  return Math.round(value * Math.pow(1024, power));
}

function parseStremioSeeders(stream: StremioStream): number | undefined {
  const text = `${stream.name ?? ""} ${stream.title ?? ""} ${stream.description ?? ""}`;
  const emojiMatch = /[\u{1F464}\u{1F465}]\s*(\d+)/u.exec(text);
  if (emojiMatch) return Number(emojiMatch[1]);
  const textMatch = /\bseed(?:er)?s?\s*[:=]?\s*(\d+)\b/i.exec(text);
  if (textMatch) return Number(textMatch[1]);
  return undefined;
}

export function mapStremioStream(
  api: Pick<API, "release">,
  stream: StremioStream,
): NormalizedStream | undefined {
  const base = extractStreamBase(stream);
  if (!base) return undefined;

  const filename = pickStremioFilename(stream);
  const hintFilename =
    typeof stream.behaviorHints?.filename === "string" ? stream.behaviorHints.filename.trim() : "";
  const fileDisplayName = hintFilename || filename;

  const fb = parseReleaseFallback(api, filename);
  const allText = `${filename} ${stream.name ?? ""} ${stream.title ?? ""} ${stream.description ?? ""}`;
  const addon =
    typeof stream.name === "string" && stream.name.trim()
      ? stream.name.split(/\r?\n/)[0].trim()
      : undefined;

  return {
    ...base,
    filename,
    fileDisplayName,
    group: fb.group,
    resolution: fb.resolution ?? normalizeResolution(allText, true),
    source: fb.source ?? normalizeSource(allText),
    codec: fb.codec ?? normalizeCodec(allText),
    audioCodec: fb.audioCodec ?? normalizeAudioCodec(allText),
    audioTrackCount: fb.audioTrackCount ?? (detectMultiAudio(allText) ? 2 : undefined),
    subtitleCount: fb.subtitleCount ?? (detectMultiSubs(allText) ? 2 : undefined),
    size: parseStremioSize(stream),
    seeders: parseStremioSeeders(stream),
    cached: undefined,
    best: false,
    addon,
    requestHeaders: sanitizeRequestHeaders(stream.behaviorHints?.proxyHeaders?.request),
  };
}

export async function fetchStremioFallback(
  api: API,
  config: ParsedConfig,
  target: LookupTarget,
): Promise<NormalizedStream[]> {
  const url = `${config.stremioBase}/stream/${encodeURIComponent(target.type)}/${encodeURIComponent(target.id)}.json`;
  const res = await fetchJson<StremioStreamResponse>(api, config, {
    url,
    label: "AIOStreams Stremio endpoint",
    authErrorMessage: "AIOStreams rejected the manifest URL.",
    allowStatuses: [404],
  });

  if (res.status === 404 || !res.data) return [];

  const rawStreams = Array.isArray(res.data.streams) ? res.data.streams : [];
  const out: NormalizedStream[] = [];
  for (const raw of rawStreams) {
    if (!raw || typeof raw !== "object") continue;
    const mapped = mapStremioStream(api, raw);
    if (mapped) out.push(mapped);
  }
  return out;
}
