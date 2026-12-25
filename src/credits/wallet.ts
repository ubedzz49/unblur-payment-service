import { randomUUID } from "node:crypto";
import { Pool, PoolClient } from "pg";

// Teach-to-learn credits: 1 credit = 1 minute of help. Helpers can take credits instead of
// money; learners spend them on their own doubts. Every account starts with WELCOME_CREDITS.
//
// Every change is a ledger row with a (user, reason, reference) key that can only exist once,
// written in the same transaction as the balance change. So a retried call never moves credits
// twice, and the balance can always be rebuilt from the ledger.

export const WELCOME_CREDITS = 30;

export type CreditReason = "welcome" | "payment" | "refund" | "payout";

export interface LedgerEntry {
  id: string;
  delta: number;
  reason: CreditReason;
  referenceType: string;
  referenceId: string;
  createdAt: string;
}

export interface Movement {
  userId: string;
  amount: number;
  reason: CreditReason;
  referenceType: string;
  referenceId: string;
}

// applied: the balance changed; duplicate: this movement was already applied earlier;
// insufficient: a debit larger than the balance, nothing changed
export type MovementResult = "applied" | "duplicate" | "insufficient";

export interface CreditRepository {
  // creates the account with its welcome credits the first time; a no-op after that
  ensureAccount(userId: string, welcome: number): Promise<void>;
  balance(userId: string): Promise<number>;
  apply(movement: Movement, direction: "credit" | "debit"): Promise<MovementResult>;
  history(userId: string, limit: number): Promise<LedgerEntry[]>;
}

export class CreditWallet {
  constructor(
    private readonly repository: CreditRepository,
    private readonly welcome = WELCOME_CREDITS,
  ) {}

  async balance(userId: string): Promise<number> {
    await this.repository.ensureAccount(userId, this.welcome);
    return this.repository.balance(userId);
  }

  async history(userId: string, limit = 20): Promise<LedgerEntry[]> {
    await this.repository.ensureAccount(userId, this.welcome);
    return this.repository.history(userId, limit);
  }

  async debit(movement: Movement): Promise<MovementResult> {
    assertPositive(movement.amount);
    await this.repository.ensureAccount(movement.userId, this.welcome);
    return this.repository.apply(movement, "debit");
  }

  async credit(movement: Movement): Promise<MovementResult> {
    assertPositive(movement.amount);
    await this.repository.ensureAccount(movement.userId, this.welcome);
    return this.repository.apply(movement, "credit");
  }
}

function assertPositive(amount: number) {
  if (!Number.isInteger(amount) || amount <= 0) throw new Error(`credit amounts must be positive whole numbers, got ${amount}`);
}

export class InMemoryCreditRepository implements CreditRepository {
  private readonly balances = new Map<string, number>();
  private readonly ledger: (LedgerEntry & { userId: string })[] = [];

  async ensureAccount(userId: string, welcome: number): Promise<void> {
    if (this.balances.has(userId)) return;
    this.balances.set(userId, 0);
    if (welcome > 0) await this.apply({ userId, amount: welcome, reason: "welcome", referenceType: "account", referenceId: userId }, "credit");
  }

  async balance(userId: string): Promise<number> {
    return this.balances.get(userId) ?? 0;
  }

  async apply(m: Movement, direction: "credit" | "debit"): Promise<MovementResult> {
    if (this.ledger.some((e) => e.userId === m.userId && e.reason === m.reason && e.referenceId === m.referenceId)) return "duplicate";
    const current = this.balances.get(m.userId) ?? 0;
    const delta = direction === "credit" ? m.amount : -m.amount;
    if (current + delta < 0) return "insufficient";
    this.balances.set(m.userId, current + delta);
    this.ledger.push({
      id: randomUUID(),
      userId: m.userId,
      delta,
      reason: m.reason,
      referenceType: m.referenceType,
      referenceId: m.referenceId,
      createdAt: new Date(Date.now() + this.ledger.length).toISOString(),
    });
    return "applied";
  }

  async history(userId: string, limit: number): Promise<LedgerEntry[]> {
    return this.ledger
      .filter((e) => e.userId === userId)
      .reverse()
      .slice(0, limit)
      .map(({ userId: _userId, ...entry }) => entry);
  }
}

export class PostgresCreditRepository implements CreditRepository {
  constructor(private readonly pool: Pool) {}

  async ensureAccount(userId: string, welcome: number): Promise<void> {
    await this.transaction(async (client) => {
      const created = await client.query(
        "INSERT INTO credit_accounts (user_id, balance) VALUES ($1, 0) ON CONFLICT (user_id) DO NOTHING RETURNING user_id",
        [userId],
      );
      if (created.rowCount && welcome > 0) {
        await this.applyWith(client, { userId, amount: welcome, reason: "welcome", referenceType: "account", referenceId: userId }, "credit");
      }
    });
  }

  async balance(userId: string): Promise<number> {
    const { rows } = await this.pool.query<{ balance: number }>("SELECT balance FROM credit_accounts WHERE user_id = $1", [userId]);
    return rows[0]?.balance ?? 0;
  }

  async apply(movement: Movement, direction: "credit" | "debit"): Promise<MovementResult> {
    return this.transaction((client) => this.applyWith(client, movement, direction));
  }

  async history(userId: string, limit: number): Promise<LedgerEntry[]> {
    const { rows } = await this.pool.query(
      `SELECT id, delta, reason, reference_type, reference_id, created_at FROM credit_ledger
       WHERE user_id = $1 ORDER BY created_at DESC LIMIT $2`,
      [userId, limit],
    );
    return rows.map((r) => ({
      id: r.id,
      delta: r.delta,
      reason: r.reason,
      referenceType: r.reference_type,
      referenceId: r.reference_id,
      createdAt: (r.created_at as Date).toISOString(),
    }));
  }

  // The ledger insert claims the movement (the unique key makes a repeat a no-op); the balance
  // update is conditional, so a debit can't go below zero even when two run at once. If the
  // balance is short the transaction rolls back and the ledger row goes with it.
  private async applyWith(client: PoolClient, m: Movement, direction: "credit" | "debit"): Promise<MovementResult> {
    const delta = direction === "credit" ? m.amount : -m.amount;
    const claimed = await client.query(
      `INSERT INTO credit_ledger (user_id, delta, reason, reference_type, reference_id) VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (user_id, reason, reference_id) DO NOTHING RETURNING id`,
      [m.userId, delta, m.reason, m.referenceType, m.referenceId],
    );
    if (!claimed.rowCount) return "duplicate";
    const updated = await client.query(
      "UPDATE credit_accounts SET balance = balance + $2, updated_at = now() WHERE user_id = $1 AND balance + $2 >= 0",
      [m.userId, delta],
    );
    if (!updated.rowCount) throw new InsufficientCredits();
    return "applied";
  }

  private async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (err) {
      await client.query("ROLLBACK");
      if (err instanceof InsufficientCredits) return "insufficient" as T;
      throw err;
    } finally {
      client.release();
    }
  }
}

class InsufficientCredits extends Error {}
