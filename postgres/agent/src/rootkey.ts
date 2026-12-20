import { FatalError, PermanentError } from "./errors";
import type { WireRecord } from "./schema";

export interface UploadConfig {
  apiUrl: string;
  recordsPath: string;
  timeoutMs?: number;
}

// Identifies where a batch of records came from. One batch always belongs to
// exactly one source table.
export interface RecordSource {
  type: "postgres";
  database: string;
  schema: string;
  table: string;
  keyColumns: string[];
}

// `apiKey` is the Connector API Key of the source table's own connector.
export type PostRecords = (
  apiKey: string,
  source: RecordSource,
  records: WireRecord[],
) => Promise<void>;

/**
 * POST one batch of records to the ROOTKey connector records endpoint.
 *
 *   POST {apiUrl}{recordsPath}
 *   x-api-key: <Connector API Key>
 *   Content-Type: application/json
 *
 *   { "source": { type, database, schema, table, keyColumns },
 *     "records": [ { operation: "upsert", key, hash, scn, data, sourceCommittedAt? },
 *                  { operation: "delete", key, scn, sourceCommittedAt? }, … ] }
 *
 * `sourceCommittedAt` (ISO 8601 UTC) is optional and informational. Sent only
 * when the operator turned SEND_SOURCE_COMMITTED_AT on, and then on every
 * operation: the commit time on the source database's clock where the agent
 * knows it, else the time the agent saw the change (an upper bound of it).
 *
 * The API applies the records in array order and every operation is
 * idempotent, so a batch can be re-sent — whole or in part — safely.
 *
 * Resolves on any 2xx. Otherwise throws, and the error type tells the caller
 * what to do:
 *   - FatalError      401/403/404/410 — the connector itself is refused (bad
 *                     key, wrong connector type, wrong endpoint, its ROOTKey
 *                     table deleted or paused); stop.
 *   - PermanentError  other 4xx — this payload will never be accepted as it
 *                     is. 400: a record in it is refused (the ones before it
 *                     were applied). 413: the body is over the API's 5 MB
 *                     limit and nothing was applied. In both cases the caller
 *                     splits the batch and tries the halves.
 *   - Error           408/425/429/5xx or network failure — retry later.
 */
export async function postRecords(
  config: UploadConfig,
  apiKey: string,
  source: RecordSource,
  records: WireRecord[],
): Promise<void> {
  const url = `${config.apiUrl}${config.recordsPath}`;
  const res = await fetch(url, {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "Content-Type": "application/json",
      "User-Agent": "rootkey-postgres-connector",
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
  if (res.status === 401 || res.status === 403 || res.status === 404 || res.status === 410) {
    throw new FatalError(`ROOTKey API rejected the connector with ${what}`);
  }
  if (res.status === 408 || res.status === 425 || res.status === 429 || res.status >= 500) {
    throw new Error(`Transient ROOTKey API failure ${what}`);
  }
  throw new PermanentError(`ROOTKey API rejected the records with ${what}`);
}
