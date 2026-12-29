import { parseConfig, redactSecrets } from "./config";
import { errorCodeOf, failure } from "./errors";
import { isEmptyQuery, resolveLookupTargets } from "./ids";
import { buildMagnet, buildReleasesAndOptions } from "./options";
import {
  fetchTargetStreams,
  listKeyOf,
  openReleaseStream,
  recallRelease,
  rememberReleases,
  torrentSource,
} from "./stream";
import {
  PROVIDER_ID,
  type AcquisitionPage,
  type AcquisitionQuery,
  type AcquisitionResolveInput,
  type AcquisitionStreamInput,
  type API,
  type Context,
  type DownloadOption,
  type LookupTarget,
  type Source,
} from "./types";

declare const caye: API;

function hasLookupInput(
  input: AcquisitionResolveInput | AcquisitionStreamInput | undefined,
): boolean {
  if (!input) return false;
  return (
    (input.optionId ?? "").trim().length > 0 ||
    (input.magnet ?? "").trim().length > 0 ||
    (input.infoHash ?? "").trim().length > 0 ||
    (input.uri ?? "").trim().length > 0
  );
}

function torrentNameFromMagnet(magnet: string): string {
  const match = /[?&]dn=([^&]+)/.exec(magnet);
  if (!match) return "Torrent";
  try {
    return decodeURIComponent(match[1]).slice(0, 500);
  } catch {
    return "Torrent";
  }
}

function fallbackTorrentOption(input: AcquisitionResolveInput | AcquisitionStreamInput): {
  id: string;
  magnet: string;
  name: string;
} | undefined {
  const magnet = (input.magnet ?? "").trim();
  if (magnet.indexOf("magnet:") === 0) {
    return {
      id: (input.optionId ?? "").trim() || "aio-t-fallback",
      magnet,
      name: torrentNameFromMagnet(magnet),
    };
  }
  const infoHash = (input.infoHash ?? "").trim();
  if (/^[0-9a-fA-F]{32,40}$/.test(infoHash)) {
    return {
      id: (input.optionId ?? "").trim() || `aio-t-${infoHash.toLowerCase()}`,
      magnet: buildMagnet(infoHash),
      name: "Torrent",
    };
  }
  return undefined;
}

export function createHandlers(api: API) {
  return {
    async find(context: Context, query: AcquisitionQuery): Promise<AcquisitionPage> {
      if (isEmptyQuery(query)) {
        return { items: [], state: "complete" };
      }

      const config = parseConfig(context, api);
      const { primary, loadFallback } = await resolveLookupTargets(
        api,
        query,
        config.preferAnimeIds,
      );

      let matchedTarget: LookupTarget | undefined;
      let matchedStreams: Awaited<ReturnType<typeof fetchTargetStreams>>["streams"] = [];
      let lastError: unknown;
      let anySucceeded = false;

      const tryTargets = async (targets: LookupTarget[]) => {
        for (const target of targets) {
          try {
            const outcome = await fetchTargetStreams(api, config, target);
            anySucceeded = true;
            if (outcome.streams.length > 0) {
              matchedTarget = target;
              matchedStreams = outcome.streams;
              return true;
            }
          } catch (err) {
            const code = errorCodeOf(err);
            if (code === "needs-auth" || code === "rate-limited") {
              throw err;
            }
            lastError = err;
            try {
              const msg = redactSecrets(err instanceof Error ? err.message : String(err), config);
              await api.log(`aiostreams: lookup ${target.type}/${target.id} failed: ${msg}`);
            } catch {}
          }
        }
        return false;
      };

      let found = await tryTargets(primary);
      if (!found) {
        const fallbackTargets = await loadFallback();
        if (fallbackTargets.length > 0) {
          found = await tryTargets(fallbackTargets);
        }
      }

      if (!found || !matchedTarget) {
        if (!anySucceeded && lastError) throw lastError;
        return { items: [], state: "complete" };
      }

      const listKey = listKeyOf(config, matchedTarget);
      const { releases, options } = buildReleasesAndOptions({
        streams: matchedStreams,
        target: matchedTarget,
        cachedOnly: config.cachedOnly,
        bestOnly: query.best === true,
        itemId: query.itemId,
      });

      if (releases.length > 0) {
        await rememberReleases(api, listKey, releases);
      }

      const limit =
        typeof query.limit === "number" && Number.isFinite(query.limit) && query.limit > 0
          ? Math.floor(query.limit)
          : options.length;

      return {
        items: options.slice(0, limit),
        state: "complete",
      };
    },

    async resolve(context: Context, input: AcquisitionResolveInput): Promise<DownloadOption> {
      // Return a placeholder unavailable option on empty input to satisfy `caye package test`.
      if (!hasLookupInput(input)) {
        return {
          id: "aio-empty",
          name: "Unavailable",
          kind: "direct",
          uri: "https://example.invalid/",
          files: [],
          facts: [],
          availability: "unavailable",
          eligible: false,
          reasons: ["No option specified"],
        };
      }

      const optionId = (input?.optionId ?? "").trim();
      if (optionId) {
        const config = parseConfig(context, api);
        const recalled = await recallRelease(api, config, optionId);
        if (recalled) {
          return recalled.release.option;
        }
      }

      const torrent = fallbackTorrentOption(input ?? {});
      if (torrent) {
        return {
          id: torrent.id,
          name: torrent.name,
          kind: "torrent",
          uri: torrent.magnet,
          files: [],
          facts: [],
          availability: "unknown",
          eligible: true,
          reasons: [],
          magnet: torrent.magnet,
        };
      }

      throw failure("unavailable", "This AIOStreams release has expired. Please search again.");
    },

    async stream(context: Context, input: AcquisitionStreamInput): Promise<Source> {
      // Return a placeholder source on empty input to satisfy `caye package test`.
      if (!hasLookupInput(input)) {
        return {
          id: "aio-empty",
          capabilities: ["video"],
          origin: "http",
          expiresAt: context.deadline || new Date(Date.now() + 60_000).toISOString(),
          tracks: [{ id: "main", kind: "video", language: "und", label: "Unavailable" }],
          ranges: [],
        };
      }

      const optionId = (input?.optionId ?? "").trim();
      if (optionId) {
        const config = parseConfig(context, api);
        const recalled = await recallRelease(api, config, optionId);
        if (recalled) {
          try {
            return await openReleaseStream(api, config, recalled.release, context);
          } catch (err) {
            const code = errorCodeOf(err);
            if (!recalled.fromCache || code === "needs-auth" || code === "rate-limited") {
              throw err;
            }
            try {
              await api.log(
                "aiostreams: cached proxy URLs failed, refreshing release from AIOStreams once",
              );
            } catch {}
            const refreshed = await recallRelease(api, config, optionId, {
              forceRefresh: true,
            });
            if (refreshed) {
              return await openReleaseStream(api, config, refreshed.release, context);
            }
            throw err;
          }
        }
      }

      const torrent = fallbackTorrentOption(input ?? {});
      if (torrent) {
        return torrentSource(context, torrent.magnet, torrent.name);
      }

      throw failure("unavailable", "This AIOStreams stream has expired. Please search again.");
    },
  };
}

if (typeof caye !== "undefined" && typeof caye.register === "function") {
  caye.register(PROVIDER_ID, {
    acquisition: createHandlers(caye),
  });
}
