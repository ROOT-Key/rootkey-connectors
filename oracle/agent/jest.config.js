/** @type {import('jest').Config} */
module.exports = {
  preset: "ts-jest",
  testEnvironment: "node",
  testMatch: ["**/src/**/*.test.ts"],
  collectCoverage: true,
  // oracle.ts is the thin I/O wrapper around the node-oracledb driver. It is
  // exercised against a real database (see README → "Testing"), not by mocks —
  // a mocked driver would only assert that we call the mock.
  collectCoverageFrom: ["src/**/*.ts", "!src/**/*.test.ts", "!src/oracle.ts", "!src/main.ts"],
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
