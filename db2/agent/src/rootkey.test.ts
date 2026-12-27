import { FatalError, PermanentError } from "./errors";
import { postRecords, RecordSource } from "./rootkey";
import type { WireRecord } from "./schema";

const CONFIG = { apiUrl: "https://api.test.rootkey.ai", recordsPath: "/api-v1/connectors/records" };
const KEY = "rk-key";
const SOURCE: RecordSource = {
  type: "db2",
  database: "appdb",
  schema: "APP",
  table: "ORDERS",
  keyColumns: ["ID"],
};
const RECORDS: WireRecord[] = [
  { operation: "upsert", key: "1", hash: "sha256:aa", scn: "2026-07-01 12:00:00.000000", data: { id: 1, name: "Ana" } },
  { operation: "delete", key: "2", scn: "2026-07-01 12:00:01.000000" },
];

const realFetch = globalThis.fetch;
afterEach(() => {
  globalThis.fetch = realFetch;
});

function mockFetch(status: number, body = ""): jest.Mock {
  const mock = jest.fn().mockResolvedValue(new Response(body, { status }));
  globalThis.fetch = mock as unknown as typeof fetch;
  return mock;
}

describe("postRecords", () => {
  it("posts the batch as JSON with the API key header", async () => {
    const mock = mockFetch(200, '{"results":[{"key":"1","status":"created"},{"key":"2","status":"deleted"}]}');
    await postRecords(CONFIG, KEY, SOURCE, RECORDS);

    expect(mock).toHaveBeenCalledTimes(1);
    const [url, init] = mock.mock.calls[0];
    expect(url).toBe("https://api.test.rootkey.ai/api-v1/connectors/records");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      "x-api-key": "rk-key",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(init.body)).toEqual({ source: SOURCE, records: RECORDS });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([401, 403, 404, 410])("throws FatalError on %i", async (status) => {
    mockFetch(status, "nope");
    await expect(postRecords(CONFIG, KEY, SOURCE, RECORDS)).rejects.toThrow(FatalError);
  });

  it.each([400, 409, 413, 422])("throws PermanentError on %i", async (status) => {
    mockFetch(status, "bad record");
    await expect(postRecords(CONFIG, KEY, SOURCE, RECORDS)).rejects.toThrow(PermanentError);
  });

  it.each([408, 425, 429, 500, 503])("throws a retriable error on %i", async (status) => {
    mockFetch(status, "later");
    const err = await postRecords(CONFIG, KEY, SOURCE, RECORDS).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(FatalError);
    expect(err).not.toBeInstanceOf(PermanentError);
    expect(err.message).toContain(`Transient ROOTKey API failure ${status}`);
  });

  it("truncates the response body in the error and never includes the API key", async () => {
    mockFetch(400, "x".repeat(5000));
    const err = await postRecords(CONFIG, KEY, SOURCE, RECORDS).catch((e) => e);
    expect(err.message.length).toBeLessThan(700);
    expect(err.message).not.toContain("rk-key");
  });

  it("propagates network failures and honours the timeout", async () => {
    globalThis.fetch = jest.fn((_url, init) => {
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason));
      });
    }) as unknown as typeof fetch;
    await expect(postRecords({ ...CONFIG, timeoutMs: 10 }, KEY, SOURCE, RECORDS)).rejects.toThrow();
  });
});
