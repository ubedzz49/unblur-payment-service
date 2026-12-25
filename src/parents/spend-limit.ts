import { InternalHttpClient, InternalClientOptions } from "../http/internal-client.js";
import { PaymentRepository } from "../payments/repository.js";

// A linked parent can cap what a learner spends in rupees each month. Checked when a payment is
// confirmed, which is when money actually moves. Credits are not money and are never capped.

export interface ParentsClient {
  limitsFor(userId: string): Promise<(number | null)[]>;
}

export class HttpParentsClient extends InternalHttpClient implements ParentsClient {
  constructor(baseUrl = process.env.USER_SERVICE_URL ?? "", options?: InternalClientOptions) {
    super(baseUrl, options);
  }

  async limitsFor(userId: string): Promise<(number | null)[]> {
    const res = await this.getJson<{ parents: { monthlyLimitCents: number | null }[] }>(`/internal/users/${encodeURIComponent(userId)}/parents`);
    return res.parents.map((p) => p.monthlyLimitCents);
  }
}

export class FakeParentsClient implements ParentsClient {
  limits = new Map<string, (number | null)[]>();
  fail = false;
  async limitsFor(userId: string) {
    if (this.fail) throw new Error("user-service down");
    return this.limits.get(userId) ?? [];
  }
}

export type SpendCheck = { allowed: true } | { allowed: false; limitCents: number; spentCents: number };

export function startOfMonthUtc(now: Date): Date {
  return new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
}

export class SpendLimitGuard {
  constructor(
    private readonly parents: ParentsClient,
    private readonly payments: PaymentRepository,
    private readonly now: () => Date = () => new Date(),
  ) {}

  // With two parents the stricter limit applies. If the limits can't be read, this throws: a
  // limit a parent set is a promise, so the payment waits rather than going through unchecked.
  async check(userId: string, amountCents: number): Promise<SpendCheck> {
    const limits = (await this.parents.limitsFor(userId)).filter((l): l is number => l !== null);
    if (limits.length === 0) return { allowed: true };
    const limitCents = Math.min(...limits);
    const spentCents = await this.payments.sumCompletedSince(userId, startOfMonthUtc(this.now()).toISOString(), "INR");
    return spentCents + amountCents <= limitCents ? { allowed: true } : { allowed: false, limitCents, spentCents };
  }
}
