import { describe, expect, test } from "bun:test";
import { resolveLookupTargets } from "../src/ids";
import { makeMockApi } from "./helpers";

describe("ID resolution", () => {
  test("returns empty targets cleanly for empty {} query", async () => {
    const { api } = makeMockApi();
    const res = await resolveLookupTargets(api, {}, true);
    expect(res.primary).toEqual([]);
    expect(await res.loadFallback()).toEqual([]);
  });

  test("orders Black Clover S2E1 anime IDs before TMDB/TVDB/IMDb without S1 collision", async () => {
    const { api } = makeMockApi({
      items: {
        "ep-bc-s2e1": {
          id: "ep-bc-s2e1",
          kindId: "caye.movies-shows:episode",
          name: "Black Clover S02E01",
          parentId: "show-bc",
          season: 2,
          number: 1,
          entries: [
            {
              ids: { anilistid: "195604", malid: "61983" },
              number: 1,
            },
          ],
        },
        "show-bc": {
          id: "show-bc",
          kindId: "caye.movies-shows:show",
          name: "Black Clover",
          entries: [{ ids: { anilistid: "97940", malid: "34572" } }],
          links: [
            { ref: { providerId: "caye.movies-shows:tmdb", type: "tv", nativeId: "73223" } },
            { ref: { providerId: "caye.movies-shows:tvdb", type: "series", nativeId: "331753" } },
            { ref: { providerId: "caye.stremio:catalog", type: "imdb", nativeId: "tt7441658" } },
          ],
        },
      },
    });

    const { primary } = await resolveLookupTargets(
      api,
      { itemId: "ep-bc-s2e1", season: 2, number: 1, text: "Black Clover" },
      true,
    );

    expect(primary.map((t) => `${t.type}/${t.id}`)).toEqual([
      "anime/anilist:195604:1",
      "anime/mal:61983:1",
      "series/tmdb:73223:2:1",
      "series/tvdb:331753:2:1",
      "series/tt7441658:2:1",
    ]);

    const nonAnimePref = await resolveLookupTargets(
      api,
      { itemId: "ep-bc-s2e1", season: 2, number: 1 },
      false,
    );
    expect(nonAnimePref.primary.map((t) => `${t.type}/${t.id}`)).toEqual([
      "series/tmdb:73223:2:1",
      "series/tvdb:331753:2:1",
      "series/tt7441658:2:1",
      "anime/anilist:195604:1",
      "anime/mal:61983:1",
    ]);
  });

  test("resolves movie IDs in order: anime/anilist -> movie/imdb -> movie/tmdb", async () => {
    const { api } = makeMockApi({
      items: {
        "movie-akira": {
          id: "movie-akira",
          kindId: "caye.movies-shows:movie",
          name: "Akira",
          entries: [{ ids: { anilistid: "47", malid: "47" } }],
          links: [
            { ref: { providerId: "caye.movies-shows:tmdb", type: "movie", nativeId: "149" } },
            { ids: { imdbid: "tt0094625" } },
          ],
        },
      },
    });

    const { primary } = await resolveLookupTargets(api, { itemId: "movie-akira" }, true);
    expect(primary.map((t) => `${t.type}/${t.id}`)).toEqual([
      "anime/anilist:47",
      "anime/mal:47",
      "movie/tt0094625",
      "movie/tmdb:149",
    ]);
  });

  test("falls back to Cinemeta lazily when direct IDs are missing", async () => {
    const { api, calls } = makeMockApi({
      items: {
        "movie-seventh-seal": {
          id: "movie-seventh-seal",
          kindId: "caye.movies-shows:movie",
          name: "The Seventh Seal",
          fields: [{ field: "caye.movies-shows:year", value: { kind: "number", number: 1957 } }],
        },
      },
      async http(input) {
        if (input.url.includes("cinemeta")) {
          return {
            status: 200,
            body: JSON.stringify({
              metas: [{ id: "tt0050976", name: "The Seventh Seal", releaseInfo: "1957" }],
            }),
          };
        }
        return { status: 404, body: "" };
      },
    });

    const { primary, loadFallback } = await resolveLookupTargets(
      api,
      { itemId: "movie-seventh-seal", text: "The Seventh Seal" },
      true,
    );
    expect(primary).toEqual([]);
    expect(calls).toEqual([]);

    const fallback = await loadFallback();
    expect(fallback.map((t) => `${t.type}/${t.id}`)).toEqual(["movie/tt0050976"]);
    expect(calls).toHaveLength(1);
  });

  test("accepts direct CLI IDs in query.text for live invoke testing", async () => {
    const { api } = makeMockApi();
    const bc = await resolveLookupTargets(api, { text: "anilist:195604:1" }, true);
    expect(bc.primary.map((t) => `${t.type}/${t.id}`)).toEqual(["anime/anilist:195604:1"]);

    const movie = await resolveLookupTargets(api, { text: "tt0050976" }, true);
    expect(movie.primary.map((t) => `${t.type}/${t.id}`)).toEqual(["movie/tt0050976"]);
  });

  test("skips parent Season 1 AniList/MAL IDs on Season 2+ episodes even when child has only one anime ID", async () => {
    const { api } = makeMockApi({
      items: {
        "ep-s2e1-no-entry": {
          id: "ep-s2e1-no-entry",
          kindId: "caye.movies-shows:episode",
          name: "Show S02E01",
          parentId: "show-anime",
          season: 2,
          number: 1,
        },
        "ep-s2e1-anilist-only": {
          id: "ep-s2e1-anilist-only",
          kindId: "caye.movies-shows:episode",
          name: "Show S02E01",
          parentId: "show-anime",
          season: 2,
          number: 1,
          entries: [{ ids: { anilistid: "195604" }, number: 1 }],
        },
        "show-anime": {
          id: "show-anime",
          kindId: "caye.movies-shows:show",
          name: "Some Multi-Season Anime",
          entries: [{ ids: { anilistid: "97940", malid: "34572" } }],
          links: [
            { ref: { providerId: "caye.movies-shows:tmdb", type: "tv", nativeId: "73223" } },
            { ref: { providerId: "caye.stremio:catalog", type: "imdb", nativeId: "tt7441658" } },
          ],
        },
      },
    });

    const noChildAnime = await resolveLookupTargets(
      api,
      { itemId: "ep-s2e1-no-entry", season: 2, number: 1 },
      true,
    );
    expect(noChildAnime.primary.map((t) => `${t.type}/${t.id}`)).toEqual([
      "series/tmdb:73223:2:1",
      "series/tt7441658:2:1",
    ]);

    // Child has Season 2 AniList ID only -> must NOT inherit Season 1 MAL ID (34572) from parent
    const partialChildAnime = await resolveLookupTargets(
      api,
      { itemId: "ep-s2e1-anilist-only", season: 2, number: 1 },
      true,
    );
    expect(partialChildAnime.primary.map((t) => `${t.type}/${t.id}`)).toEqual([
      "anime/anilist:195604:1",
      "series/tmdb:73223:2:1",
      "series/tt7441658:2:1",
    ]);
  });

  test("uses query.absolute when query.number is omitted and resolves Cinemeta fallback", async () => {
    const { api } = makeMockApi({
      items: {
        "ep-abs": {
          id: "ep-abs",
          kindId: "caye.movies-shows:episode",
          name: "Episode 15",
          parentId: "show-abs",
        },
        "show-abs": {
          id: "show-abs",
          kindId: "caye.movies-shows:show",
          name: "Long Anime",
          entries: [{ ids: { anilistid: "21" } }],
        },
      },
      async http(input) {
        if (input.url.includes("cinemeta") && input.url.includes("Long%20Anime")) {
          return {
            status: 200,
            body: JSON.stringify({
              metas: [{ id: "tt0388629", name: "Long Anime" }],
            }),
          };
        }
        return { status: 404, body: "" };
      },
    });

    const { primary, loadFallback } = await resolveLookupTargets(
      api,
      { itemId: "ep-abs", absolute: 15 },
      true,
    );
    expect(primary.map((t) => `${t.type}/${t.id}`)).toEqual(["anime/anilist:21:15"]);

    const fallback = await loadFallback();
    expect(fallback.map((t) => `${t.type}/${t.id}`)).toEqual(["series/tt0388629:1:15"]);
  });
});
