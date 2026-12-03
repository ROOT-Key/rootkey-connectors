import { FatalError, PermanentError } from "./errors";
import type { SourceRecord } from "./schema";

export interface UploadConfig {
  apiUrl: string;
  apiKey: string;
  recordsPath: string;
  timeoutMs?: number;
}

// Identifies where a batch of records came from. One batch always belongs to
// exactly one source table.
export interface RecordSource {
  type: "oracle";
  database: string;
  schema: string;
  table: string;
  keyColumns: string[];
}

export type PostRecords = (source: RecordSource, records: SourceRecord[]) => Promise<void>;

/**
 * POST one batch of records to the ROOTKey connector records endpoint.
 *
 *   POST {apiUrl}{recordsPath}
 *   x-api-key: <Connector API Key>
 *   Content-Type: application/json
 *
 *   { "source": { type, database, schema, table, keyColumns },
 *     "records": [ { key, hash, scn, data }, … ] }
 *
 * Resolves on any 2xx. Otherwise throws, and the error type tells the caller
 * what to do:
 *   - FatalError      401/403/404 — the connector is misconfigured; stop.
 *   - PermanentError  other 4xx   — this payload will never be accepted.
 *   - Error           408/425/429/5xx or network failure — retry later.
 */
export async function postRecords(
  config: UploadConfig,
  source: RecordSource,
  records: SourceRecord[],
): Promise<void> {
  const url = `${config.apiUrl}${config.recordsPath}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "x-api-key": config.apiKey,
      "Content-Type": "application/json",
      "User-Agent": "rootkey-oracle-connector",
    },
    body: JSON.stringify({ source, records }),
    signal: AbortSignal.timeout(config.timeoutMs ?? 60_000),
  });

  if (res.status >= 200 && res.status < 300) {
    // Drain the body so the connection can be reused.
    await res.text();
    return;
  }

  const body = (await res.text()).slice(0, 500);
  const what = `${res.status} from ${config.recordsPath}: ${body}`;
  if (res.status === 401 || res.status === 403 || res.status === 404) {
    throw new FatalError(`ROOTKey API rejected the connector with ${what}`);
  }
  if (res.status === 408 || res.status === 425 || res.status === 429 || res.status >= 500) {
    throw new Error(`Transient ROOTKey API failure ${what}`);
  }
  throw new PermanentError(`ROOTKey API rejected the records with ${what}`);
}
