import {workspaceRoute} from "../../../lib/google-workspace-auth";
import {getWorkspaceAccount} from "../../../lib/account-store";
import {dbraftEnv} from "../../../lib/env";
import {NextRequest, NextResponse} from "next/server";
import {databaseFor, databases, RequestError} from "../../../lib/databases";
import {checkOrigin, failure, json, readBody, workerManagement} from "../../../lib/management-http";
import {history, maxHistoryPage} from "../../../lib/management-state";
import {applyRetentionTemplate, createRetentionTemplate, deleteRetentionTemplate, listRetentionTemplates, policy,
  policyQuery, retentionPolicyHistory, savePolicy, updateRetentionTemplate} from "../../../lib/retention-state";
import {exportAuditCSV, queryAuditEventsAsync, recordAudit, type AuditOutcome} from "../../../lib/audit";
import {workspaceHealthSummary} from "../../../lib/health-summary";
import {legacyStorageUsage, storageUsage} from "../../../lib/storage-usage";
import {currentWorkspace} from "../../../lib/workspace-context";
import {BackupInUseError, claimForDeletion} from "../../../lib/backup-leases";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function getWorkspace(req: NextRequest) {
  try {
    const query = req.nextUrl.searchParams;
    const view = query.get("view");
    if (view === "inventory") {
      const connections = databases().map(db => ({id: db.id, name: db.name, type: db.type, configuration: "server-managed",
        executionReady: Boolean(db.workerToken && (!db.managed || db.managed.storage)),
        managementReady: Boolean(db.managementToken && (!db.managed || db.managed.storage)),
        scheduleReady: Boolean(db.sendmqKey && db.target && db.managementToken && (!db.managed || db.managed.storage))}));
      const workspaceId = currentWorkspace();
      const account = workspaceId ? await getWorkspaceAccount(workspaceId) : undefined;
      return json({
        connections,
        ...(account ? {account: {email: account.email, name: account.name, createdAt: account.createdAt, lastSeenAt: account.lastSeenAt, signInCount: account.signInCount}} : {}),
      });
    }
    if (view === "audit") {
      const outcomeParam = query.get("outcome") || "";
      const outcome: AuditOutcome | undefined = outcomeParam === "success" || outcomeParam === "denied" || outcomeParam === "error"
        ? outcomeParam : undefined;
      const format = query.get("format");
      const limit = Number(query.get("limit") || (format ? "500" : "20"));
      const page = Number(query.get("page") || "1");
      const result = await queryAuditEventsAsync({
        action: query.get("action") || undefined,
        resource: query.get("resource") || undefined,
        actor: query.get("actor") || undefined,
        outcome,
        from: query.get("from") || undefined,
        to: query.get("to") || undefined,
        page,
        limit: format ? Math.min(500, Math.max(1, limit)) : limit,
      });
      if (format === "csv") {
        return new NextResponse(exportAuditCSV(result.items), {
          status: 200,
          headers: {
            "Content-Type": "text/csv; charset=utf-8",
            "Content-Disposition": 'attachment; filename="dbraft-audit.csv"',
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
      if (format === "json") {
        return new NextResponse(JSON.stringify(result.items, null, 2), {
          status: 200,
          headers: {
            "Content-Type": "application/json",
            "Content-Disposition": 'attachment; filename="dbraft-audit.json"',
            "Cache-Control": "no-store",
            "X-Content-Type-Options": "nosniff",
          },
        });
      }
      return json(result);
    }
    if (view === "health") {
      return json(await workspaceHealthSummary(query.get("database"), req.signal));
    }
    if (view === "retention-templates") {
      return json({items: listRetentionTemplates()});
    }
    if (view === "integrity") {
      const db = databaseFor(query.get("database"));
      const response = await workerManagement(db, "integrity");
      if (!response.ok) throw Error("Integrity status unavailable");
      return json(await response.json());
    }
    const db = databaseFor(query.get("database"));
    switch (view) {
      case "history": {
        const page = Number(query.get("page") || "1");
        if (!Number.isSafeInteger(page) || page < 1 || page > maxHistoryPage) throw new RequestError(400, "Invalid page");
        return json(await history(db, page));
      }
      case "alerts": {
        const response = await workerManagement(db, "alerts");
        if (!response.ok) throw Error("Alerts unavailable");
        return json(await response.json());
      }
      case "storage-destination":
      case "storage": {
        const destinationOnly = view === "storage-destination";
        if (db.managed && !db.managed.storage) return json(storageUsage(null, false));
        if (db.legacy && !db.managementToken) return json(await legacyStorageUsage(dbraftEnv("REMOTE"), req.signal, destinationOnly));
        try {
          const response = await workerManagement(db, destinationOnly ? "storage?view=destination" : "storage");
          if (response.ok) return json(storageUsage(await response.json(), true, db.managed?.storage));
        } catch {
          // Keep the configured destination visible when its usage cannot be read.
        }
        return json(storageUsage(null, true, db.managed?.storage));
      }
      case "policy":
        return json(policy(db));
      case "retention-policy-history":
        return json({items: retentionPolicyHistory(db)});
      default:
        throw new RequestError(400, "Unknown view");
    }
  } catch (error) {
    return failure(error, "Management data unavailable");
  }
}

async function postWorkspace(req: NextRequest) {
  try {
    checkOrigin(req, "manage");
    const body = await readBody(req);
    if (body.action === "retention-template-create") {
      const template = createRetentionTemplate(body);
      recordAudit("retention.template.create", template.id, `version=${template.version}`);
      return json(template, 201);
    }
    if (body.action === "retention-template-update") {
      const template = updateRetentionTemplate(body.id, body.version, body);
      recordAudit("retention.template.update", template.id, `version=${template.version}`);
      return json(template);
    }
    if (body.action === "retention-template-delete") {
      const template = deleteRetentionTemplate(body.id, body.version);
      recordAudit("retention.template.delete", template.id, `version=${template.version}`);
      return json({deleted: true});
    }
    const db = databaseFor(req.nextUrl.searchParams.get("database"));
    if (body.action === "retention-template-apply") {
      if (!req.nextUrl.searchParams.get("database")) throw new RequestError(400, "Select a database for this template.");
      const saved = applyRetentionTemplate(db, body.id, body.version, body.replace === true);
      const {template} = saved;
      recordAudit("retention.template.apply", db.id, `template=${template.id} version=${template.version}`);
      return json(saved);
    }
    if (body.action === "retention-policy") {
      const {days, minKeep, gfs} = savePolicy(db, body.days, body.minKeep, body.gfs, body.replace === true);
      const tiers = gfs ? `${gfs.daily}d/${gfs.weekly}w/${gfs.monthly}m/${gfs.yearly}y ${gfs.timezone}` : "off";
      recordAudit("retention.policy", db.id, `days=${days} minKeep=${minKeep} gfs=${tiers}`);
      return json({saved: true, automaticDeletion: false});
    }
    if (body.action === "retention-dry-run") {
      const saved = policy(db);
      const response = await workerManagement(db, "retention?" + policyQuery(saved), "POST");
      if (!response.ok) throw Error("Dry run unavailable");
      const preview = await response.json();
      if (saved.gfs && preview.gfs !== true) throw new RequestError(409, "This worker does not support retention tiers. Update the worker to the dashboard version.");
      return json(preview);
    }
    if (body.action === "retention-delete") {
      if (body.confirm !== "DELETE" || !Array.isArray(body.ids) || body.ids.length < 1 || body.ids.length > 100 ||
          body.ids.some(id => typeof id !== "string" || !/^[A-Za-z0-9_-]{1,100}$/.test(id))) {
        throw new RequestError(400, "Select the backup IDs and type DELETE to confirm.");
      }
      const saved = policy(db);
      let release: () => void;
      try {
        release = claimForDeletion(db.id, body.ids as string[]);
      } catch (error) {
        if (!(error instanceof BackupInUseError)) throw error;
        recordAudit("retention.delete", db.id, "refused backup in use", "denied");
        throw new RequestError(409, error.message);
      }
      let response: Response, result: Record<string, unknown>;
      try {
        response = await workerManagement(db, "retention/delete?" + policyQuery(saved), "POST",
          {ids: body.ids, confirm: body.confirm, ...(saved.gfs && {gfs: true})});
        result = await response.json();
      } finally {
        release();
      }
      if (response.ok) recordAudit("retention.delete", db.id, `count=${body.ids.length}`);
      else recordAudit("retention.delete", db.id, Array.isArray(result.deleted)
        ? `count=${result.deleted.length} of ${body.ids.length} unresolved=${result.unresolved}` : "refused", "error");
      return json(result, response.status);
    }
    if (body.action === "integrity-scan") {
      const limit = body.limit === undefined ? 1000 : body.limit;
      if (typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 20000) {
        throw new RequestError(400, "Scan limit must be an integer between 1 and 20000.");
      }
      const response = await workerManagement(db, `integrity/scan?limit=${limit}`, "POST");
      const result = await response.json();
      if (response.ok) {
        const issues = Array.isArray(result.issues) ? result.issues.length : 0;
        const healthy = Array.isArray(result.healthy) ? result.healthy.length : 0;
        recordAudit("integrity.scan", db.id, `verified=${healthy} issues=${issues}`, issues === 0 ? "success" : "error");
      } else {
        recordAudit("integrity.scan", db.id, "scan unavailable", "error");
      }
      return json(result, response.status);
    }
    throw new RequestError(400, "Unknown action");
  } catch (error) {
    return failure(error, "Management operation unavailable");
  }
}

export const GET = workspaceRoute(getWorkspace);

export const POST = workspaceRoute(postWorkspace);
