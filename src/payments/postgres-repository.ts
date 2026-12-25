import { Pool } from "pg";
import {
  CreatePaymentInput,
  Currency,
  Payment,
  PaymentFilters,
  PaymentRepository,
  Payout,
  PayoutStatus,
  RevenueSummaryRow,
  RevenueFact,
} from "./repository.js";

function rowToPayment(row: any): Payment {
  return {
    id: row.id,
    userId: row.user_id,
    amountCents: row.amount_cents,
    currency: row.currency,
    type: row.type,
    referenceType: row.reference_type,
    referenceId: row.reference_id,
    recipientUserId: row.recipient_user_id,
    platformFeeCents: row.platform_fee_cents,
    recipientAmountCents: row.recipient_amount_cents,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToPayout(row: any): Payout {
  return {
    id: row.id,
    userId: row.user_id,
    amountCents: row.amount_cents,
    paymentId: row.payment_id,
    status: row.status,
    holdUntil: row.hold_until,
    createdAt: row.created_at,
  };
}

export class PostgresPaymentRepository implements PaymentRepository {
  constructor(private readonly pool: Pool) {}

  async create(input: CreatePaymentInput): Promise<Payment> {
    const { rows } = await this.pool.query(
      `INSERT INTO payments (user_id, amount_cents, currency, type, reference_type, reference_id, recipient_user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [
        input.userId,
        input.amountCents,
        input.currency ?? "INR",
        input.type,
        input.referenceType,
        input.referenceId,
        input.recipientUserId ?? null,
      ],
    );
    return rowToPayment(rows[0]);
  }

  async getById(id: string): Promise<Payment | null> {
    const { rows } = await this.pool.query("SELECT * FROM payments WHERE id = $1", [id]);
    return rows[0] ? rowToPayment(rows[0]) : null;
  }

  async getByReference(referenceType: string, referenceId: string): Promise<Payment | null> {
    const { rows } = await this.pool.query(
      "SELECT * FROM payments WHERE reference_type = $1 AND reference_id = $2",
      [referenceType, referenceId],
    );
    return rows[0] ? rowToPayment(rows[0]) : null;
  }

  // served by idx_payments_user_status_created
  async sumCompletedSince(userId: string, sinceIso: string, currency: Currency): Promise<number> {
    const { rows } = await this.pool.query<{ total: string }>(
      `SELECT coalesce(sum(amount_cents), 0) AS total FROM payments
       WHERE user_id = $1 AND status = 'completed' AND created_at >= $2 AND currency = $3`,
      [userId, sinceIso, currency],
    );
    return Number(rows[0].total);
  }

  async listByUser(userId: string, filters?: PaymentFilters): Promise<Payment[]> {
    const conditions = ["user_id = $1"];
    const params: unknown[] = [userId];
    if (filters?.type) {
      params.push(filters.type);
      conditions.push(`type = $${params.length}`);
    }
    if (filters?.status) {
      params.push(filters.status);
      conditions.push(`status = $${params.length}`);
    }
    const { rows } = await this.pool.query(
      `SELECT * FROM payments WHERE ${conditions.join(" AND ")} ORDER BY created_at DESC`,
      params,
    );
    return rows.map(rowToPayment);
  }

  async markCompleted(id: string, platformFeeCents: number, recipientAmountCents: number): Promise<Payment> {
    const { rows } = await this.pool.query(
      `UPDATE payments
       SET status = 'completed', platform_fee_cents = $2, recipient_amount_cents = $3, updated_at = now()
       WHERE id = $1
       RETURNING *`,
      [id, platformFeeCents, recipientAmountCents],
    );
    return rowToPayment(rows[0]);
  }

  async markFailed(id: string): Promise<Payment> {
    const { rows } = await this.pool.query(
      `UPDATE payments SET status = 'failed', updated_at = now() WHERE id = $1 RETURNING *`,
      [id],
    );
    return rowToPayment(rows[0]);
  }

  async markRefunded(id: string): Promise<Payment> {
    const { rows } = await this.pool.query(
      `UPDATE payments SET status = 'refunded', updated_at = now() WHERE id = $1 RETURNING *`,
      [id],
    );
    return rowToPayment(rows[0]);
  }

  async createPayout(
    userId: string,
    amountCents: number,
    paymentId: string,
    status: Payout["status"] = "pending",
    holdUntil?: string,
  ): Promise<Payout> {
    const { rows } = await this.pool.query(
      `INSERT INTO payouts (user_id, amount_cents, payment_id, status, hold_until) VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [userId, amountCents, paymentId, status, holdUntil ?? null],
    );
    return rowToPayout(rows[0]);
  }

  async getPayoutByPaymentId(paymentId: string): Promise<Payout | null> {
    const { rows } = await this.pool.query("SELECT * FROM payouts WHERE payment_id = $1", [paymentId]);
    return rows[0] ? rowToPayout(rows[0]) : null;
  }

  async markPayoutFailed(id: string): Promise<Payout> {
    const { rows } = await this.pool.query(
      `UPDATE payouts SET status = 'failed' WHERE id = $1 RETURNING *`,
      [id],
    );
    return rowToPayout(rows[0]);
  }

  async listPayoutsByUser(userId: string): Promise<Payout[]> {
    const { rows } = await this.pool.query(
      "SELECT * FROM payouts WHERE user_id = $1 ORDER BY created_at DESC",
      [userId],
    );
    return rows.map(rowToPayout);
  }

  async listHeldPayoutsPastHold(now: string): Promise<Payout[]> {
    const { rows } = await this.pool.query(
      "SELECT * FROM payouts WHERE status = 'held' AND hold_until <= $1",
      [now],
    );
    return rows.map(rowToPayout);
  }

  async markPayoutReleased(id: string): Promise<Payout> {
    const { rows } = await this.pool.query(`UPDATE payouts SET status = 'pending' WHERE id = $1 RETURNING *`, [id]);
    return rowToPayout(rows[0]);
  }

  async markPayoutWithheld(id: string): Promise<Payout> {
    const { rows } = await this.pool.query(`UPDATE payouts SET status = 'withheld' WHERE id = $1 RETURNING *`, [id]);
    return rowToPayout(rows[0]);
  }

  async listAllPayouts(status?: PayoutStatus): Promise<Payout[]> {
    const { rows } = status
      ? await this.pool.query("SELECT * FROM payouts WHERE status = $1 ORDER BY created_at DESC", [status])
      : await this.pool.query("SELECT * FROM payouts ORDER BY created_at DESC");
    return rows.map(rowToPayout);
  }

  async getRevenueSummary(): Promise<RevenueSummaryRow[]> {
    const { rows } = await this.pool.query(`
      SELECT
        to_char(created_at, 'YYYY-MM-DD') AS day,
        type,
        SUM(platform_fee_cents)::bigint AS total_fee_cents,
        COUNT(*)::int AS count
      FROM payments
      WHERE status = 'completed' AND platform_fee_cents IS NOT NULL
      GROUP BY day, type
      ORDER BY day DESC
    `);
    return rows.map((r) => ({
      day: r.day,
      type: r.type,
      totalFeeCents: Number(r.total_fee_cents),
      count: r.count,
    }));
  }

  // newest first off idx_payments_created; one extra row tells whether the range was cut short.
  // The payout comes from a lateral lookup on idx_payouts_payment rather than a join that
  // could duplicate a payment with more than one payout row.
  async listRevenueFacts(fromIso: string, toIso: string, limit: number): Promise<{ rows: RevenueFact[]; truncated: boolean }> {
    const { rows } = await this.pool.query(
      `SELECT p.id, p.created_at, p.type, p.currency, p.status, p.amount_cents, p.platform_fee_cents,
              p.recipient_amount_cents, p.user_id, p.recipient_user_id, po.status AS payout_status
       FROM payments p
       LEFT JOIN LATERAL (SELECT status FROM payouts WHERE payment_id = p.id ORDER BY created_at DESC LIMIT 1) po ON true
       WHERE p.created_at >= $1 AND p.created_at < $2
       ORDER BY p.created_at DESC
       LIMIT $3`,
      [fromIso, toIso, limit + 1],
    );
    const facts = rows.slice(0, limit).map((r) => ({
      id: r.id,
      at: new Date(r.created_at).toISOString(),
      type: r.type,
      currency: r.currency,
      status: r.status,
      amountCents: r.amount_cents,
      feeCents: r.platform_fee_cents ?? 0,
      helperCents: r.recipient_amount_cents ?? 0,
      payerId: r.user_id,
      helperId: r.recipient_user_id,
      payoutStatus: r.payout_status ?? null,
    }));
    return { rows: facts, truncated: rows.length > limit };
  }
}
