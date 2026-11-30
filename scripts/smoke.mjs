// Packs the package, installs the tarball into a temporary project and checks
// that both the ESM and the CommonJS builds load, work, and type-check.
// With RAWFEED_API_KEY and RAWFEED_BASE_URL set, each build also makes one real request.
import { execFileSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const work = mkdtempSync(join(tmpdir(), "rawfeed-smoke-"));
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: ["ignore", "pipe", "inherit"] }).toString();

try {
  const tgz = run("npm", ["pack", "--silent", "--pack-destination", work], root).trim().split("\n").pop();
  console.log("packed", tgz);
  const files = JSON.parse(run("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], root))[0].files.map((f) => f.path).sort();
  console.log("files:", files.join(" "));

  writeFileSync(join(work, "package.json"), '{ "name": "smoke", "private": true }\n');
  run("npm", ["install", "--no-audit", "--no-fund", "--offline", join(work, tgz)], work);

  const vector = `
    const headers = { "webhook-id": "msg_p5jXN8AQM9LWM0D4loKWxJek", "webhook-timestamp": "1614265330",
      "webhook-signature": "v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=" };
    const ok = await verifyWebhook("whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw", headers, '{"test": 2432232314}', { tolerance: Infinity });
    if (ok !== true) throw new Error("webhook vector failed");
    const rf = new Rawfeed({ apiKey: process.env.RAWFEED_API_KEY || "nk_x", baseUrl: process.env.RAWFEED_BASE_URL });
    if (typeof rf.news !== "function" || typeof rf.stream !== "function") throw new Error("missing methods");
    if (!(new RateLimitError("x") instanceof RawfeedError)) throw new Error("error classes");
    if (process.env.RAWFEED_API_KEY && process.env.RAWFEED_BASE_URL) {
      const res = await rf.filings({ q: '"8-K"', per_page: 1 });
      if (res.data.length !== 1) throw new Error("no filing");
    }
    console.log(KIND, "ok", VERSION);
  `;
  writeFileSync(
    join(work, "esm.mjs"),
    `import Default, { Rawfeed, verifyWebhook, RateLimitError, RawfeedError, VERSION } from "rawfeed";
     const KIND = "esm";
     if (Default !== Rawfeed) throw new Error("default export");
     ${vector}`,
  );
  writeFileSync(
    join(work, "cjs.cjs"),
    `const { Rawfeed, verifyWebhook, RateLimitError, RawfeedError, VERSION } = require("rawfeed");
     const KIND = "cjs";
     (async () => { ${vector} })().catch((e) => { console.error(e); process.exit(1); });`,
  );
  process.stdout.write(run("node", ["esm.mjs"], work));
  process.stdout.write(run("node", ["cjs.cjs"], work));

  // Types resolve for both import and require.
  writeFileSync(
    join(work, "types.mts"),
    `import { Rawfeed, type Article, type Page } from "rawfeed";
     const rf = new Rawfeed({ apiKey: "nk_x" });
     export const p: Promise<Page<Article>> = rf.news({ sources: ["sec-edgar"], from: new Date(), per_page: 1 });
     // Parameters an endpoint doesn't take are type errors.
     // @ts-expect-error filings has no category
     rf.filings({ category: "filings" });
     // @ts-expect-error headlines has no from
     rf.headlines({ from: "2026-11-01" });
     // @ts-expect-error streams don't page
     rf.stream({ page: 1 });
     // @ts-expect-error parameters are snake_case
     rf.news({ perPage: 1 });`,
  );
  writeFileSync(
    join(work, "types.cts"),
    `import rfmod = require("rawfeed");
     const rf = new rfmod.Rawfeed({ apiKey: "nk_x" });
     export const s: Promise<{ data: rfmod.Source[] }> = rf.sources({ category: "filings" });`,
  );
  writeFileSync(
    join(work, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { module: "NodeNext", moduleResolution: "NodeNext", target: "ES2022", strict: true, noEmit: true, types: [], lib: ["ES2022", "DOM"] },
      files: ["types.mts", "types.cts"],
    }),
  );
  run(join(root, "node_modules", ".bin", "tsc"), ["-p", "."], work);
  console.log("types ok (import and require)");
} finally {
  rmSync(work, { recursive: true, force: true });
}
