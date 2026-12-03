import { FatalError, PermanentError } from "./errors";
import { postRecords, RecordSource } from "./rootkey";

const CONFIG = { apiUrl: "https://api.test.rootkey.ai", apiKey: "rk-key", recordsPath: "/api-v1/connectors/records/" };
const SOURCE: RecordSource = {
  type: "oracle",
  database: "ORCLPDB1",
  schema: "HR",
  table: "EMPLOYEES",
  keyColumns: ["ID"],
};
const RECORDS = [{ key: "1", hash: "sha256:aa", scn: "10", data: { ID: 1, NAME: "Ana" } }];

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
    const mock = mockFetch(201, '{"ok":true}');
    await postRecords(CONFIG, SOURCE, RECORDS);

    expect(mock).toHaveBeenCalledTimes(1);
    const [url, init] = mock.mock.calls[0];
    expect(url).toBe("https://api.test.rootkey.ai/api-v1/connectors/records/");
    expect(init.method).toBe("POST");
    expect(init.headers).toMatchObject({
      "x-api-key": "rk-key",
      "Content-Type": "application/json",
    });
    expect(JSON.parse(init.body)).toEqual({ source: SOURCE, records: RECORDS });
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it.each([401, 403, 404])("throws FatalError on %i", async (status) => {
    mockFetch(status, "nope");
    await expect(postRecords(CONFIG, SOURCE, RECORDS)).rejects.toThrow(FatalError);
  });

  it.each([400, 409, 413, 422])("throws PermanentError on %i", async (status) => {
    mockFetch(status, "bad record");
    await expect(postRecords(CONFIG, SOURCE, RECORDS)).rejects.toThrow(PermanentError);
  });

  it.each([408, 425, 429, 500, 503])("throws a retriable error on %i", async (status) => {
    mockFetch(status, "later");
    const err = await postRecords(CONFIG, SOURCE, RECORDS).catch((e) => e);
    expect(err).toBeInstanceOf(Error);
    expect(err).not.toBeInstanceOf(FatalError);
    expect(err).not.toBeInstanceOf(PermanentError);
    expect(err.message).toContain(`Transient ROOTKey API failure ${status}`);
  });

  it("truncates the response body in the error and never includes the API key", async () => {
    mockFetch(400, "x".repeat(5000));
    const err = await postRecords(CONFIG, SOURCE, RECORDS).catch((e) => e);
    expect(err.message.length).toBeLessThan(700);
    expect(err.message).not.toContain("rk-key");
  });

  it("propagates network failures and honours the timeout", async () => {
    globalThis.fetch = jest.fn((_url, init) => {
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason));
      });
    }) as unknown as typeof fetch;
    await expect(postRecords({ ...CONFIG, timeoutMs: 10 }, SOURCE, RECORDS)).rejects.toThrow();
  });
});
