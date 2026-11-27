import { Body, Controller, Get, Headers, Param, Post, Res } from '@nestjs/common';
import { Response } from 'express';
import { ApiError } from '../models/errors';
import { UserRepository } from '../repositories/user.repository';
import { CreditService } from '../services/credit.service';

/** Internal admin endpoints (would sit behind network policy / service auth in production). */
@Controller('internal/users/:id/credits')
export class CreditsController {
  constructor(
    private readonly credits: CreditService,
    private readonly users: UserRepository,
  ) {}

  @Post()
  async grant(
    @Param('id') userId: string,
    @Headers('idempotency-key') key: string | undefined,
    @Body() body: { amount?: unknown },
    @Res({ passthrough: true }) res: Response,
  ) {
    const amount = body?.amount;
    if (!Number.isInteger(amount) || (amount as number) <= 0 || (amount as number) > 1_000_000)
      throw new ApiError(400, 'invalid_amount');
    // Money in: a retried request (network drop, caller retry) must not grant twice.
    if (!key?.trim() || key.length > 255) throw new ApiError(400, 'missing_idempotency_key');
    const out = await this.credits.grant(userId, amount as number, key.trim());
    res.status(out.status);
    return out.body;
  }

  @Get()
  async balance(@Param('id') userId: string) {
    const u = await this.users.find(userId);
    return { userId, balance: u?.balance ?? 0, reserved: u?.reserved ?? 0 };
  }
}
