export const PLUGIN_ID = "io.github.ohivan.aiostreams";
export const PROVIDER_ID = `${PLUGIN_ID}:acquisition`;

export type Value =
  | { kind: "text"; text: string }
  | { kind: "number"; number: number }
  | { kind: "boolean"; boolean: boolean }
  | { kind: "list"; list: Value[] }
  | { kind: "object"; object: Record<string, Value> };

export type Context = {
  config?: Record<string, string>;
  shared?: Record<string, string>;
  deadline?: string;
};

export type NativeRef = {
  itemId?: string;
  entry: {
    providerId: string;
    type: string;
    nativeId: string;
  };
};

export type AcquisitionQuery = {
  itemId?: string;
  text?: string;
  season?: number;
  number?: number;
  absolute?: number;
  best?: boolean;
  limit?: number;
  cursor?: string;
  native?: NativeRef[];
};

export type AcquisitionResolveInput = {
  optionId?: string;
  magnet?: string;
  infoHash?: string;
  uri?: string;
};

export type AcquisitionStreamInput = {
  optionId?: string;
  magnet?: string;
  infoHash?: string;
  uri?: string;
};

export type OptionFile = {
  id: string;
  name: string;
  path?: string;
  size?: number;
  itemIds: string[];
};

export type Fact = {
  id: string;
  producerId: string;
  field: string;
  value: Value;
  locale: string;
  region: string;
  status: "complete";
  at: string;
};

export type DownloadOption = {
  id: string;
  name: string;
  kind: "direct" | "torrent";
  uri: string;
  files: OptionFile[];
  facts: Fact[];
  availability: "ready" | "available" | "unknown" | "unavailable";
  cached?: boolean;
  eligible: boolean;
  reasons: string[];
  confirmed?: boolean;
  resolution?: string;
  group?: string;
  size?: number;
  seeders?: number;
  best?: boolean;
  magnet?: string;
  streamOnly?: boolean;
};

export type AcquisitionPage = {
  items: DownloadOption[];
  nextCursor?: string;
  state: "complete" | "partial" | "missing" | "unsupported";
};

export type VideoTrack = {
  id: string;
  kind: "video";
  language: string;
  label: string;
};

export type Handle = {
  id?: string;
  url?: string;
  mediaType?: string;
  size?: number;
  expiresAt?: string;
  [key: string]: unknown;
};

export type Source = {
  id: string;
  capabilities: string[];
  origin: "http" | "hls" | "torrent";
  expiresAt: string;
  tracks: VideoTrack[];
  ranges: unknown[];
  handle?: Handle;
  torrent?: {
    magnet: string;
    fileIndex?: number;
  };
};

export type HTTPInput = {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  mode?: "text" | "base64" | "handle";
};

export type HTTPResponse = {
  status: number;
  headers?: Record<string, string>;
  body?: string;
  bodyBase64?: string;
  handle?: Handle;
  url?: string;
};

export type API = {
  http(input: HTTPInput): Promise<HTTPResponse>;
  cache: {
    get(input: { key: string }): Promise<Value | undefined>;
    set(input: { key: string; value: Value; ttlSeconds?: number }): Promise<void>;
  };
  request(name: string, input: { path?: Record<string, string>; query?: Record<string, string> }): Promise<unknown>;
  log(message: string): Promise<void>;
  register(
    providerId: string,
    handlers: {
      acquisition: {
        find(context: Context, query: AcquisitionQuery): Promise<AcquisitionPage>;
        resolve(context: Context, input: AcquisitionResolveInput): Promise<DownloadOption>;
        stream(context: Context, input: AcquisitionStreamInput): Promise<Source>;
      };
    },
  ): void;
  release?: {
    parse(name: string): {
      resolution?: string;
      group?: string;
      sources?: string[];
      videoTerms?: string[];
      audioTerms?: string[];
      subtitles?: string[];
      languages?: string[];
    };
  };
  encoding?: {
    base64?: {
      encode(input: string | Uint8Array): string;
      decode(input: string): Uint8Array;
    };
  };
};

// --- AIOStreams /api/v1/search types ---

export type ParsedFile = {
  title?: string;
  seasons?: number[];
  episodes?: number[];
  resolution?: string;
  quality?: string;
  encode?: string;
  releaseGroup?: string;
  container?: string;
  extension?: string;
  audioTags?: string[];
  audioChannels?: string[];
  visualTags?: string[];
  languages?: string[];
  subtitles?: string[];
  subbed?: boolean;
  dubbed?: boolean;
};

export type SearchApiResult = {
  infoHash?: string | null;
  url?: string | null;
  seeders?: number | null;
  fileIdx?: number | null;
  proxied?: boolean | null;
  filename?: string | null;
  folderName?: string | null;
  size?: number | null;
  folderSize?: number | null;
  message?: string | null;
  library?: boolean | null;
  addon?: string | null;
  type?: string | null;
  indexer?: string | null;
  cached?: boolean | null;
  seadex?: boolean | null;
  seadexBest?: boolean | null;
  requestHeaders?: Record<string, string> | null;
  responseHeaders?: Record<string, string> | null;
  parsedFile?: ParsedFile | null;
  sources?: string[] | null;
  bingeGroup?: string | null;
};

export type SearchApiResponse = {
  success?: boolean;
  detail?: string | null;
  error?: { code?: string; message?: string } | null;
  data?: {
    results?: SearchApiResult[];
    filtered?: number;
    errors?: unknown[];
  } | null;
};

// --- Stremio fallback types ---

export type StremioStream = {
  name?: string;
  title?: string;
  description?: string;
  url?: string;
  infoHash?: string;
  fileIdx?: number;
  externalUrl?: string;
  sources?: string[];
  behaviorHints?: {
    filename?: string;
    videoHash?: string;
    videoSize?: number;
    bingeGroup?: string;
    proxyHeaders?: {
      request?: Record<string, string>;
      response?: Record<string, string>;
    };
  };
};

export type StremioStreamResponse = {
  streams?: StremioStream[];
};

// --- Internal normalized models ---

export type LookupType = "anime" | "series" | "movie";

export type LookupTarget = {
  type: LookupType;
  id: string;
  source: string;
};

export type ReleaseMeta = {
  group?: string;
  resolution?: string;
  source?: string;
  codec?: string;
  audioCodec?: string;
  audioTrackCount?: number;
  subtitleCount?: number;
};

export type NormalizedStream = ReleaseMeta & {
  url?: string;
  infoHash?: string;
  fileIdx?: number;
  filename: string;
  fileDisplayName: string;
  syntheticFilename?: boolean;
  size?: number;
  seeders?: number;
  cached?: boolean;
  best: boolean;
  addon?: string;
  requestHeaders: Record<string, string>;
  isHls: boolean;
  sources?: string[];
};

export type StreamCandidate = {
  url: string;
  headers: Record<string, string>;
  addon?: string;
  isHls: boolean;
};

export type StoredRelease = {
  key: string;
  option: DownloadOption;
  candidates: StreamCandidate[];
  infoHash?: string;
  fileIdx?: number;
  expectedSize?: number;
};

export type ReleaseIdentity = {
  key: string;
  filename: string;
  size?: number;
  infoHash?: string;
  fileIdx?: number;
};
