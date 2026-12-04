// Runs every *.test.mjs file in the given directory with node --test.
// Node 18 and 20 don't expand glob patterns given to --test, so the files
// are listed here instead.
import { readdirSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const dir = process.argv[2];
const files = readdirSync(dir)
  .filter((f) => f.endsWith(".test.mjs"))
  .sort()
  .map((f) => join(dir, f));
if (files.length === 0) {
  console.error(`no *.test.mjs files in ${dir}`);
  process.exit(1);
}
const r = spawnSync(process.execPath, ["--test", ...files], { stdio: "inherit" });
process.exit(r.status ?? 1);
