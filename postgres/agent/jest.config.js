/** @type {import('jest').Config} */
module.exports = {
  preset: "ts-jest",
  testEnvironment: "node",
  testMatch: ["**/src/**/*.test.ts"],
  collectCoverage: true,
  // postgres.ts is the thin I/O wrapper around the node-postgres driver. It is
  // exercised against a real database (see README → "Verification"), not by
  // mocks — a mocked driver would only assert that we call the mock.
  collectCoverageFrom: ["src/**/*.ts", "!src/**/*.test.ts", "!src/postgres.ts", "!src/main.ts", "!src/testkit.ts"],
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
