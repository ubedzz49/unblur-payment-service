export type PaymentType = "resolution" | "seminar_entry" | "gd_organizer" | "gd_entry" | "answer_clip";
export type ReferenceType = "booking" | "seminar_registration" | "gd" | "gd_participant" | "clip_purchase";
// INR amounts are in paise; CREDITS amounts are credits (1 credit = 1 minute of help)
export type Currency = "INR" | "CREDITS";
export type PaymentStatus = "pending" | "completed" | "failed" | "refunded";
export type PayoutStatus = "pending" | "completed" | "failed" | "withheld" | "held";

export interface Payment {
  id: string;
  userId: string;
  amountCents: number;
  currency: string;
  type: PaymentType;
  referenceType: ReferenceType;
  referenceId: string;
  recipientUserId: string | null;
  platformFeeCents: number | null;
  recipientAmountCents: number | null;
  status: PaymentStatus;
  createdAt: string;
  updatedAt: string;
}

export interface Payout {
  id: string;
  userId: string;
  amountCents: number;
  paymentId: string;
  status: PayoutStatus;
  // only set when status = 'held' -- the payout auto-releases once this passes, unless a
  // complaint is open against the booking (see the hold-window sweep in app.ts)
  holdUntil: string | null;
  createdAt: string;
}

export interface CreatePaymentInput {
  userId: string;
  amountCents: number;
  currency?: string;
  type: PaymentType;
  referenceType: ReferenceType;
  referenceId: string;
  recipientUserId?: string | null;
}

export interface PaymentFilters {
  type?: string;
  status?: string;
}

export interface PaymentRepository {
  create(input: CreatePaymentInput): Promise<Payment>;
  getById(id: string): Promise<Payment | null>;
  getByReference(referenceType: string, referenceId: string): Promise<Payment | null>;
  listByUser(userId: string, filters?: PaymentFilters): Promise<Payment[]>;
  // total of a payer's completed (not refunded) payments in one currency since a time
  sumCompletedSince(userId: string, sinceIso: string, currency: Currency): Promise<number>;
  markCompleted(id: string, platformFeeCents: number, recipientAmountCents: number): Promise<Payment>;
  markFailed(id: string): Promise<Payment>;
  markRefunded(id: string): Promise<Payment>;

  createPayout(userId: string, amountCents: number, paymentId: string, status?: PayoutStatus, holdUntil?: string): Promise<Payout>;
  getPayoutByPaymentId(paymentId: string): Promise<Payout | null>;
  markPayoutFailed(id: string): Promise<Payout>;
  listPayoutsByUser(userId: string): Promise<Payout[]>;
  // payouts sitting in 'held' whose hold window has already passed -- candidates for the
  // hold-window sweep to resolve one way or the other
  listHeldPayoutsPastHold(now: string): Promise<Payout[]>;
  markPayoutReleased(id: string): Promise<Payout>;
  markPayoutWithheld(id: string): Promise<Payout>;

  // admin-only: platform-wide, not scoped to one user (see /admin/payouts, /admin/revenue)
  listAllPayouts(status?: PayoutStatus): Promise<Payout[]>;
  getRevenueSummary(): Promise<RevenueSummaryRow[]>;
  // one row per payment created in [from, to), newest first, at most `limit`; truncated when
  // there were more
  listRevenueFacts(fromIso: string, toIso: string, limit: number): Promise<{ rows: RevenueFact[]; truncated: boolean }>;
}

// A payment as the admin revenue analysis sees it: everything to slice by, nothing else.
export interface RevenueFact {
  id: string;
  at: string;
  type: PaymentType;
  currency: string;
  status: PaymentStatus;
  amountCents: number;
  feeCents: number;
  helperCents: number;
  payerId: string;
  helperId: string | null;
  // the helper's payout for this payment, if one was made
  payoutStatus: PayoutStatus | null;
}

export interface RevenueSummaryRow {
  day: string; // YYYY-MM-DD
  type: PaymentType;
  totalFeeCents: number;
  count: number;
}

// in-memory implementation used by tests -- mirrors the Postgres one's exact behavior
// (idempotency on reference, status transition guards live in app.ts, not here)
export class InMemoryPaymentRepository implements PaymentRepository {
  private payments = new Map<string, Payment>();
  private payouts = new Map<string, Payout>();

  async create(input: CreatePaymentInput): Promise<Payment> {
    const now = new Date().toISOString();
    const payment: Payment = {
      id: crypto.randomUUID(),
      userId: input.userId,
      amountCents: input.amountCents,
      currency: input.currency ?? "INR",
      type: input.type,
      referenceType: input.referenceType,
      referenceId: input.referenceId,
      recipientUserId: input.recipientUserId ?? null,
      platformFeeCents: null,
      recipientAmountCents: null,
      status: "pending",
      createdAt: now,
      updatedAt: now,
    };
    this.payments.set(payment.id, payment);
    return payment;
  }

  async getById(id: string): Promise<Payment | null> {
    return this.payments.get(id) ?? null;
  }

  async getByReference(referenceType: string, referenceId: string): Promise<Payment | null> {
    for (const p of this.payments.values()) {
      if (p.referenceType === referenceType && p.referenceId === referenceId) return p;
    }
    return null;
  }

  async sumCompletedSince(userId: string, sinceIso: string, currency: Currency): Promise<number> {
    return Array.from(this.payments.values())
      .filter((p) => p.userId === userId && p.status === "completed" && p.currency === currency && p.createdAt >= sinceIso)
      .reduce((n, p) => n + p.amountCents, 0);
  }

  async listByUser(userId: string, filters?: PaymentFilters): Promise<Payment[]> {
    return Array.from(this.payments.values()).filter((p) => {
      if (p.userId !== userId) return false;
      if (filters?.type && p.type !== filters.type) return false;
      if (filters?.status && p.status !== filters.status) return false;
      return true;
    });
  }

  async markCompleted(id: string, platformFeeCents: number, recipientAmountCents: number): Promise<Payment> {
    const p = this.payments.get(id);
    if (!p) throw new Error("payment not found");
    const updated: Payment = {
      ...p,
      status: "completed",
      platformFeeCents,
      recipientAmountCents,
      updatedAt: new Date().toISOString(),
    };
    this.payments.set(id, updated);
    return updated;
  }

  async markFailed(id: string): Promise<Payment> {
    const p = this.payments.get(id);
    if (!p) throw new Error("payment not found");
    const updated: Payment = { ...p, status: "failed", updatedAt: new Date().toISOString() };
    this.payments.set(id, updated);
    return updated;
  }

  async markRefunded(id: string): Promise<Payment> {
    const p = this.payments.get(id);
    if (!p) throw new Error("payment not found");
    const updated: Payment = { ...p, status: "refunded", updatedAt: new Date().toISOString() };
    this.payments.set(id, updated);
    return updated;
  }

  async createPayout(
    userId: string,
    amountCents: number,
    paymentId: string,
    status: PayoutStatus = "pending",
    holdUntil?: string,
  ): Promise<Payout> {
    const payout: Payout = {
      id: crypto.randomUUID(),
      userId,
      amountCents,
      paymentId,
      status,
      holdUntil: holdUntil ?? null,
      createdAt: new Date().toISOString(),
    };
    this.payouts.set(payout.id, payout);
    return payout;
  }

  async getPayoutByPaymentId(paymentId: string): Promise<Payout | null> {
    for (const payout of this.payouts.values()) {
      if (payout.paymentId === paymentId) return payout;
    }
    return null;
  }

  async markPayoutFailed(id: string): Promise<Payout> {
    const payout = this.payouts.get(id);
    if (!payout) throw new Error("payout not found");
    const updated: Payout = { ...payout, status: "failed" };
    this.payouts.set(id, updated);
    return updated;
  }

  async listPayoutsByUser(userId: string): Promise<Payout[]> {
    return Array.from(this.payouts.values()).filter((p) => p.userId === userId);
  }

  async listHeldPayoutsPastHold(now: string): Promise<Payout[]> {
    return Array.from(this.payouts.values()).filter((p) => p.status === "held" && p.holdUntil !== null && p.holdUntil <= now);
  }

  async markPayoutReleased(id: string): Promise<Payout> {
    const payout = this.payouts.get(id);
    if (!payout) throw new Error("payout not found");
    const updated: Payout = { ...payout, status: "pending" };
    this.payouts.set(id, updated);
    return updated;
  }

  async markPayoutWithheld(id: string): Promise<Payout> {
    const payout = this.payouts.get(id);
    if (!payout) throw new Error("payout not found");
    const updated: Payout = { ...payout, status: "withheld" };
    this.payouts.set(id, updated);
    return updated;
  }

  async listAllPayouts(status?: PayoutStatus): Promise<Payout[]> {
    return Array.from(this.payouts.values())
      .filter((p) => !status || p.status === status)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  async listRevenueFacts(fromIso: string, toIso: string, limit: number) {
    const payouts = new Map([...this.payouts.values()].map((p) => [p.paymentId, p.status]));
    const all = [...this.payments.values()]
      .filter((p) => p.createdAt >= fromIso && p.createdAt < toIso)
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((p) => ({
        id: p.id,
        at: p.createdAt,
        type: p.type,
        currency: p.currency,
        status: p.status,
        amountCents: p.amountCents,
        feeCents: p.platformFeeCents ?? 0,
        helperCents: p.recipientAmountCents ?? 0,
        payerId: p.userId,
        helperId: p.recipientUserId,
        payoutStatus: payouts.get(p.id) ?? null,
      }));
    return { rows: all.slice(0, limit), truncated: all.length > limit };
  }

  async getRevenueSummary(): Promise<RevenueSummaryRow[]> {
    const rows = new Map<string, RevenueSummaryRow>();
    for (const p of this.payments.values()) {
      if (p.status !== "completed" || p.platformFeeCents == null) continue;
      const day = p.createdAt.slice(0, 10);
      const key = `${day}|${p.type}`;
      const existing = rows.get(key);
      if (existing) {
        existing.totalFeeCents += p.platformFeeCents;
        existing.count += 1;
      } else {
        rows.set(key, { day, type: p.type, totalFeeCents: p.platformFeeCents, count: 1 });
      }
    }
    return Array.from(rows.values()).sort((a, b) => b.day.localeCompare(a.day));
  }
}
