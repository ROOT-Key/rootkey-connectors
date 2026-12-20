import { loadConfig } from "./config";
import { runForever } from "./index";
import { openLogMiner } from "./logminer";
import { openSource } from "./oracle";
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
    `ROOTKey Oracle connector started: tables=[${tables}] capture=${cfg.captureMode} ` +
      `poll=${cfg.pollIntervalSeconds}s ` +
      `full_scan=${cfg.fullScanIntervalMinutes}min api=${cfg.rootkeyApiUrl}${cfg.rootkeyRecordsPath}`,
  );
  if (cfg.sendSourceCommittedAt) {
    // rowscn mode has no commit time: the time sent is when the agent saw the
    // change. Say so rather than let the setting look more exact than it is.
    console.log(
      cfg.captureMode === "logminer"
        ? "source_committed_at=on (COMMIT_TIMESTAMP of the mined change)"
        : "source_committed_at=on in CAPTURE_MODE=rowscn: the agent has no commit time, so the time sent is when it saw the change",
    );
  }

  try {
    await runForever(
      cfg,
      {
        openSource: () => openSource(cfg.oracle),
        store,
        openMiner: () => openLogMiner(cfg),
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
