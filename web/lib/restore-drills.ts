export type DrillRun = {
  slot: string;
  finished: string;
  status: "running" | "succeeded" | "failed" | "missed";
  reason?: string;
  backupId?: string;
  recoveryPoint?: string;
  recoveryPointAgeSeconds: number;
  durationMillis: number;
  recoveryPointObjectiveSeconds?: number;
  recoveryTimeObjectiveMillis?: number;
  exceeded?: ("rpo" | "rto")[];
};

export type DrillHistory = {runs: DrillRun[]; lastSuccess: DrillRun | null};

export type DrillSummary = {state: "unavailable" | "none" | "passed" | "attention" | "failed"; text: string};

export function formatSeconds(value: number) {
  const seconds = Math.max(0, Math.round(value));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds % 3600 / 60)}m`;
  return `${Math.floor(seconds / 86400)}d ${Math.floor(seconds % 86400 / 3600)}h`;
}

function measured(label: string, value: number, name: string, objective: number | undefined, exceeded: boolean) {
  const text = `${label} ${formatSeconds(value)}`;
  if (!objective) return text;
  return exceeded ? `${text} exceeds ${name} ${formatSeconds(objective)}` : `${text} (${name} ${formatSeconds(objective)})`;
}

/** Describes the latest drill attempt in one line for the overview. */
export function drillSummary(history: DrillHistory | null | undefined): DrillSummary {
  if (!history) return {state: "unavailable", text: "Restore drill status unavailable"};
  const latest = history.runs[0];
  if (!latest) return {state: "none", text: "No restore drill recorded"};
  const reason = (latest.reason ?? "unknown").replaceAll("-", " ");
  if (latest.status === "failed") return {state: "failed", text: `Failed: ${reason}`};
  if (latest.status === "missed") return {state: "failed", text: `Missed: ${reason}`};
  if (latest.status === "running") return {state: "none", text: "Restore drill running"};
  const exceeded = latest.exceeded ?? [];
  const age = measured("backup age", latest.recoveryPointAgeSeconds, "RPO", latest.recoveryPointObjectiveSeconds, exceeded.includes("rpo"));
  const duration = measured("duration", latest.durationMillis / 1000, "RTO",
    latest.recoveryTimeObjectiveMillis && latest.recoveryTimeObjectiveMillis / 1000, exceeded.includes("rto"));
  return {state: exceeded.length ? "attention" : "passed", text: `Passed · ${age} · ${duration}`};
}

const alertLabels: Record<string, string> = {
  "restore-drill-failed": "Restore drill failed",
  "restore-drill-missed": "Restore drill missed",
  "restore-drill-rpo-exceeded": "Restore drill exceeded RPO",
  "restore-drill-rto-exceeded": "Restore drill exceeded RTO",
};

export function drillAlertLabel(kind: string): string | undefined {
  return alertLabels[kind];
}
