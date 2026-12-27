import type {NextRequest} from "next/server";
import {databaseFor, RequestError} from "../../../lib/databases";
import {workspaceRoute} from "../../../lib/google-workspace-auth";
import {failure, json} from "../../../lib/management-http";
import {store} from "../../../lib/store";
import {storageHistory} from "../../../lib/storage-history";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

export const GET = workspaceRoute((req: NextRequest) => {
  try {
    const query = req.nextUrl.searchParams;
    const db = databaseFor(query.get("database"));
    if (!db.stateDir) throw new RequestError(503, "Storage history requires a management state directory.");
    const sqlite = store(db.stateDir);
    try {
      const result = storageHistory(sqlite).read(Date.now(), query.get("days") ?? "30", query.get("timezone") ?? "UTC");
      return json({database: db.id, ...result});
    } finally {
      sqlite.close();
    }
  } catch (error) {
    if (error instanceof RangeError) return json({error: error.message}, 400);
    return failure(error, "Storage history is unavailable.");
  }
});
