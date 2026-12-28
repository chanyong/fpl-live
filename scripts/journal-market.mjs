// Backup, check and undo for the `market` key in journal_snapshots (issue #111). Procedure: handover.md.
// Reads SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY from the environment and prints counts only.
//   node scripts/journal-market.mjs backup <file outside this repository>
//   node scripts/journal-market.mjs verify <backup file>
//   node scripts/journal-market.mjs undo            (dry run; add --write to remove the key)
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const PAGE = 500;

export function client({ url, key, fetchImpl = fetch }) {
  const call = async (path, init = {}) => {
    const response = await fetchImpl(`${url}/rest/v1/journal_snapshots${path}`, {
      ...init,
      headers: { apikey: key, Authorization: `Bearer ${key}`, "Content-Type": "application/json", ...init.headers }
    });
    if (!response.ok) throw new Error(`journal_snapshots ${init.method ?? "GET"} failed (${response.status})`);
    return response;
  };
  return {
    async rows() {
      const rows = [];
      for (let offset = 0; ; ) {
        const page = await (await call(`?select=user_id,gw,snapshot,saved_at&order=user_id.asc,gw.asc&limit=${PAGE}&offset=${offset}`)).json();
        if (page.length === 0) return rows;
        rows.push(...page);
        // The server may cap a page below PAGE, so advance by what came back.
        offset += page.length;
      }
    },
    // PATCH sends only `snapshot`, so saved_at stays.
    async update(row, snapshot) {
      await call(`?user_id=eq.${encodeURIComponent(row.user_id)}&gw=eq.${Number(row.gw)}`, { method: "PATCH", body: JSON.stringify({ snapshot }), headers: { Prefer: "return=minimal" } });
    }
  };
}

const withoutMarket = ({ market: _market, ...rest }) => rest;
const hasMarket = (row) => typeof row.snapshot === "object" && row.snapshot !== null && "market" in row.snapshot;
const rowKey = (row) => `${row.user_id} ${row.gw}`;

/** Every backed-up row must still be there with the same saved_at and the same values apart from `market`. */
export function compare(before, after) {
  const now = new Map(after.map((row) => [rowKey(row), row]));
  let changed = 0;
  let missing = 0;
  for (const row of before) {
    const current = now.get(rowKey(row));
    if (!current) missing += 1;
    else if (current.saved_at !== row.saved_at || !isDeepStrictEqual(withoutMarket(current.snapshot), withoutMarket(row.snapshot))) changed += 1;
  }
  return { backedUp: before.length, now: after.length, changed, missing, withMarket: after.filter(hasMarket).length };
}

export async function undo(db, write) {
  const targets = (await db.rows()).filter(hasMarket);
  if (write) for (const row of targets) await db.update(row, withoutMarket(row.snapshot));
  return { dryRun: !write, targets: targets.length, removed: write ? targets.length : 0 };
}

export function insideRepository(file) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const path = relative(root, resolve(file));
  return !path.startsWith("..") && !isAbsolute(path);
}

async function main([command, argument]) {
  const { SUPABASE_URL: url, SUPABASE_SERVICE_ROLE_KEY: key } = process.env;
  if (!url || !key) throw new Error("set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY");
  const db = client({ url, key });
  if (command === "backup") {
    // The repository is public and the file holds members' records.
    if (!argument || insideRepository(argument)) throw new Error("give a backup file path outside this repository");
    const rows = await db.rows();
    writeFileSync(argument, JSON.stringify(rows), { flag: "wx" });
    return { rows: rows.length };
  }
  if (command === "verify") return compare(JSON.parse(readFileSync(argument, "utf8")), await db.rows());
  if (command === "undo") return undo(db, argument === "--write");
  throw new Error("usage: backup <file> | verify <file> | undo [--write]");
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (result) => console.log(JSON.stringify(result)),
    (error) => {
      console.error(error.message);
      process.exit(1);
    }
  );
}
