// Starts the XENTED training server from /data. Accepts a new copy only if its SHA-256 equals CODE_SHA.
import { createHash } from "node:crypto";
const FILE = "/data/server.mjs", want = Bun.env.CODE_SHA || "none";
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const f = Bun.file(FILE);
const start = async () => { console.log("starting", want.slice(0, 12)); await import(FILE); };
if ((await f.exists()) && sha(new Uint8Array(await f.arrayBuffer())) === want) await start();
else {
  console.log("waiting for the server file", want.slice(0, 12));
  const s = Bun.serve({ port: Number(Bun.env.PORT || 4444), hostname: "0.0.0.0", maxRequestBodySize: 1 << 20, async fetch(r) {
    if (r.method !== "PUT") return new Response("waiting");
    const b = new Uint8Array(await r.arrayBuffer());
    if (sha(b) !== want) return new Response("wrong file", { status: 403 });
    await Bun.write(FILE, b);
    setTimeout(async () => { await s.stop(true); await start(); }, 300);
    return new Response("ok");
  } });
}
