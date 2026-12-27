// Runs the same mailbox on this Mac, using Cloudflare's own engine. Used by `npm start` and the tests.
import fs from "node:fs"; import os from "node:os"; import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { convertV4MiniflareOptions, Log, LogLevel, Miniflare } from "miniflare";

const settings = JSON.parse(fs.readFileSync(new URL("./wrangler.jsonc", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, ""));

/** dir: where allowed phones are kept. Without one, nothing is kept after stopping. limits and script: for tests, to reach a limit sooner. apple: the APNS_ settings, to try Lock Screen updates. */
export async function startRelay({ port = 0, host = "127.0.0.1", dir, allowed = "*", blocked = "", limits = {}, apple = {}, script = (s) => s } = {}) {
  const temp = dir ? null : fs.mkdtempSync(path.join(os.tmpdir(), "mailbox-"));
  const out = await build({ entryPoints: [fileURLToPath(new URL("./mailbox.js", import.meta.url))], bundle: true, format: "esm", target: "es2023", external: ["cloudflare:*"], write: false });
  const mf = new Miniflare(convertV4MiniflareOptions({ modules: true, script: script(out.outputFiles[0].text), compatibilityDate: settings.compatibility_date, host, port, log: new Log(LogLevel.ERROR), cf: false, // otherwise it looks up where this computer is and keeps that in a file
   
    durableObjects: { ROOMS: { className: "Room", useSQLite: true }, APPLE: { className: "Apple", useSQLite: true } }, resourcePersistencePath: dir ?? temp, bindings: { ALLOWED_ROOMS: allowed, BLOCKED_ROOMS: blocked, ...apple },
    ratelimits: Object.fromEntries(settings.ratelimits.map((r) => [r.name, { namespace_id: r.namespace_id, simple: { ...r.simple, limit: limits[r.name] ?? r.simple.limit } }])) }));
  const url = await mf.ready;
  const files = (d) => fs.readdirSync(d, { withFileTypes: true, recursive: true }).filter((f) => f.isFile()).map((f) => fs.readFileSync(path.join(f.parentPath, f.name), "latin1")).join("");
  let ended;
  return { port: Number(url.port), stored: () => files(dir ?? temp), stop: () => ended ??= mf.dispose().then(() => { if (temp) fs.rmSync(temp, { recursive: true, force: true }); }) };
}
if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const host = process.env.HOST ?? "127.0.0.1", mine = ["127.0.0.1", "localhost", "::1"].includes(host); // open to other computers: then only the ones listed get in
  const r = await startRelay({ port: Number(process.env.PORT ?? 4320), host, allowed: process.env.ALLOWED_ROOMS || (mine ? "*" : ""), dir: process.env.RELAY_DIR ?? fileURLToPath(new URL("./.mailbox", import.meta.url)) });
  console.log("mailbox listening on", r.port);
  for (const s of ["SIGINT", "SIGTERM"]) process.on(s, () => r.stop().finally(() => process.exit(0)));
}
