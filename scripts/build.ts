import { cpSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import * as esbuild from "esbuild";

const root = resolve(import.meta.dir, "..");
const dist = resolve(root, "dist");
const manifest = JSON.parse(readFileSync(resolve(root, "manifest.json"), "utf8")) as {
  version: string;
};

rmSync(dist, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

await esbuild.build({
  entryPoints: [resolve(root, "src/backend.ts")],
  bundle: true,
  format: "iife",
  target: "es2016",
  platform: "neutral",
  mainFields: ["module", "main"],
  define: {
    __PLUGIN_VERSION__: JSON.stringify(manifest.version),
  },
  outfile: resolve(dist, "backend.js"),
});

cpSync(resolve(root, "manifest.json"), resolve(dist, "manifest.json"));
cpSync(resolve(root, "LICENSE"), resolve(dist, "LICENSE"));
cpSync(resolve(root, "assets"), resolve(dist, "assets"), { recursive: true });

console.log("Built plugin package in", dist);
