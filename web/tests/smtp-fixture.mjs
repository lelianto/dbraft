// A disposable SMTP server with its own certificate authority, for exercising the real TLS and SMTP exchange.
import {execFileSync} from "node:child_process";
import {mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {createServer} from "node:net";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {TLSSocket, createSecureContext, createServer as createTLSServer} from "node:tls";

export const openssl = ["openssl", "C:\\Program Files\\Git\\usr\\bin\\openssl.exe"].find(bin => {
  try {
    execFileSync(bin, ["version"], {stdio: "ignore"});
    return true;
  } catch {
    return false;
  }
});

export function certificates() {
  const dir = mkdtempSync(join(tmpdir(), "dbraft-smtp-"));
  const run = (...args) => execFileSync(openssl, args, {cwd: dir, stdio: "ignore"});
  writeFileSync(join(dir, "ext.cnf"), "subjectAltName=DNS:localhost,IP:127.0.0.1\n");
  for (const name of ["ca", "other-ca"]) {
    run("req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1", "-subj", "/CN=dbraft-test-" + name,
      "-keyout", name + ".key", "-out", name + ".crt");
  }
  run("req", "-newkey", "rsa:2048", "-nodes", "-subj", "/CN=localhost", "-keyout", "server.key", "-out", "server.csr");
  run("x509", "-req", "-in", "server.csr", "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-days", "1",
    "-extfile", "ext.cnf", "-out", "server.crt");
  const read = name => readFileSync(join(dir, name), "utf8");
  const result = {ca: read("ca.crt"), otherCA: read("other-ca.crt"), key: read("server.key"), cert: read("server.crt")};
  rmSync(dir, {recursive: true, force: true});
  return result;
}

// Scripted SMTP server. Each `behavior` field changes one step and is read at
// the time of the command, so a test can change it between deliveries.
export async function smtpServer(t, certs, behavior = {}) {
  const sessions = [];
  const secure = createSecureContext({key: certs.key, cert: certs.cert});
  const handle = socket => {
    const session = {lines: [], data: "", tls: socket instanceof TLSSocket};
    sessions.push(session);
    const index = sessions.length;
    let buffer = "";
    let inData = false;
    let out = socket;
    const reply = line => out.write(line + "\r\n");
    const onLine = line => {
      session.lines.push(line);
      if (inData) {
        if (line === ".") {
          inData = false;
          if (behavior.dropAfterData) out.destroy();
          else if (behavior.sevenBitOnly && session.data.split("\n").some(part => part.length > 998 || /[^\x00-\x7f]/.test(part))) {
            reply("554 Expected 7-bit data and SMTP line lengths");
          } else reply(behavior.dataReply ?? "250 2.0.0 queued");
        } else session.data += line + "\n";
        return;
      }
      const verb = line.split(" ")[0].toUpperCase();
      if (verb === "EHLO") {
        const extensions = [...(!session.tls && behavior.starttls !== false ? ["STARTTLS"] : []), ...(session.tls ? ["AUTH PLAIN LOGIN"] : [])];
        if (!behavior.sevenBitOnly) extensions.push("8BITMIME");
        const lines = ["localhost", ...extensions];
        out.write(lines.map((item, i) => "250" + (i === lines.length - 1 ? " " : "-") + item).join("\r\n") + "\r\n");
      } else if (verb === "STARTTLS") {
        reply("220 2.0.0 ready");
        socket.removeAllListeners("data");
        const upgraded = new TLSSocket(socket, {isServer: true, secureContext: secure});
        session.tls = true;
        out = upgraded;
        listen(upgraded);
      } else if (verb === "AUTH") {
        session.auth = Buffer.from(line.split(" ")[2] ?? "", "base64").toString();
        reply(behavior.authReply ?? "235 2.7.0 accepted");
      } else if (verb === "MAIL") reply("250 2.1.0 ok");
      else if (verb === "RCPT") reply("250 2.1.5 ok");
      else if (verb === "DATA") {
        inData = true;
        reply("354 end with .");
      } else if (verb === "QUIT") {
        reply("221 bye");
        out.end();
      } else reply("502 5.5.2 unknown");
    };
    const listen = stream => stream.on("data", chunk => {
      buffer += chunk.toString("latin1");
      let end;
      while ((end = buffer.indexOf("\r\n")) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 2);
        onLine(line);
      }
    }).on("error", () => {});
    listen(socket);
    const greeting = typeof behavior.greeting === "function" ? behavior.greeting(index) : behavior.greeting;
    if (greeting !== null) reply(greeting ?? "220 localhost ESMTP");
  };
  const server = behavior.implicit ? createTLSServer({key: certs.key, cert: certs.cert}, handle) : createServer(handle);
  server.listen(0, "127.0.0.1");
  await new Promise(resolve => server.once("listening", resolve));
  t.after(() => new Promise(resolve => server.close(resolve)));
  return {sessions, port: server.address().port, behavior};
}
