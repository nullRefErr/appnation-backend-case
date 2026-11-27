import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { Request } from 'express';
import { ApiError } from '../models/errors';

const header = (ctx: ExecutionContext, name: string) => ctx.switchToHttp().getRequest<Request>().header(name)?.trim();

/** Auth is out of scope: the caller is identified by X-User-Id; missing => 401. */
export const UserId = createParamDecorator((_: unknown, ctx: ExecutionContext): string => {
  const v = header(ctx, 'x-user-id');
  if (!v) throw new ApiError(401, 'unauthorized');
  if (v.length > 128) throw new ApiError(400, 'invalid_user_id');
  return v;
});

/** Required Idempotency-Key header (job creation and credit grants); missing => 400. */
export const IdempotencyKey = createParamDecorator((_: unknown, ctx: ExecutionContext): string => {
  const v = header(ctx, 'idempotency-key');
  if (!v || v.length > 255) throw new ApiError(400, 'missing_idempotency_key');
  return v;
});
