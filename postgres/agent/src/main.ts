import { loadConfig } from "./config";
import { runForever } from "./index";
import { openSlot, openSource } from "./postgres";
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
    `ROOTKey PostgreSQL connector started: tables=[${tables}] capture=${cfg.captureMode} ` +
      `poll=${cfg.pollIntervalSeconds}s api=${cfg.rootkeyApiUrl}${cfg.rootkeyRecordsPath}` +
      (cfg.sendSourceCommittedAt ? " source_committed_at=on" : ""),
  );

  try {
    await runForever(
      cfg,
      {
        openSource: () => openSource(cfg.postgres),
        store,
        openSlot: () => openSlot(cfg.replication),
        post: (apiKey, source, records) =>
          postRecords(
            { apiUrl: cfg.rootkeyApiUrl, recordsPath: cfg.rootkeyRecordsPath },
            apiKey,
            source,
            records,
          ),
      },
      stop.signal,
    );
  } finally {
    store.close();
  }
}

main().catch((err) => {
  // Reached only for startup errors (bad configuration, unwritable state dir).
  console.error(`rootkey.connector.fatal: reason="${err instanceof Error ? err.message : err}"`);
  process.exit(1);
});
