// Builds one self-contained index.ts for pasting into the Supabase dashboard's function editor,
// which only has a single file. Usage: node scripts/single-file.mjs > /tmp/game-index.ts
import { readFileSync } from "node:fs";
const read = (p) => readFileSync(new URL("../supabase/functions/" + p, import.meta.url), "utf8");
const stripLocalImports = (s) => s.replace(/^import[\s\S]*?from\s+"\.\.?\/[^"]+";\n/gm, "");
const index = read("game/index.ts");
const npmImports = index.match(/^import .* from "npm:[^"]+";\n/gm).join("");
const out = [
  "// Single-file build of supabase/functions/game (from _shared/game.ts, _shared/handler.ts, game/index.ts).\n",
  npmImports,
  stripLocalImports(read("_shared/game.ts")),
  stripLocalImports(read("_shared/handler.ts")),
  stripLocalImports(index).replace(/^import .* from "npm:[^"]+";\n/gm, ""),
].join("\n");
process.stdout.write(out);
