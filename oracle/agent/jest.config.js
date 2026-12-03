/** @type {import('jest').Config} */
module.exports = {
  preset: "ts-jest",
  testEnvironment: "node",
  testMatch: ["**/src/**/*.test.ts"],
  collectCoverage: true,
  // oracle.ts and logminer.ts are the thin I/O wrappers around the node-oracledb driver. They are
  // exercised against a real database (see README → "Testing"), not by mocks —
  // a mocked driver would only assert that we call the mock.
  collectCoverageFrom: ["src/**/*.ts", "!src/**/*.test.ts", "!src/oracle.ts", "!src/logminer.ts", "!src/main.ts"],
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
