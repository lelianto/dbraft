import {workspaceRoute} from "../../../../lib/google-workspace-auth";
import {randomUUID} from "node:crypto";
import {NextRequest} from "next/server";
import {getManagedConnection, updateManagedConnection} from "../../../../lib/managed-connections";
import {alertDestination, clearDeliveryRecord, monitorConnectionNotifications, notificationSummary, sendNotification} from "../../../../lib/managed-notifications";
import {recordAudit} from "../../../../lib/audit";
import {checkOrigin, failure, json, readBody} from "../../../../lib/management-http";
import {RequestError} from "../../../../lib/request-error";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

async function getWorkspace(req: NextRequest) {
  try {
    return json(notificationSummary(getManagedConnection(req.nextUrl.searchParams.get("database") || "")));
  } catch (error) {
    return failure(error, "Notification settings unavailable");
  }
}

async function postWorkspace(req: NextRequest) {
  try {
    checkOrigin(req, "manage");
    const connection = getManagedConnection(req.nextUrl.searchParams.get("database") || "");
    const body = await readBody(req);
    switch (body.action) {
      case "save": {
        const saved = updateManagedConnection(connection, {alerts: alertDestination(body)});
        clearDeliveryRecord(saved);
        const summary = notificationSummary(saved);
        recordAudit("notifications.save", connection.id, `channel=${summary.channel} host=${summary.host}`);
        return json(summary);
      }
      case "disable": {
        const saved = updateManagedConnection(connection, {alerts: undefined});
        recordAudit("notifications.disable", connection.id);
        return json(notificationSummary(saved));
      }
      case "test":
        try {
          await sendNotification(connection, {kind: "test"}, randomUUID());
        } catch (error) {
          recordAudit("notifications.test", connection.id, error instanceof RequestError ? error.message : "", "error");
          throw error;
        }
        recordAudit("notifications.test", connection.id);
        return json({delivered: true});
      case "evaluate":
        if (!connection.alerts) throw new RequestError(409, "Save a notification destination before evaluating alerts.");
        if (!connection.storage) throw new RequestError(409, "Configure backup storage before evaluating alerts.");
        return json(await monitorConnectionNotifications(connection));
      default: throw new RequestError(400, "Unknown notification action");
    }
  } catch (error) {
    return failure(error, "Notification settings could not be updated");
  }
}

export const GET = workspaceRoute(getWorkspace);

export const POST = workspaceRoute(postWorkspace);
