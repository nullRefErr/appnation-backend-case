import { HttpException } from '@nestjs/common';

/** API errors always have the shape { error: "<code>" }. */
export class ApiError extends HttpException {
  constructor(status: number, code: string) {
    super({ error: code }, status);
  }
}
