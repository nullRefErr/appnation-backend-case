export interface StoredResponse {
  status: number;
  body: unknown;
}

export interface IdempotencyRecord {
  userId: string;
  key: string;
  requestHash: string;
  response: StoredResponse | null;
  expiresAt: Date;
}
