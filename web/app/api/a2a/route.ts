const maxBytes = 16 * 1024;
const docs = "https://github.com/lelianto/dbraft/blob/main/docs";
const topics = [
  { match: /\b(context|timeline|handoff|mcp|codex|claude)\b/i, text: `Coding-agent context and local MCP: ${docs}/context-quickstart.md` },
  { match: /\b(backup|restore|recovery|drive|s3|encryption|postgresql|database)\b/i, text: `Encrypted backup: ${docs}/remote.md\nRestore and verify: ${docs}/recovery.md` },
  { match: /\b(npm|install|installation|binary|package|setup)\b/i, text: `Install the CLI: ${docs}/installation.md\nStage npm packages: ${docs}/npm-cli-plan.md` },
];

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function reply(id: number | string | null, data: { result: unknown } | { error: { code: number; message: string } }, status = 200) {
  return Response.json({ jsonrpc: "2.0", id, ...data }, { status, headers: { "Cache-Control": "no-store", "A2A-Version": "1.0" } });
}

function failure(id: number | string | null, code: number, message: string, status?: number) {
  return reply(id, { error: { code, message } }, status);
}

async function readRequest(request: Request): Promise<unknown> {
  const reader = request.body?.getReader();
  if (!reader) throw new SyntaxError("missing body");
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let bytes = 0;
  let text = "";
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel();
        throw new RangeError("request too large");
      }
      text += decoder.decode(value, { stream: true });
    }
    return JSON.parse(text + decoder.decode());
  } finally {
    reader.releaseLock();
  }
}

export async function POST(request: Request) {
  if (request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase() !== "application/json") {
    return failure(null, -32600, "Use application/json", 415);
  }
  let value: unknown;
  try {
    value = await readRequest(request);
  } catch (error) {
    return error instanceof RangeError ? failure(null, -32600, "Request too large", 413) : failure(null, -32700, "Parse error", 400);
  }
  if (!isObject(value) || value.jsonrpc !== "2.0" || typeof value.method !== "string" ||
      (typeof value.id !== "string" && (typeof value.id !== "number" || !Number.isSafeInteger(value.id)))) {
    return failure(null, -32600, "Invalid Request", 400);
  }
  const id = value.id;
  if (request.headers.get("A2A-Version") !== "1.0") {
    return failure(id, -32009, "Use A2A-Version: 1.0");
  }
  switch (value.method) {
    case "SendMessage": break;
    case "ListTasks": return reply(id, { result: { tasks: [], nextPageToken: "", totalSize: 0 } });
    case "GetTask":
    case "CancelTask": return failure(id, -32001, "Task not found");
    case "SendStreamingMessage":
    case "SubscribeToTask": return failure(id, -32004, "Streaming is unavailable");
    case "CreateTaskPushNotificationConfig":
    case "GetTaskPushNotificationConfig":
    case "ListTaskPushNotificationConfigs":
    case "DeleteTaskPushNotificationConfig": return failure(id, -32003, "Push notifications are unavailable");
    case "GetExtendedAgentCard": return failure(id, -32007, "No extended agent card is configured");
    default: return failure(id, -32601, "Method not found");
  }
  const params = value.params;
  const message = isObject(params) ? params.message : undefined;
  if (!isObject(message) || message.role !== "ROLE_USER" || typeof message.messageId !== "string" || !message.messageId.trim() ||
      !Array.isArray(message.parts) || message.parts.length === 0 || message.parts.length > 16 ||
      (message.contextId !== undefined && (typeof message.contextId !== "string" || !/^[0-9a-f-]{36}$/i.test(message.contextId)))) {
    return failure(id, -32602, "Expected a ROLE_USER message with text parts");
  }
  if (message.taskId !== undefined) return failure(id, -32001, "Task not found");
  const configuration = isObject(params) ? params.configuration : undefined;
  if (isObject(configuration) && configuration.pushNotificationConfig !== undefined) {
    return failure(id, -32003, "Push notifications are unavailable");
  }
  if (isObject(configuration) && configuration.acceptedOutputModes !== undefined &&
      (!Array.isArray(configuration.acceptedOutputModes) || !configuration.acceptedOutputModes.some(mode => ["text/plain", "text/*", "*/*"].includes(mode)))) {
    return failure(id, -32005, "The available output mode is text/plain");
  }
  const pieces: string[] = [];
  for (const part of message.parts) {
    if (!isObject(part) || typeof part.text !== "string" || "url" in part || "raw" in part || "data" in part ||
        (part.mediaType !== undefined && part.mediaType !== "text/plain")) {
      return failure(id, -32005, "Use text/plain parts");
    }
    pieces.push(part.text);
  }
  const matches = topics.filter(({ match }) => match.test(pieces.join(" ")));
  const answer = ["DBRaft public documentation: https://dbraft.com/llms.txt", ...matches.map(({ text }) => text)].join("\n");
  return reply(id, { result: { message: { messageId: crypto.randomUUID(), contextId: message.contextId ?? crypto.randomUUID(), role: "ROLE_AGENT", parts: [{ text: answer }] } } });
}
