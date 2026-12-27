// The Db2 CLI driver reads its client code page from the real process
// environment. Jest gives every test file its own copy of process.env, and a
// write to that copy never reaches the driver, so it is set here, in the
// process that starts the workers (the agent itself sets it in db2.ts).
process.env.DB2CODEPAGE = "1208";

/** @type {import('jest').Config} */
module.exports = {
  preset: "ts-jest",
  testEnvironment: "node",
  testMatch: ["**/src/**/*.test.ts"],
  collectCoverage: true,
  // db2.ts is the thin I/O wrapper around the ibm_db driver. It is exercised
  // against a real Db2 server by the integration tests (src/integration.test.ts,
  // skipped when no server is configured — see README → "Development"), not by
  // mocks: a mocked driver would only assert that we call the mock.
  collectCoverageFrom: ["src/**/*.ts", "!src/**/*.test.ts", "!src/db2.ts", "!src/main.ts", "!src/testkit.ts"],
  coverageReporters: ["text", "lcov", "json-summary"],
  coverageThreshold: {
    global: {
      lines: 90,
      functions: 90,
      branches: 80,
      statements: 90,
    },
  },
};
