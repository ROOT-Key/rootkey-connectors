import * as net from "net";
import * as tls from "tls";
import type { ConnectionConfig } from "./config";
import { RefusedError } from "./errors";

// How long the TLS preflight waits for the handshake. A TLS port answers in
// milliseconds; a port that does not speak TLS never answers.
export const TLS_PREFLIGHT_TIMEOUT_MS = 10_000;

/**
 * Before a TLS logon: does `host:port` speak TLS at all?
 *
 * The Db2 CLI, told to use TLS on a plain-text port, blocks in its logon call
 * without end (tested; no keyword stops it) and the agent could then only end
 * itself after the 90-second deadline. A plain Db2 port that receives the first
 * bytes of a TLS handshake neither answers nor closes, so this opens its own
 * connection, offers a TLS handshake and waits a few seconds. It sends no
 * credentials and it does not judge the certificate (the driver does that, with
 * DB2_SSL_CERT_FILE); the only question is "does a TLS handshake complete".
 */
export function tlsPreflight(host: string, port: number, timeoutMs = TLS_PREFLIGHT_TIMEOUT_MS): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let done = false;
    const finish = (err?: Error): void => {
      if (done) return;
      done = true;
      socket.destroy();
      if (err) reject(err);
      else resolve();
    };
    const notTls = (why: string): Error =>
      new RefusedError(
        `DB2_SSL is on (the default), but ${host}:${port} did not complete a TLS handshake (${why}). ` +
          "It is most likely a plain-text Db2 port: use the port of the server's TLS listener (its SSL_SVCENAME) as DB2_PORT, " +
          "or, if the link really is unencrypted, set DB2_SSL=false and accept that the rows and the password then travel in clear text.",
      );
    const socket = tls.connect({
      host,
      port,
      // Only a handshake is asked for; the certificate is judged by the driver.
      rejectUnauthorized: false,
      minVersion: "TLSv1.2",
      ...(net.isIP(host) ? {} : { servername: host }),
    });
    socket.setTimeout(timeoutMs, () => finish(notTls(`no answer within ${Math.round(timeoutMs / 1000)} s`)));
    socket.once("secureConnect", () => finish());
    socket.once("error", (err: NodeJS.ErrnoException) => {
      const code = err.code ?? err.message;
      if (["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ETIMEDOUT"].includes(String(err.code))) {
        finish(new Error(`cannot reach the Db2 server at ${host}:${port}: ${code}`));
      } else {
        finish(notTls(String(code)));
      }
    });
    socket.once("close", () => finish(notTls("the server closed the connection")));
  });
}

/**
 * A failed TLS logon, in words. The driver reports an untrusted certificate as
 * SQL30081N with code 414 and a host name that the certificate does not carry as
 * SQL20576N; both are named, with the settings that cause them. The original
 * message stays in the text.
 */
export function explainTlsError(err: unknown, cfg: ConnectionConfig): Error {
  const message = err instanceof Error ? err.message : String(err);
  if (!cfg.ssl) return err instanceof Error ? err : new Error(message);
  let hint: string | undefined;
  if (/SQL20576N/.test(message)) {
    hint =
      `the TLS connection was refused: most likely the server certificate does not name "${cfg.host}" ` +
      "(its subject alternative names must include the host name or address in DB2_HOST)";
  } else if (/SQL30081N/.test(message) && /"SSL"/.test(message) && /"414"/.test(message)) {
    hint =
      "the TLS connection was refused: most likely the server certificate is not signed by a certificate authority the client trusts" +
      (cfg.certFile ? ` (it checked ${cfg.certFile})` : " (DB2_SSL_CERT_FILE is not set: only the driver's own default trust applies)") +
      "; point DB2_SSL_CERT_FILE at the PEM file of the CA that signed it (or of the server certificate itself)";
  }
  if (!hint) return err instanceof Error ? err : new Error(message);
  return new Error(`${hint}. Driver message: ${message}`);
}
