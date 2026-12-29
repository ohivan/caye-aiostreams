import { failure } from "./errors";
import type { API, Context } from "./types";

declare const __PLUGIN_VERSION__: string | undefined;

export const PLUGIN_VERSION: string =
  typeof __PLUGIN_VERSION__ === "string" && __PLUGIN_VERSION__.length > 0
    ? __PLUGIN_VERSION__
    : "0.1.0";

export const USER_AGENT = `caye-aiostreams/${PLUGIN_VERSION}`;

export type ParsedAddress = {
  origin: string;
  path: string;
};

export type ParsedConfig = {
  manifestUrl: string;
  origin: string;
  apiBase: string;
  stremioBase: string;
  searchAuth?: string;
  secretTokens: string[];
  cachedOnly: boolean;
  preferAnimeIds: boolean;
  retryErrorClip: boolean;
};

export function parseAddress(raw: string): ParsedAddress | undefined {
  const match = /^(https?):\/\/([^/?#]+)([^?#]*)/i.exec(raw.trim());
  if (!match) return undefined;
  const protocol = match[1].toLowerCase();
  const host = match[2].toLowerCase();
  if (!host) return undefined;
  return { origin: `${protocol}://${host}`, path: match[3] || "/" };
}

export function isHttpUrl(raw: string): boolean {
  return parseAddress(raw) !== undefined;
}

function parseBool(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw === null) return fallback;
  const normalized = String(raw).trim().toLowerCase();
  if (normalized === "true" || normalized === "1" || normalized === "yes") return true;
  if (normalized === "false" || normalized === "0" || normalized === "no") return false;
  return fallback;
}

function safeDecode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function extractCredentials(cleanPath: string):
  | { uuid: string; encrypted: string; rawSegments: string[]; basePath: string }
  | undefined {
  const segments = cleanPath.split("/").filter((s) => s.length > 0);

  // Pattern 1: /stremio/<uuid>/<encrypted> (optionally preceded by a subpath)
  const stremioIdx = segments.findIndex((s) => s.toLowerCase() === "stremio");
  if (stremioIdx >= 0 && segments.length >= stremioIdx + 3) {
    const rawUuid = segments[stremioIdx + 1];
    const rawEnc = segments[stremioIdx + 2];
    if (rawUuid && rawEnc) {
      const prefix = segments.slice(0, stremioIdx);
      return {
        uuid: safeDecode(rawUuid),
        encrypted: safeDecode(rawEnc),
        rawSegments: [rawUuid, rawEnc],
        basePath: prefix.length > 0 ? `/${prefix.join("/")}` : "",
      };
    }
  }

  // Pattern 2: /<uuid>/<encrypted> (optionally preceded by a subpath)
  if (segments.length >= 2) {
    const rawUuid = segments[segments.length - 2];
    const rawEnc = segments[segments.length - 1];
    if (UUID_RE.test(safeDecode(rawUuid)) && rawEnc.length > 0) {
      const prefix = segments.slice(0, segments.length - 2);
      return {
        uuid: safeDecode(rawUuid),
        encrypted: safeDecode(rawEnc),
        rawSegments: [rawUuid, rawEnc],
        basePath: prefix.length > 0 ? `/${prefix.join("/")}` : "",
      };
    }
  }
  return undefined;
}

export function parseConfig(context: Context, api: Pick<API, "encoding">): ParsedConfig {
  const cfg = context.config ?? {};
  const shared = context.shared ?? {};
  const rawUrl = (cfg.manifestUrl ?? shared.manifestUrl ?? "").trim();
  if (!rawUrl) {
    throw failure("needs-auth", "Set your AIOStreams manifest URL in the connection settings.");
  }
  const parsed = parseAddress(rawUrl);
  if (!parsed) {
    throw failure("needs-auth", "The AIOStreams manifest URL is not a valid HTTP(S) address.");
  }

  let cleanPath = parsed.path.replace(/\/+$/, "");
  if (/\/manifest\.json$/i.test(cleanPath)) {
    cleanPath = cleanPath.slice(0, cleanPath.length - "/manifest.json".length);
  }
  cleanPath = cleanPath.replace(/\/+$/, "");

  const stremioBase = parsed.origin + cleanPath;
  const creds = extractCredentials(cleanPath);
  const apiBase = parsed.origin + (creds ? creds.basePath : "");
  const secretTokens: string[] = [];
  let searchAuth: string | undefined;

  if (creds) {
    const encodeBase64 = api.encoding?.base64?.encode;
    if (typeof encodeBase64 === "function") {
      const encoded = encodeBase64(`${creds.uuid}:${creds.encrypted}`);
      searchAuth = `Basic ${encoded}`;
      secretTokens.push(searchAuth, encoded);
    }
    secretTokens.push(creds.encrypted, creds.uuid);
    for (const seg of creds.rawSegments) {
      if (seg && secretTokens.indexOf(seg) < 0) secretTokens.push(seg);
    }
  }

  return {
    manifestUrl: rawUrl,
    origin: parsed.origin,
    apiBase,
    stremioBase,
    searchAuth,
    secretTokens: secretTokens.filter((t) => t.length >= 4),
    cachedOnly: parseBool(cfg.cachedOnly ?? shared.cachedOnly, false),
    preferAnimeIds: parseBool(cfg.preferAnimeIds ?? shared.preferAnimeIds, true),
    retryErrorClip: parseBool(cfg.retryErrorClip ?? shared.retryErrorClip, true),
  };
}

export function redactSecrets(
  text: string,
  config?: Pick<ParsedConfig, "secretTokens" | "manifestUrl">,
): string {
  let out = text;
  out = out.replace(/Basic\s+[A-Za-z0-9+/=_-]{8,}/gi, "Basic [REDACTED]");
  out = out.replace(/(\/stremio\/)([^/?#\s]+)\/([^/?#\s]+)/gi, "$1[REDACTED]/[REDACTED]");
  out = out.replace(
    /(\/)([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([^/?#\s]+)/gi,
    "$1[REDACTED]/[REDACTED]",
  );
  if (config) {
    if (config.manifestUrl) {
      out = out.split(config.manifestUrl).join("[REDACTED_MANIFEST_URL]");
    }
    for (const token of config.secretTokens) {
      if (token.length >= 4) {
        out = out.split(token).join("[REDACTED]");
      }
    }
  }
  return out;
}

export function fingerprint(text: string): string {
  let hash = 2166136261;
  for (let i = 0; i < text.length; i++) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16) + text.length.toString(16);
}
