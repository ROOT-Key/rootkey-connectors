// Two kinds of failure can never be fixed by retrying, and they need opposite
// handling, so they are separate types.

// The ROOTKey API rejected one specific record (malformed, too large, …).
// Retrying the same bytes will produce the same answer, so the record is
// written to the dead-letter file and the sync moves on to the next row.
export class PermanentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PermanentError";
  }
}

// The rejection is about the connector itself, not about a row: a revoked or
// mistyped API key, a deleted connector, a wrong endpoint. Every record would
// fail the same way, so dead-lettering them one by one would silently discard
// the whole table. The sync stops instead, the watermark stays where it is, and
// nothing is lost once the configuration is fixed.
export class FatalError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FatalError";
  }
}

// The agent's own configuration or the table it was pointed at can never work
// as it stands: a platform it will not run on, a table with no usable key, a
// capture mode the table cannot support. Unlike a failure to reach the
// database or the API, waiting does not fix it, so the agent refuses to start
// (and says why) instead of logging the same failure every cycle.
export class RefusedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RefusedError";
  }
}
