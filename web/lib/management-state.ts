import {readdir, readFile} from "node:fs/promises";
import {join} from "node:path";
import {Database, RequestError} from "./databases";
import {workerManagement} from "./management-http";
import {store} from "./store";

type Execution = {ID: string; Status: string; Started: string; Finished: string};
const historyPageSize = 20;
export const maxHistoryPage = 100_000;

function stateDir(db: Database) {
  if (!db.stateDir) throw new RequestError(503, "State directory not configured");
  return db.stateDir;
}

async function records(db: Database): Promise<Execution[]> {
  if (!db.legacy || db.managementToken) {
    const response = await workerManagement(db, "history");
    if (!response.ok) throw Error("Worker history unavailable");
    return response.json();
  }

  const dir = stateDir(db);
  const result: Execution[] = [];
  for (const name of await readdir(dir)) {
    if (!/^[A-Za-z0-9_-]{1,100}\.json$/.test(name)) continue;
    try {
      const data = JSON.parse(await readFile(join(dir, name), "utf8"));
      if (data.ID === name.slice(0, -5)) result.push(data);
    } catch {
      // The worker may still be writing its initial record.
    }
  }
  return result;
}

export async function history(db: Database, page: number) {
  const items = await records(db);
  const sqlite = store(stateDir(db));
  try {
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      const up = sqlite.prepare(`INSERT INTO executions(id,status,started,finished) VALUES(?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET status=excluded.status,started=excluded.started,finished=excluded.finished
        WHERE executions.status='running'`);
      for (const r of items) {
        if (typeof r.ID === "string" && /^[A-Za-z0-9_-]{1,100}$/.test(r.ID) &&
            ["running", "failed", "succeeded"].includes(r.Status) &&
            typeof r.Started === "string" && typeof r.Finished === "string") up.run(r.ID, r.Status, r.Started, r.Finished);
      }
      const ordered = sqlite.prepare(`SELECT id AS ID,status AS Status,started AS Started,finished AS Finished
        FROM executions ORDER BY julianday(started) DESC,id LIMIT ? OFFSET ?`);
      const itemsPage = ordered.all(historyPageSize, (page - 1) * historyPageSize) as Execution[];
      const count = sqlite.prepare("SELECT count(*) AS total FROM executions").get();
      const total = Number(count?.total);
      const pageCount = Math.max(1, Math.min(maxHistoryPage, Math.ceil(total / historyPageSize)));
      const latest = page === 1 ? itemsPage[0] : ordered.get(1, 0) as Execution | undefined;
      sqlite.exec("COMMIT");
      return {items: itemsPage, total, page, pageSize: historyPageSize, pageCount, latest};
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }
  } finally {
    sqlite.close();
  }
}
