import { createParamDecorator, ExecutionContext } from '@nestjs/common';
import { Request } from 'express';
import { ApiError } from '../models/errors';

/** Auth is out of scope: the caller is identified by X-User-Id; missing => 401. */
export const UserId = createParamDecorator((_: unknown, ctx: ExecutionContext): string => {
  const v = ctx.switchToHttp().getRequest<Request>().header('x-user-id')?.trim();
  if (!v) throw new ApiError(401, 'unauthorized');
  if (v.length > 128) throw new ApiError(400, 'invalid_user_id');
  return v;
});
