import {nativeChannels} from "./alert-channels";
import {currentWorkspace, googleWorkspaces, workspaceDirectory} from "./workspace-context";

const hostOnly = new Set(["DATABASES_FILE", "STATE_DIR", "WORKER_TOKEN", "MANAGEMENT_TOKEN", "PUBLIC_URL",
  "RCLONE_CONFIG", "NEON_PROJECT_ID", "NEON_API_KEY", "SUPABASE_API_TOKEN",
  "MANAGED_TRIGGER_ORIGIN", "S3_ENDPOINT_HOSTS"]);

const workspaceAlertHosts = new Set(Object.values(nativeChannels).flatMap(({host}) => host ? [host] : []));

/** Prefer the new setting, including an explicitly empty value. */
export function dbraftEnv(setting: string, legacyKey = `BACKUP_${setting}`): string | undefined {
  if (googleWorkspaces()) {
    if (setting === "MANAGEMENT_STATE_DIR") {
      const id = currentWorkspace();
      return id ? workspaceDirectory(id) : undefined;
    }
    if (hostOnly.has(setting)) return undefined;
  }
  const value = process.env[`DBRAFT_${setting}`] ?? process.env[legacyKey];
  if (setting === "ALERT_HOSTS" && googleWorkspaces()) {
    // Workspace users may reach the fixed notification services, but never a webhook host approved for the operator.
    return value?.split(",").map(host => host.trim().toLowerCase()).filter(host => workspaceAlertHosts.has(host)).join(",");
  }
  return value;
}
