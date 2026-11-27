export interface User {
  id: string;
  /** Available credits: can be spent on new jobs. */
  balance: number;
  /** Credits held by jobs that are not captured or released yet. */
  reserved: number;
  createdAt: Date;
}
