import type { API, ReleaseMeta } from "./types";

export const INFO_HASH_RE = /^[0-9a-fA-F]{32,40}$/;

const JUNK_RELEASE_GROUPS = new Set([
  "subs", "sub", "subbed", "dub", "dubbed", "eng", "english", "jpn", "japanese",
  "multi", "dual", "audio", "hc", "hardsub", "softsub", "raw", "raws",
  "mp4", "mkv", "avi", "webm", "mov", "m4v", "ts", "m2ts",
  "web", "web-dl", "webdl", "webrip", "web-rip", "bluray", "blu-ray", "bdrip",
  "bd", "brrip", "remux", "hdtv", "dvdrip", "dvd",
  "hd", "fhd", "uhd", "4k", "2160p", "1440p", "1080p", "720p", "576p", "480p",
  "x264", "x265", "h264", "h265", "hevc", "avc", "av1",
  "aac", "ac3", "eac3", "dts", "flac", "opus", "ddp",
  "hdr", "hdr10", "dv", "10bit", "8bit",
  "proper", "repack", "internal", "extended", "uncensored", "complete", "batch",
  "vostfr", "ita", "fre", "ger", "spa", "rus", "kor", "chi", "chs", "cht",
]);

const SOURCE_TABLE: ReadonlyArray<[RegExp, string]> = [
  [/\bremux\b/i, "REMUX"],
  [/\b(?:blu-?ray|bdrip|brrip|bdmv|bd)\b/i, "BD"],
  [/\bweb-?dl\b/i, "WEB-DL"],
  [/\bweb-?rip\b/i, "WEBRip"],
  [/\bweb\b/i, "WEB"],
  [/\bhdtv\b/i, "HDTV"],
  [/\bdvd(?:-?rip)?\b/i, "DVD"],
];

const CODEC_TABLE: ReadonlyArray<[RegExp, string]> = [
  [/\b(?:hevc|[hx]\.?265)\b/i, "HEVC"],
  [/\b(?:avc|[hx]\.?264)\b/i, "AVC"],
  [/\bav1\b/i, "AV1"],
  [/\bvp9\b/i, "VP9"],
];

const AUDIO_CODEC_TABLE: ReadonlyArray<[RegExp, string]> = [
  [/\bflac\b/i, "FLAC"],
  [/\bopus\b/i, "Opus"],
  [/\btruehd\b/i, "TrueHD"],
  [/\bdts(?:-?hd)?\b/i, "DTS"],
  [/\b(?:e-?ac-?3|ddp|dd\+)\b/i, "E-AC3"],
  [/\bac-?3\b/i, "AC3"],
  [/\baac\b/i, "AAC"],
];

function matchTable(
  raw: string | undefined | null,
  table: ReadonlyArray<[RegExp, string]>,
): string | undefined {
  if (!raw) return undefined;
  const text = raw.trim();
  if (!text) return undefined;
  for (const [pattern, label] of table) {
    if (pattern.test(text)) return label;
  }
  return undefined;
}

export function sanitizeReleaseGroup(raw: string | undefined | null): string | undefined {
  if (!raw) return undefined;
  const cleaned = raw.trim().replace(/^\[+|\]+$/g, "").trim();
  if (cleaned.length < 2 || cleaned.length > 40) return undefined;
  if (/^\d+$/.test(cleaned)) return undefined;
  if (JUNK_RELEASE_GROUPS.has(cleaned.toLowerCase())) return undefined;
  return cleaned;
}

export function normalizeSource(raw: string | undefined | null): string | undefined {
  return matchTable(raw, SOURCE_TABLE);
}

export function normalizeCodec(raw: string | undefined | null): string | undefined {
  return matchTable(raw, CODEC_TABLE);
}

export function normalizeAudioCodec(raw: string | undefined | null): string | undefined {
  return matchTable(raw, AUDIO_CODEC_TABLE);
}

export function normalizeResolution(
  raw: string | undefined | null,
  fromFreeText = false,
): string | undefined {
  if (!raw) return undefined;
  const text = raw.trim();
  if (!text) return undefined;
  const withP = /\b(2160|1440|1080|720|576|480|360)p\b/i.exec(text);
  if (withP) return `${withP[1]}p`;
  if (/\b(?:4k|uhd)\b/i.test(text)) return "2160p";
  if (fromFreeText) return undefined;
  const lower = text.toLowerCase();
  if (lower === "fhd") return "1080p";
  if (lower === "hd") return "720p";
  const bare = /^(2160|1440|1080|720|576|480|360)$/.exec(lower);
  return bare ? `${bare[1]}p` : undefined;
}

export function detectMultiAudio(text: string): boolean {
  return /\b(?:dual|multi)[\s.-]?audio\b/i.test(text);
}

export function detectMultiSubs(text: string): boolean {
  return /\bmulti(?:ple)?[\s.-]?subs?(?:titles)?\b/i.test(text);
}

export function sanitizeRequestHeaders(
  raw: Record<string, string> | null | undefined,
): Record<string, string> {
  const headers: Record<string, string> = {};
  if (!raw || typeof raw !== "object") return headers;
  for (const [name, value] of Object.entries(raw)) {
    if (typeof value !== "string" || !value.trim()) continue;
    if (/^secret:/i.test(value.trim())) continue;
    if (/^(?:host|range|authorization|proxy-.*)$/i.test(name)) continue;
    headers[/^user-agent$/i.test(name) ? "User-Agent" : name] = value;
  }
  return headers;
}

export function parseReleaseFallback(api: Pick<API, "release">, name: string): ReleaseMeta {
  let resolution: string | undefined;
  let group: string | undefined;
  let source: string | undefined;
  let codec: string | undefined;
  let audioCodec: string | undefined;
  let audioTrackCount: number | undefined;
  let subtitleCount: number | undefined;

  if (typeof api.release?.parse === "function") {
    try {
      const parsed = api.release.parse(name);
      if (parsed?.resolution) resolution = normalizeResolution(parsed.resolution) ?? parsed.resolution;
      if (parsed?.group) group = sanitizeReleaseGroup(parsed.group);
      if (Array.isArray(parsed?.sources)) {
        for (const s of parsed.sources) {
          source = normalizeSource(s);
          if (source) break;
        }
      }
      if (Array.isArray(parsed?.videoTerms)) {
        for (const v of parsed.videoTerms) {
          codec = normalizeCodec(v);
          if (codec) break;
        }
      }
      if (Array.isArray(parsed?.audioTerms)) {
        for (const a of parsed.audioTerms) {
          if (!audioCodec) audioCodec = normalizeAudioCodec(a);
          if (detectMultiAudio(a)) audioTrackCount = 2;
        }
      }
      if (Array.isArray(parsed?.languages) && parsed.languages.length > 1) {
        audioTrackCount = parsed.languages.length;
      }
      if (Array.isArray(parsed?.subtitles) && parsed.subtitles.length > 1) {
        subtitleCount = parsed.subtitles.length;
      }
    } catch {}
  }

  if (!resolution) resolution = normalizeResolution(name, true);
  if (!group) {
    const bracket = /^\s*\[([^\[\]]{1,40})\]/.exec(name);
    if (bracket) group = sanitizeReleaseGroup(bracket[1]);
  }
  if (!source) source = normalizeSource(name);
  if (!codec) codec = normalizeCodec(name);
  if (!audioCodec) audioCodec = normalizeAudioCodec(name);
  if (audioTrackCount === undefined && detectMultiAudio(name)) audioTrackCount = 2;
  if (subtitleCount === undefined && detectMultiSubs(name)) subtitleCount = 2;

  return { resolution, group, source, codec, audioCodec, audioTrackCount, subtitleCount };
}
