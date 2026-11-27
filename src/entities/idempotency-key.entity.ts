export interface StoredResponse {
  status: number;
  body: unknown;
}

export interface IdempotencyRecord {
  requestHash: string;
  /** null only while the claiming transaction is still running (never visible to others). */
  response: StoredResponse | null;
}
