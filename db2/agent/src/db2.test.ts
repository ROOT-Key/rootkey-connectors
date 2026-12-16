import type { ConnectionConfig } from "./config";

// The driver is replaced: the CI runner has no libxml2, and what is tested here
// is what the agent asks of it, not the driver.
const open = jest.fn();
jest.mock("ibm_db", () => ({ open: (...args: unknown[]) => open(...args) }), { virtual: true });

import { connectionString, openSource } from "./db2";
import { RefusedError } from "./errors";

const CFG: ConnectionConfig = { host: "db.example.com", port: 50001, database: "BANKDB", user: "rkconn", password: "pw", ssl: true, platform: "auto" };

beforeEach(() => open.mockReset());

describe("connectionString", () => {
  it("asks for TLS, host name checking and the certificate file when TLS is on", () => {
    const s = connectionString({ ...CFG, certFile: "/run/secrets/db2_server_cert" });
    expect(s).toContain("SECURITY=SSL;");
    expect(s).toContain("SSLServerCertificate=/run/secrets/db2_server_cert;");
    expect(s).toContain("SSLClientHostnameValidation=BASIC;");
    expect(s).toContain("PORT=50001;");
  });

  it("leaves the certificate file out when none is set, and never relaxes the checks", () => {
    const s = connectionString(CFG);
    expect(s).toContain("SECURITY=SSL;");
    expect(s).not.toContain("SSLServerCertificate");
    expect(s).toContain("SSLClientHostnameValidation=BASIC;");
    expect(s).not.toMatch(/SSLClientHostnameValidation=OFF/i);
  });

  it("carries no TLS keyword at all when TLS is off", () => {
    const s = connectionString({ ...CFG, ssl: false });
    expect(s).not.toMatch(/SECURITY|SSL/);
  });
});

describe("openSource with TLS", () => {
  it("fails closed: when the preflight refuses, the driver is never called, so nothing falls back to plain text", async () => {
    const preflight = jest.fn().mockRejectedValue(new RefusedError("DB2_SSL is on (the default), but h:1 did not complete a TLS handshake"));
    await expect(openSource(CFG, { tlsPreflight: preflight })).rejects.toThrow(/did not complete a TLS handshake/);
    expect(preflight).toHaveBeenCalledWith("db.example.com", 50001);
    expect(open).not.toHaveBeenCalled();
  });

  it("opens the driver with SECURITY=SSL after the preflight passes", async () => {
    const preflight = jest.fn().mockResolvedValue(undefined);
    open.mockRejectedValue(new Error("stop here"));
    await expect(openSource(CFG, { tlsPreflight: preflight })).rejects.toThrow("stop here");
    expect(open).toHaveBeenCalledTimes(1);
    expect(String(open.mock.calls[0][0])).toContain("SECURITY=SSL;");
  });

  it("does no preflight and sends no TLS keyword with DB2_SSL=false", async () => {
    const preflight = jest.fn();
    open.mockRejectedValue(new Error("stop here"));
    await expect(openSource({ ...CFG, ssl: false }, { tlsPreflight: preflight })).rejects.toThrow("stop here");
    expect(preflight).not.toHaveBeenCalled();
    expect(String(open.mock.calls[0][0])).not.toMatch(/SSL/);
  });

  it("explains an untrusted certificate from the driver, and does not retry without TLS", async () => {
    const preflight = jest.fn().mockResolvedValue(undefined);
    open.mockRejectedValue(new Error('SQL30081N ... "SSL" ... "sqlccSSLSocketSetup" ... "414"'));
    await expect(openSource(CFG, { tlsPreflight: preflight })).rejects.toThrow(/not signed by a certificate authority the client trusts/);
    expect(open).toHaveBeenCalledTimes(1);
  });
});
