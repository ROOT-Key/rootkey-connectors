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
