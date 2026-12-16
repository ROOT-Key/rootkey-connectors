import { loadConfig, startupWarnings } from "./config";
import { openSource } from "./db2";
import { RefusedError } from "./errors";
import { preflight, runForever } from "./index";
import { postRecords } from "./rootkey";
import { StateStore } from "./state";

async function main(): Promise<void> {
  // Everything the agent writes (state database, dead-letter file) is readable
  // by its own user only.
  process.umask(0o077);
  const cfg = loadConfig();
  const store = new StateStore(cfg.stateDir);

  const stop = new AbortController();
  for (const sig of ["SIGTERM", "SIGINT"] as const) {
    process.on(sig, () => {
      console.log(`Received ${sig}, stopping after the current cycle`);
      stop.abort();
    });
  }

  const tables = cfg.tables.map((t) => `${t.schema}.${t.table}`).join(", ");
  console.log(
    `ROOTKey Db2 connector started: tables=[${tables}] capture=${cfg.captureMode} ` +
      `poll=${cfg.pollIntervalSeconds}s platform=${cfg.db2.platform} tls=${cfg.db2.ssl ? "on" : "OFF"} ` +
      `scan_max_rows_per_second=${cfg.scanMaxRowsPerSecond || "unlimited"} api=${cfg.rootkeyApiUrl}${cfg.rootkeyRecordsPath}`,
  );

  for (const warning of startupWarnings(cfg)) console.warn(warning);

  const deps = {
    openSource: () => openSource(cfg.db2),
    store,
    post: (apiKey: string, source: Parameters<typeof postRecords>[2], records: Parameters<typeof postRecords>[3]) =>
      postRecords({ apiUrl: cfg.rootkeyApiUrl, recordsPath: cfg.rootkeyRecordsPath }, apiKey, source, records),
  };

  try {
    await preflight(cfg, deps);
    await runForever(cfg, deps, stop.signal);
  } finally {
    store.close();
  }
}

main().catch((err) => {
  // Reached only for startup errors: bad configuration, a platform or table
  // the agent refuses, an unwritable state directory.
  const refused = err instanceof RefusedError ? " refused=true" : "";
  console.error(`rootkey.connector.fatal:${refused} reason="${err instanceof Error ? err.message : err}"`);
  process.exit(1);
});
