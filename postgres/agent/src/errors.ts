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
