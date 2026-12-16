import { spawnSync } from "child_process";
import * as fs from "fs";
import * as net from "net";
import * as os from "os";
import * as path from "path";
import * as tls from "tls";
import type { ConnectionConfig } from "./config";
import { RefusedError } from "./errors";
import { explainTlsError, tlsPreflight } from "./tls";

const CFG: ConnectionConfig = { host: "db.example.com", port: 50001, database: "D", user: "u", password: "p", ssl: true, platform: "auto" };

// A self-signed certificate for the local TLS server, made with the openssl
// command. No key is kept in the repository.
function makeCertificate(dir: string): { key: string; cert: string } | undefined {
  const key = path.join(dir, "k.pem");
  const cert = path.join(dir, "c.pem");
  const r = spawnSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "1", "-subj", "/CN=localhost"], {
    stdio: "ignore",
  });
  if (r.status !== 0) return undefined;
  return { key: fs.readFileSync(key, "utf-8"), cert: fs.readFileSync(cert, "utf-8") };
}

function listen(server: net.Server): Promise<number> {
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve((server.address() as net.AddressInfo).port)));
}

describe("tlsPreflight", () => {
  const servers: net.Server[] = [];
  const sockets: net.Socket[] = [];
  let dir: string;
  let material: { key: string; cert: string } | undefined;

  beforeAll(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "rk-tlspre-"));
    material = makeCertificate(dir);
  });
  afterAll(() => fs.rmSync(dir, { recursive: true, force: true }));
  afterEach(() => {
    for (const s of sockets.splice(0)) s.destroy();
    for (const s of servers.splice(0)) s.close();
  });

  const track = <T extends net.Server>(server: T): T => {
    server.on("connection", (s) => sockets.push(s));
    servers.push(server);
    return server;
  };

  it("passes when the port completes a TLS handshake, without judging the certificate", async () => {
    if (!material) {
      console.warn("tlsPreflight handshake test skipped: the openssl command is not available");
      return;
    }
    const port = await listen(track(tls.createServer({ key: material.key, cert: material.cert }, (s) => s.on("error", () => undefined))));
    // The certificate is self-signed and names no host: still passes, because
    // verifying it is the driver's job.
    await expect(tlsPreflight("127.0.0.1", port, 3000)).resolves.toBeUndefined();
  });

  it("refuses a port that accepts the connection and never answers, in seconds and with the likely cause", async () => {
    const port = await listen(track(net.createServer(() => undefined)));
    const started = Date.now();
    const err = await tlsPreflight("127.0.0.1", port, 300).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(RefusedError);
    expect(err?.message).toContain(`127.0.0.1:${port} did not complete a TLS handshake (no answer within`);
    expect(err?.message).toContain("most likely a plain-text Db2 port");
    expect(err?.message).toContain("SSL_SVCENAME");
    expect(err?.message).toContain("DB2_SSL=false");
    expect(Date.now() - started).toBeLessThan(3000);
  });

  it("refuses a port that closes the connection", async () => {
    const port = await listen(track(net.createServer((s) => s.destroy())));
    await expect(tlsPreflight("127.0.0.1", port, 3000)).rejects.toThrow(/did not complete a TLS handshake/);
  });

  it("refuses a port that answers in plain text", async () => {
    const port = await listen(track(net.createServer((s) => s.end("HTTP/1.1 400 Bad Request\r\n\r\n"))));
    const err = await tlsPreflight("127.0.0.1", port, 3000).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err).toBeInstanceOf(RefusedError);
    expect(err?.message).toMatch(/did not complete a TLS handshake \((ERR_SSL_|ECONNRESET|the server closed)/);
  });

  it("reports an unreachable port as that, not as a plain-text port", async () => {
    const probe = net.createServer();
    const port = await listen(probe);
    await new Promise((resolve) => probe.close(resolve));
    const err = await tlsPreflight("127.0.0.1", port, 3000).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err).not.toBeInstanceOf(RefusedError);
    expect(err?.message).toBe(`cannot reach the Db2 server at 127.0.0.1:${port}: ECONNREFUSED`);
  });

  it("reports an unknown host name as unreachable", async () => {
    const err = await tlsPreflight("no-such-host.invalid", 50001, 5000).then(
      () => undefined,
      (e: unknown) => e as Error,
    );
    expect(err).not.toBeInstanceOf(RefusedError);
    expect(err?.message).toMatch(/^cannot reach the Db2 server at no-such-host\.invalid:50001: (ENOTFOUND|EAI_AGAIN)/);
  });
});

describe("explainTlsError", () => {
  const sslError = (code: string): Error =>
    new Error(
      `[IBM][CLI Driver] SQL30081N A communication error has been detected. Communication protocol being used: "SSL". ` +
        `Communication API being used: "SOCKETS". Location where the error was detected: "". ` +
        `Communication function detecting the error: "sqlccSSLSocketSetup". Protocol specific error code(s): "${code}".`,
    );

  it("names an untrusted certificate and the setting that fixes it, keeping the driver text", () => {
    const e = explainTlsError(sslError("414"), { ...CFG, certFile: "/run/secrets/ca.pem" });
    expect(e.message).toContain("most likely the server certificate is not signed by a certificate authority the client trusts");
    expect(e.message).toContain("it checked /run/secrets/ca.pem");
    expect(e.message).toContain("Driver message: [IBM][CLI Driver] SQL30081N");
  });

  it("says so when no certificate file is set", () => {
    const e = explainTlsError(sslError("414"), CFG);
    expect(e.message).toContain("DB2_SSL_CERT_FILE is not set");
  });

  it("names a certificate that does not carry the host", () => {
    const e = explainTlsError(
      new Error('[IBM][CLI Driver] SQL20576N The command or operation failed because a TLS connection could not be established with reason "1" and additional information "127.0.0.2". SQLSTATE=08001'),
      CFG,
    );
    expect(e.message).toContain('does not name "db.example.com"');
    expect(e.message).toContain("subject alternative names");
  });

  it("leaves every other error, and every error with TLS off, as it was", () => {
    const other = new Error("SQL30082N Security processing failed with reason \"24\" (\"USERNAME AND/OR PASSWORD INVALID\")");
    expect(explainTlsError(other, CFG)).toBe(other);
    const plain = sslError("414");
    expect(explainTlsError(plain, { ...CFG, ssl: false })).toBe(plain);
    expect(explainTlsError("text", CFG).message).toBe("text");
  });
});
