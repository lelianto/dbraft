// Minimal SMTP submission client for alert email. It always uses TLS, verifies
// the server certificate, and sends credentials only inside TLS. Kept free of
// server state so it can be tested directly.
import {connect as connectTCP, isIP, type Socket} from "node:net";
import {connect as connectTLS, type ConnectionOptions, type TLSSocket} from "node:tls";

export type EmailSecurity = "tls" | "starttls";
export type EmailTarget = {
  channel: "email"; webhook: string; security: EmailSecurity; from: string; to: string[];
  username?: string; password?: string;
};
export type Mail = {subject: string; text: string; messageId: string};
export type MailResult = {delivered: boolean; code: number; attempts: number};
export type MailIO = {sleep: (ms: number) => Promise<unknown>; timeoutMs?: number; ca?: string};

const address = /^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]{1,64}@[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)+$/;
const hostname = /^(?=.{1,253}$)[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?)*$/;
const maxRecipients = 10;

function mailbox(value: unknown) {
  if (typeof value !== "string" || value.length > 320) return undefined;
  const named = /^([^<>"\p{Cc}]{0,100}?)\s*<([^<>\s]+)>$/u.exec(value.trim());
  const [name, addr] = named ? [named[1].trim(), named[2]] : ["", value.trim()];
  return address.test(addr) && addr.length <= 254 ? {name, addr} : undefined;
}

/** Validates form input or stored settings, and throws a message that is safe to show. */
export function emailTarget(input: Record<string, unknown>): EmailTarget {
  let {host, port} = input;
  const {security, username, password, from, to, webhook} = input;
  if (host === undefined && port === undefined && typeof webhook === "string") {
    const match = /^smtps?:\/\/([^/:]+):(\d{1,5})$/.exec(webhook);
    [host, port] = match ? [match[1], Number(match[2])] : [undefined, undefined];
  }
  if (typeof host !== "string" || !(hostname.test(host) || isIP(host) === 4)) throw Error("Enter the SMTP server host name without a port.");
  if (typeof port !== "number" || !Number.isSafeInteger(port) || port < 1 || port > 65535) throw Error("Enter an SMTP port between 1 and 65535.");
  if (security !== "tls" && security !== "starttls") throw Error("Choose TLS or STARTTLS. DBRaft does not send email without TLS.");
  const sender = mailbox(from);
  if (!sender) throw Error("Enter a valid sender email address.");
  const list = Array.isArray(to) ? to : typeof to === "string" ? to.split(",") : [];
  const recipients = list.map(item => typeof item === "string" ? item.trim() : "").filter(Boolean);
  if (!recipients.length || recipients.length > maxRecipients || recipients.some(item => !address.test(item) || item.length > 254)) {
    throw Error(`Enter 1 to ${maxRecipients} recipient email addresses separated by commas.`);
  }
  const target: EmailTarget = {channel: "email", webhook: `${security === "tls" ? "smtps" : "smtp"}://${host.toLowerCase()}:${port}`,
    security, from: sender.name ? `${sender.name} <${sender.addr}>` : sender.addr, to: recipients};
  if (username === undefined && password === undefined) return target;
  if (typeof username !== "string" || !/^[^\p{Cc}]{1,256}$/u.test(username) ||
      typeof password !== "string" || !/^[^\p{Cc}]{1,512}$/u.test(password)) {
    throw Error("Enter both the SMTP username and password, or neither.");
  }
  return {...target, username, password};
}

const oneLine = (value: string, limit: number) => value.replace(/[\r\n\t]+/g, " ").slice(0, limit);
// Encodes a header value so any character is safe, as RFC 2047 allows.
const headerText = (value: string) => /^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value).toString("base64")}?=`;

export function composeMessage(target: EmailTarget, mail: Mail, date = new Date()) {
  const sender = mailbox(target.from)!;
  const id = mail.messageId.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 100) || "alert";
  const headers = [
    `From: ${sender.name ? `${headerText(oneLine(sender.name, 100))} <${sender.addr}>` : sender.addr}`,
    `To: ${target.to.join(", ")}`,
    `Subject: ${headerText(oneLine(mail.subject, 200))}`,
    `Date: ${date.toUTCString()}`,
    `Message-ID: <${id}@dbraft.invalid>`,
    "MIME-Version: 1.0",
    "Content-Type: text/plain; charset=utf-8",
    "Content-Transfer-Encoding: 8bit",
    "Auto-Submitted: auto-generated",
  ];
  // Normalize line endings, keep lines within the SMTP limit, and dot-stuff.
  const body = mail.text.split(/\r\n|\r|\n/).map(line => line.slice(0, 900)).map(line => line.startsWith(".") ? "." + line : line);
  return [...headers, "", ...body].join("\r\n");
}

class SMTPError extends Error {
  readonly code: number;
  readonly permanent: boolean;
  constructor(code: number, permanent: boolean) {
    super("SMTP delivery failed");
    this.code = code;
    this.permanent = permanent;
  }
}

type Reply = {code: number; lines: string[]};

// Reads SMTP replies from a socket that can be replaced after STARTTLS.
class Session {
  private buffer = "";
  private waiting: Array<(reply: Reply) => void> = [];
  private replies: Reply[] = [];
  private pending: string[] = [];
  private failure?: Error;
  private failed: Array<(error: Error) => void> = [];

  socket: Socket | TLSSocket;

  constructor(socket: Socket | TLSSocket) {
    this.socket = socket;
    this.attach(socket);
  }

  attach(socket: Socket | TLSSocket) {
    this.socket = socket;
    this.buffer = "";
    socket.on("data", chunk => this.read(chunk.toString("utf8")));
    socket.on("error", error => this.fail(error));
    socket.on("close", () => this.fail(Error("connection closed")));
  }

  detach() {
    this.socket.removeAllListeners("data");
    this.socket.removeAllListeners("error");
    this.socket.removeAllListeners("close");
  }

  fail(error: Error) {
    if (this.failure) return;
    this.failure = error;
    for (const reject of this.failed) reject(error);
    this.failed = [];
    this.waiting = [];
  }

  private read(text: string) {
    this.buffer += text;
    if (this.buffer.length > 65536) return this.fail(Error("reply too long"));
    let end;
    while ((end = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, end).replace(/\r$/, "");
      this.buffer = this.buffer.slice(end + 1);
      const match = /^(\d{3})([- ]?)(.*)$/.exec(line);
      if (!match) return this.fail(Error("invalid reply"));
      this.pending.push(match[3]);
      if (match[2] !== "-") {
        const reply = {code: Number(match[1]), lines: this.pending};
        this.pending = [];
        const next = this.waiting.shift();
        if (next) {
          this.failed.shift();
          next(reply);
        } else this.replies.push(reply);
      }
    }
  }

  reply(): Promise<Reply> {
    const ready = this.replies.shift();
    if (ready) return Promise.resolve(ready);
    if (this.failure) return Promise.reject(this.failure);
    return new Promise((resolve, reject) => {
      this.waiting.push(resolve);
      this.failed.push(reject);
    });
  }

  async command(line: string, expected: number[], stage: "before" | "after" = "before") {
    this.socket.write(line + "\r\n");
    return this.expect(expected, stage);
  }

  async expect(expected: number[], stage: "before" | "after" = "before") {
    const reply = await this.reply();
    if (!expected.includes(reply.code)) {
      // A rejection after the message was handed over is final. Before that, 4xx replies are temporary.
      throw new SMTPError(reply.code, stage === "after" || reply.code >= 500);
    }
    return reply;
  }
}

const extensions = (reply: Reply) => reply.lines.slice(1).map(line => line.toUpperCase());

function tlsOptions(host: string, ca?: string) {
  return {host, servername: isIP(host) ? undefined : host, rejectUnauthorized: true, minVersion: "TLSv1.2" as const, ...(ca && {ca})};
}

// Completes the TLS handshake within the deadline. A certificate problem is permanent.
function secureConnect(options: ConnectionOptions, timeoutMs: number) {
  return new Promise<TLSSocket>((resolve, reject) => {
    const fail = (error: unknown) => {
      clearTimeout(timer);
      socket.destroy();
      reject(certificateError(error) ? new SMTPError(0, true) : error);
    };
    const timer = setTimeout(() => fail(Error("timeout")), timeoutMs);
    const socket = connectTLS(options, () => {
      clearTimeout(timer);
      socket.off("error", fail);
      resolve(socket);
    });
    socket.once("error", fail);
  });
}

// One SMTP transaction. Returns whether the message was handed to the server.
async function attempt(target: EmailTarget, message: string, io: MailIO, state: {sent: boolean}) {
  const [, server, port] = /^smtps?:\/\/([^/:]+):(\d{1,5})$/.exec(target.webhook)!;
  const timeoutMs = io.timeoutMs ?? 15_000;
  let session: Session | undefined;
  // The deadline covers the whole transaction, so a silent server cannot hold the monitor.
  const timer = setTimeout(() => session?.fail(Error("timeout")), timeoutMs);
  try {
    let socket: Socket | TLSSocket;
    if (target.security === "tls") {
      socket = await secureConnect({...tlsOptions(server, io.ca), port: Number(port)}, timeoutMs);
    } else {
      socket = connectTCP({host: server, port: Number(port)});
    }
    session = new Session(socket);
    await session.expect([220]);
    let hello = await session.command("EHLO localhost", [250]);
    if (target.security === "starttls") {
      if (!extensions(hello).some(line => line === "STARTTLS")) throw new SMTPError(0, true);
      await session.command("STARTTLS", [220]);
      session.detach();
      session.attach(await secureConnect({...tlsOptions(server, io.ca), socket}, timeoutMs));
      hello = await session.command("EHLO localhost", [250]);
    }
    if (target.username !== undefined) {
      if (!extensions(hello).some(line => /^AUTH\b.*\bPLAIN\b/.test(line))) throw new SMTPError(0, true);
      const token = Buffer.from(`\0${target.username}\0${target.password}`).toString("base64");
      await session.command("AUTH PLAIN " + token, [235]);
    }
    await session.command(`MAIL FROM:<${mailbox(target.from)!.addr}>`, [250]);
    for (const recipient of target.to) await session.command(`RCPT TO:<${recipient}>`, [250, 251]);
    await session.command("DATA", [354]);
    session.socket.write(message + "\r\n.\r\n");
    state.sent = true;
    const accepted = await session.expect([250], "after");
    session.socket.write("QUIT\r\n");
    return accepted.code;
  } finally {
    clearTimeout(timer);
    session?.detach();
    session?.socket.destroy();
  }
}

function certificateError(error: unknown) {
  const code = (error as NodeJS.ErrnoException)?.code ?? "";
  return /CERT|SELF_SIGNED|UNABLE_TO|HOSTNAME|ERR_TLS|SSL/.test(code);
}

const maxAttempts = 3;

/**
 * Sends one message, retrying connection problems and temporary replies
 * briefly. It never retries once the message may have been accepted, and the
 * result carries no server text, which could echo credentials or addresses.
 */
export async function sendMail(input: EmailTarget, mail: Mail, io: MailIO): Promise<MailResult> {
  const target = emailTarget(input as unknown as Record<string, unknown>);
  const message = composeMessage(target, mail);
  for (let attempts = 1; ; attempts++) {
    const state = {sent: false};
    let code = 0;
    let permanent = false;
    try {
      code = await attempt(target, message, io, state);
      return {delivered: true, code, attempts};
    } catch (error) {
      if (error instanceof SMTPError) ({code, permanent} = error);
      else permanent = certificateError(error);
    }
    if (permanent || state.sent || attempts === maxAttempts) return {delivered: false, code, attempts};
    await io.sleep(500 * 2 ** (attempts - 1));
  }
}
