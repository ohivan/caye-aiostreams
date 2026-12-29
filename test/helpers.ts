import type { API, HTTPInput, HTTPResponse, Value } from "../src/types";

export const mockEncoding: NonNullable<API["encoding"]> = {
  base64: {
    encode(input: string | Uint8Array): string {
      return Buffer.from(input).toString("base64");
    },
    decode(input: string): Uint8Array {
      return new Uint8Array(Buffer.from(input, "base64"));
    },
  },
};

export const mockReleaseParser: NonNullable<API["release"]> = {
  parse(name: string) {
    const group = /^\[([^\]]+)\]/.exec(name)?.[1];
    const resolution = /\b(2160|1440|1080|720)p\b/i.exec(name)?.[0];
    return { group, resolution };
  },
};

export function makeMockApi(opts?: {
  items?: Record<string, unknown>;
  http?: (input: HTTPInput) => Promise<HTTPResponse>;
  release?: API["release"];
  encoding?: API["encoding"];
  defaultTtlSeconds?: number;
}): {
  api: API;
  logs: string[];
  calls: HTTPInput[];
} {
  const cache = new Map<string, { value: Value; expiresAt: number }>();
  const logs: string[] = [];
  const calls: HTTPInput[] = [];

  const api: API = {
    async http(input) {
      calls.push(input);
      if (opts?.http) return opts.http(input);
      return { status: 404, body: "" };
    },
    cache: {
      async get({ key }) {
        const entry = cache.get(key);
        if (!entry || Date.now() >= entry.expiresAt) return undefined;
        return entry.value;
      },
      async set({ key, value, ttlSeconds }) {
        const ttl = ttlSeconds ?? opts?.defaultTtlSeconds ?? 900;
        cache.set(key, { value, expiresAt: Date.now() + ttl * 1000 });
      },
    },
    async request(name, input) {
      if (name === "getItem" && input.path?.itemId) {
        return opts?.items?.[input.path.itemId];
      }
      return undefined;
    },
    async log(message) {
      logs.push(message);
    },
    register() {},
    release: opts?.release,
    encoding: opts && "encoding" in opts ? opts.encoding : mockEncoding,
  };

  return { api, logs, calls };
}
