import { USER_AGENT } from "./config";
import type { AcquisitionQuery, API, LookupTarget } from "./types";

type JsonObject = Record<string, unknown>;

const CINEMETA_TTL_SECONDS = 6 * 60 * 60;
const CINEMETA_BASE = "https://v3-cinemeta.strem.io";

export type ResolvedTargets = {
  primary: LookupTarget[];
  loadFallback: () => Promise<LookupTarget[]>;
};

type AnimeIds = {
  anilistId?: string;
  malId?: string;
  episodeNumber?: number;
};

type CollectedIds = {
  childAnime: AnimeIds;
  parentAnime: AnimeIds;
  tmdbId?: string;
  tvdbId?: string;
  imdbId?: string;
  directTarget?: LookupTarget;
  titles: string[];
  year?: number;
  isEpisode: boolean;
};

type EpisodeInfo = {
  isEpisode: boolean;
  season?: number;
  effectiveSeason: number;
  effectiveEp?: number;
  animeEp?: number;
};

function asObject(value: unknown): JsonObject | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  return value as JsonObject;
}

function positiveIntString(value: unknown): string | undefined {
  const text =
    typeof value === "number" && Number.isInteger(value) && value > 0
      ? String(value)
      : typeof value === "string"
        ? value.trim()
        : "";
  return /^[1-9][0-9]*$/.test(text) ? text : undefined;
}

function imdbString(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  return /^tt\d+$/.test(trimmed) ? trimmed : undefined;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

function nonNegativeInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined;
}

async function safeGetItem(api: API, itemId: string | undefined): Promise<JsonObject | undefined> {
  if (!itemId || typeof api.request !== "function") return undefined;
  try {
    return asObject(await api.request("getItem", { path: { itemId } }));
  } catch {
    return undefined;
  }
}

function addTitle(titles: string[], raw: unknown): void {
  if (typeof raw !== "string") return;
  const trimmed = raw.trim();
  if (trimmed && titles.indexOf(trimmed) < 0) titles.push(trimmed);
}

function extractDirectTextTarget(text: string): LookupTarget | undefined {
  const trimmed = text.trim();
  if (/^(?:anilist|mal):[1-9]\d*(?::[1-9]\d*)?$/i.test(trimmed)) {
    return { type: "anime", id: trimmed.toLowerCase(), source: "text" };
  }
  if (/^(?:(?:tmdb|tvdb):[1-9]\d*|tt\d+):\d+:[1-9]\d*$/i.test(trimmed)) {
    return { type: "series", id: trimmed.toLowerCase(), source: "text" };
  }
  if (/^(?:tt\d+|tmdb:[1-9]\d*)$/i.test(trimmed)) {
    return { type: "movie", id: trimmed.toLowerCase(), source: "text" };
  }
  return undefined;
}

function inspectIdsMap(
  ids: JsonObject | undefined,
  acc: CollectedIds,
  isChildItem: boolean,
  skipAnime = false,
): void {
  if (!ids) return;
  if (!skipAnime) {
    const bucket = isChildItem ? acc.childAnime : acc.parentAnime;
    if (!bucket.anilistId) {
      bucket.anilistId = positiveIntString(ids.anilistid ?? ids.anilistId ?? ids.anilist);
    }
    if (!bucket.malId) {
      bucket.malId = positiveIntString(ids.malid ?? ids.malId ?? ids.mal);
    }
  }
  if (!acc.tmdbId) acc.tmdbId = positiveIntString(ids.tmdbid ?? ids.tmdbId ?? ids.tmdb);
  if (!acc.tvdbId) acc.tvdbId = positiveIntString(ids.tvdbid ?? ids.tvdbId ?? ids.tvdb);
  if (!acc.imdbId) acc.imdbId = imdbString(ids.imdbid ?? ids.imdbId ?? ids.imdb);
}

function inspectProviderRef(
  ref: { providerId?: unknown; type?: unknown; nativeId?: unknown } | undefined,
  acc: CollectedIds,
  allowDirectTarget = false,
  isChildItem = false,
): void {
  if (!ref) return;
  const providerId = typeof ref.providerId === "string" ? ref.providerId.toLowerCase() : "";
  const type = typeof ref.type === "string" ? ref.type.toLowerCase() : "";
  const nativeId = typeof ref.nativeId === "string" ? ref.nativeId.trim() : "";
  if (!nativeId) return;

  if (allowDirectTarget && !acc.directTarget && nativeId.indexOf(":") >= 0) {
    const direct = extractDirectTextTarget(nativeId);
    if (direct) acc.directTarget = { ...direct, source: "native" };
  }

  const animeBucket = isChildItem ? acc.childAnime : acc.parentAnime;
  if (providerId.indexOf("anilist") >= 0 || type === "anilist") {
    if (!animeBucket.anilistId) animeBucket.anilistId = positiveIntString(nativeId);
  } else if (providerId.indexOf("myanimelist") >= 0 || type === "mal") {
    if (!animeBucket.malId) animeBucket.malId = positiveIntString(nativeId);
  } else if (providerId.indexOf(":tmdb") >= 0 || providerId === "tmdb" || type === "tmdb") {
    if (!acc.tmdbId) acc.tmdbId = positiveIntString(nativeId);
  } else if (providerId.indexOf(":tvdb") >= 0 || providerId === "tvdb" || type === "tvdb") {
    if (!acc.tvdbId) acc.tvdbId = positiveIntString(nativeId);
  } else if (providerId.indexOf("imdb") >= 0 || type === "imdb") {
    if (!acc.imdbId) acc.imdbId = imdbString(nativeId);
  }

  if (!acc.imdbId) {
    const ttMatch = /^(tt\d+)(?::\d+:\d+)?$/.exec(nativeId);
    if (ttMatch) acc.imdbId = ttMatch[1];
  }
}

function inspectRecord(
  record: JsonObject | undefined,
  acc: CollectedIds,
  isChildItem: boolean,
): void {
  if (!record) return;
  const kindId = typeof record.kindId === "string" ? record.kindId.toLowerCase() : "";
  const kindLeaf = kindId.indexOf(":") >= 0 ? kindId.split(":")[1] : kindId;
  if (kindLeaf === "episode") acc.isEpisode = true;

  addTitle(acc.titles, record.name);
  const titlesObj = asObject(record.titles);
  if (titlesObj) {
    addTitle(acc.titles, titlesObj.english);
    addTitle(acc.titles, titlesObj.romaji);
    addTitle(acc.titles, titlesObj.original);
  }

  if (Array.isArray(record.fields)) {
    for (const rawField of record.fields) {
      const f = asObject(rawField);
      const v = asObject(f?.value);
      if (!f || typeof f.field !== "string" || !v) continue;
      if (
        (f.field === "caye.movies-shows:year" || f.field === "caye:year") &&
        v.kind === "number" &&
        typeof v.number === "number" &&
        v.number >= 1900 &&
        v.number <= 2100 &&
        acc.year === undefined
      ) {
        acc.year = Math.trunc(v.number);
      } else if (
        (f.field === "caye:titles" || f.field === "caye:alternativeTitles") &&
        v.kind === "list" &&
        Array.isArray(v.list)
      ) {
        for (const item of v.list) {
          const itemObj = asObject(item);
          if (itemObj?.kind === "text") addTitle(acc.titles, itemObj.text);
        }
      }
    }
  }

  if (Array.isArray(record.entries)) {
    // On child items, prefer a season-specific anime entry that carries an explicit episode number
    let numberedAnime: AnimeIds | undefined;
    let fallbackAnime: AnimeIds | undefined;
    for (const rawEntry of record.entries) {
      const entry = asObject(rawEntry);
      if (!entry) continue;
      const ids = asObject(entry.ids);
      if (isChildItem && ids) {
        const anilistId = positiveIntString(ids.anilistid ?? ids.anilistId ?? ids.anilist);
        const malId = positiveIntString(ids.malid ?? ids.malId ?? ids.mal);
        if (anilistId || malId) {
          const num = positiveInt(entry.number);
          if (num !== undefined && !numberedAnime) {
            numberedAnime = { anilistId, malId, episodeNumber: num };
          } else if (!fallbackAnime) {
            fallbackAnime = { anilistId, malId };
          }
        }
      }
      inspectIdsMap(ids, acc, isChildItem, isChildItem);
      inspectProviderRef(asObject(entry.ref), acc, false, isChildItem);
    }
    const chosen = numberedAnime ?? fallbackAnime;
    if (isChildItem && chosen) {
      if (chosen.anilistId) acc.childAnime.anilistId = chosen.anilistId;
      if (chosen.malId) acc.childAnime.malId = chosen.malId;
      if (chosen.episodeNumber !== undefined) acc.childAnime.episodeNumber = chosen.episodeNumber;
    }
  }

  if (Array.isArray(record.links)) {
    for (const rawLink of record.links) {
      const link = asObject(rawLink);
      if (!link) continue;
      inspectIdsMap(asObject(link.ids), acc, isChildItem);
      inspectProviderRef(asObject(link.ref) ?? link, acc, false, isChildItem);
    }
  }
}

function pushUnique(list: LookupTarget[], seen: Set<string>, target: LookupTarget): void {
  const key = `${target.type}:${target.id}`;
  if (seen.has(key)) return;
  seen.add(key);
  list.push(target);
}

function normalizeNameKey(name: string): string {
  return name
    .replace(/\s*\([^)]*\)\s*$/, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "");
}

async function fetchCinemetaImdb(
  api: API,
  type: "movie" | "series",
  titles: string[],
  year?: number,
): Promise<string | undefined> {
  const wantedKeys = titles.map(normalizeNameKey).filter((k) => k.length > 0);
  if (wantedKeys.length === 0) return undefined;

  for (const title of titles.slice(0, 3)) {
    const cacheKey = `aiostreams:cinemeta:${type}:${normalizeNameKey(title)}`;
    let metas: Array<{ id?: string; name?: string; releaseInfo?: string; year?: string | number }> = [];
    let fromCache = false;
    try {
      const cached = await api.cache.get({ key: cacheKey });
      if (cached?.kind === "text") {
        metas = JSON.parse(cached.text);
        fromCache = true;
      }
    } catch {}

    if (!fromCache) {
      try {
        const url = `${CINEMETA_BASE}/catalog/${type}/top/search=${encodeURIComponent(title)}.json`;
        const res = await api.http({
          url,
          method: "GET",
          headers: { Accept: "application/json", "User-Agent": USER_AGENT },
        });
        if (res.status === 200 && res.body) {
          const body = asObject(JSON.parse(res.body));
          if (Array.isArray(body?.metas)) {
            metas = body.metas as typeof metas;
            try {
              await api.cache.set({
                key: cacheKey,
                value: { kind: "text", text: JSON.stringify(metas.slice(0, 20)) },
                ttlSeconds: CINEMETA_TTL_SECONDS,
              });
            } catch {}
          }
        }
      } catch {
        continue;
      }
    }

    const matching = metas.filter((m) => {
      const id = imdbString(m.id);
      if (!id) return false;
      const key = normalizeNameKey(m.name ?? "");
      return key.length > 0 && wantedKeys.indexOf(key) >= 0;
    });
    if (matching.length === 0) continue;
    if (year !== undefined) {
      const exactYear = matching.find((m) => {
        const yMatch = /\b(19\d{2}|20\d{2})\b/.exec(String(m.year ?? m.releaseInfo ?? ""));
        return yMatch ? Math.abs(Number(yMatch[1]) - year) <= 1 : false;
      });
      if (exactYear?.id) return exactYear.id;
    }
    if (matching[0]?.id) return matching[0].id;
  }
  return undefined;
}

export function isEmptyQuery(query: AcquisitionQuery | undefined): boolean {
  if (!query) return true;
  const hasItemId = typeof query.itemId === "string" && query.itemId.trim().length > 0;
  const hasText = typeof query.text === "string" && query.text.trim().length > 0;
  const hasNative = Array.isArray(query.native) && query.native.length > 0;
  return !hasItemId && !hasText && !hasNative;
}

async function collectIds(
  api: API,
  query: AcquisitionQuery,
): Promise<{ acc: CollectedIds; episode: EpisodeInfo }> {
  const acc: CollectedIds = {
    childAnime: {},
    parentAnime: {},
    titles: [],
    isEpisode: false,
  };

  const text = (query.text ?? "").trim();
  if (text) {
    const directText = extractDirectTextTarget(text);
    if (directText) {
      acc.directTarget = directText;
    } else {
      addTitle(acc.titles, text);
    }
  }

  const nativeRefs = Array.isArray(query.native) ? query.native : [];
  for (const ref of nativeRefs) {
    const isForItem = Boolean(query.itemId && ref?.itemId && ref.itemId === query.itemId);
    inspectProviderRef(ref?.entry, acc, true, isForItem);
  }

  const preferredNative =
    nativeRefs.find((r) => r.itemId && r.itemId === query.itemId) ?? nativeRefs[0];
  const targetItemId = query.itemId || preferredNative?.itemId;

  const item = await safeGetItem(api, targetItemId);
  const parentObj = asObject(item?.parent);
  const parentId =
    (typeof item?.parentId === "string" && item.parentId) ||
    (typeof parentObj?.id === "string" && parentObj.id) ||
    undefined;
  const parent = parentId ? await safeGetItem(api, parentId) : undefined;

  // Inspect episode item first (season-specific anime entries), then parent (show-level IDs)
  inspectRecord(item, acc, true);
  inspectRecord(parent, acc, false);

  const season = nonNegativeInt(query.season) ?? nonNegativeInt(item?.season);
  const episodeNumber =
    positiveInt(query.number) ??
    positiveInt(item?.number) ??
    positiveInt(query.absolute) ??
    positiveInt(item?.absolute);
  const childEp = acc.childAnime.episodeNumber;

  const isEpisode =
    acc.isEpisode ||
    episodeNumber !== undefined ||
    season !== undefined ||
    childEp !== undefined ||
    acc.directTarget?.type === "series" ||
    (acc.directTarget?.type === "anime" && acc.directTarget.id.split(":").length === 3);

  return {
    acc,
    episode: {
      isEpisode,
      season,
      effectiveSeason: season ?? 1,
      effectiveEp: episodeNumber ?? childEp,
      animeEp: childEp ?? episodeNumber,
    },
  };
}

function buildPrimaryTargets(
  acc: CollectedIds,
  ep: EpisodeInfo,
  preferAnimeIds: boolean,
  seen: Set<string>,
): LookupTarget[] {
  const primary: LookupTarget[] = [];

  if (acc.directTarget) {
    let dt = acc.directTarget;
    if (ep.isEpisode && dt.type === "movie" && ep.effectiveEp !== undefined) {
      dt = { type: "series", id: `${dt.id}:${ep.effectiveSeason}:${ep.effectiveEp}`, source: dt.source };
    }
    pushUnique(primary, seen, dt);
  }

  // Never inherit parent Season 1 AniList/MAL IDs on Season 2+ episodes (checked per ID
  // so a child AniList ID cannot pull in a parent Season 1 MAL ID).
  const allowParentAnime = !(ep.isEpisode && ep.season !== undefined && ep.season > 1);
  const anilistId = acc.childAnime.anilistId ?? (allowParentAnime ? acc.parentAnime.anilistId : undefined);
  const malId = acc.childAnime.malId ?? (allowParentAnime ? acc.parentAnime.malId : undefined);

  const pushAnimeTargets = () => {
    if (ep.isEpisode) {
      if (ep.animeEp === undefined) return;
      if (anilistId) {
        pushUnique(primary, seen, { type: "anime", id: `anilist:${anilistId}:${ep.animeEp}`, source: "anilist" });
      }
      if (malId) {
        pushUnique(primary, seen, { type: "anime", id: `mal:${malId}:${ep.animeEp}`, source: "mal" });
      }
    } else {
      if (anilistId) {
        pushUnique(primary, seen, { type: "anime", id: `anilist:${anilistId}`, source: "anilist" });
      }
      if (malId) {
        pushUnique(primary, seen, { type: "anime", id: `mal:${malId}`, source: "mal" });
      }
    }
  };

  if (preferAnimeIds) pushAnimeTargets();

  if (ep.isEpisode) {
    if (ep.effectiveEp !== undefined) {
      if (acc.tmdbId) {
        pushUnique(primary, seen, {
          type: "series",
          id: `tmdb:${acc.tmdbId}:${ep.effectiveSeason}:${ep.effectiveEp}`,
          source: "tmdb",
        });
      }
      if (acc.tvdbId) {
        pushUnique(primary, seen, {
          type: "series",
          id: `tvdb:${acc.tvdbId}:${ep.effectiveSeason}:${ep.effectiveEp}`,
          source: "tvdb",
        });
      }
      if (acc.imdbId) {
        pushUnique(primary, seen, {
          type: "series",
          id: `${acc.imdbId}:${ep.effectiveSeason}:${ep.effectiveEp}`,
          source: "imdb",
        });
      }
    }
  } else {
    if (acc.imdbId) {
      pushUnique(primary, seen, { type: "movie", id: acc.imdbId, source: "imdb" });
    }
    if (acc.tmdbId) {
      pushUnique(primary, seen, { type: "movie", id: `tmdb:${acc.tmdbId}`, source: "tmdb" });
    }
  }

  if (!preferAnimeIds) pushAnimeTargets();

  return primary;
}

export async function resolveLookupTargets(
  api: API,
  query: AcquisitionQuery,
  preferAnimeIds: boolean,
): Promise<ResolvedTargets> {
  if (isEmptyQuery(query)) {
    return { primary: [], loadFallback: async () => [] };
  }

  const { acc, episode } = await collectIds(api, query);
  const seen = new Set<string>();
  const primary = buildPrimaryTargets(acc, episode, preferAnimeIds, seen);

  const loadFallback = async (): Promise<LookupTarget[]> => {
    if (acc.imdbId || acc.titles.length === 0) return [];
    const cinemetaType: "movie" | "series" = episode.isEpisode ? "series" : "movie";
    const foundImdb = await fetchCinemetaImdb(api, cinemetaType, acc.titles, acc.year);
    if (!foundImdb) return [];

    const extra: LookupTarget[] = [];
    if (episode.isEpisode && episode.effectiveEp !== undefined) {
      pushUnique(extra, seen, {
        type: "series",
        id: `${foundImdb}:${episode.effectiveSeason}:${episode.effectiveEp}`,
        source: "cinemeta",
      });
    } else if (!episode.isEpisode) {
      pushUnique(extra, seen, { type: "movie", id: foundImdb, source: "cinemeta" });
    }
    return extra;
  };

  return { primary, loadFallback };
}
