import Fastify, { FastifyBaseLogger, FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { FakeSandboxGateway, PaymentGateway } from "./gateway/provider.js";
import { logger } from "./logger.js";
import {
  CreatePaymentInput,
  InMemoryPaymentRepository,
  Payment,
  PaymentRepository,
  PaymentType,
  ReferenceType,
} from "./payments/repository.js";
import { FakeNotificationClient, NotificationClient } from "./notifications/client.js";
import { AuditLogClient, FakeAuditLogClient } from "./admin/audit-log-client.js";
import { CreditWallet, InMemoryCreditRepository } from "./credits/wallet.js";
import { CreditsMethod, MoneyMethod, PaymentMethods } from "./payment-methods.js";
import { FakeParentsClient, ParentsClient, SpendLimitGuard } from "./parents/spend-limit.js";
import { splitFee } from "./fees.js";
import { formatAmount } from "./money.js";

// The newer modules, passed as one object so tests and index.ts set only what they need.
export interface PaymentServiceModules {
  wallet?: CreditWallet;
  parentsClient?: ParentsClient;
  now?: () => Date;
}

// superadmin is a strictly higher tier than admin (Version 9 RBAC) -- anywhere "admin" is
// allowed, "superadmin" is too
function isAdminRole(role: unknown): boolean {
  return role === "admin" || role === "superadmin";
}

interface CollectBody {
  userId?: string;
  amountCents?: number;
  type?: string;
  referenceType?: string;
  referenceId?: string;
  recipientUserId?: string;
  currency?: string;
}

interface ListPaymentsQuery {
  type?: string;
  status?: string;
}

const VALID_TYPES: PaymentType[] = ["resolution", "seminar_entry", "gd_organizer", "gd_entry", "answer_clip"];
const VALID_REFERENCE_TYPES: ReferenceType[] = ["booking", "seminar_registration", "gd", "gd_participant", "clip_purchase"];

function isUuidLike(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

// no currency-formatting convention exists elsewhere in this codebase yet -- plain rupee string

// at most this many payments per analysis request; the dashboard says when a range was cut short
export const REVENUE_FACTS_LIMIT = 20_000;
const DAY_MS = 86_400_000;
const MAX_RANGE_DAYS = 3 * 366;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

// the analysis date range: days in UTC, `to` inclusive (so the query runs to the next midnight)
export function revenueRange(from: string | undefined, to: string | undefined, nowMs: number):
  | { from: string; to: string; fromIso: string; toIso: string }
  | { error: string } {
  const toDay = to ?? new Date(nowMs).toISOString().slice(0, 10);
  if (!DAY.test(toDay) || Number.isNaN(Date.parse(toDay))) return { error: "to must be a date (YYYY-MM-DD)" };
  const toEnd = Date.parse(toDay) + DAY_MS;
  const fromDay = from ?? new Date(toEnd - 90 * DAY_MS).toISOString().slice(0, 10);
  if (!DAY.test(fromDay) || Number.isNaN(Date.parse(fromDay))) return { error: "from must be a date (YYYY-MM-DD)" };
  const fromStart = Date.parse(fromDay);
  if (fromStart >= toEnd) return { error: "from must not be after to" };
  if (toEnd - fromStart > MAX_RANGE_DAYS * DAY_MS) return { error: "a range can be at most three years" };
  return { from: fromDay, to: toDay, fromIso: new Date(fromStart).toISOString(), toIso: new Date(toEnd).toISOString() };
}

export function buildApp(
  paymentRepository: PaymentRepository = new InMemoryPaymentRepository(),
  paymentGateway: PaymentGateway = new FakeSandboxGateway(),
  internalServiceToken: string | undefined = process.env.INTERNAL_SERVICE_TOKEN,
  notificationClient: NotificationClient = new FakeNotificationClient(),
  auditLogClient: AuditLogClient = new FakeAuditLogClient(),
  modules: PaymentServiceModules = {},
): FastifyInstance {
  const wallet = modules.wallet ?? new CreditWallet(new InMemoryCreditRepository());
  const methods = new PaymentMethods(new MoneyMethod(paymentGateway), new CreditsMethod(wallet));
  const spendLimits = new SpendLimitGuard(modules.parentsClient ?? new FakeParentsClient(), paymentRepository, modules.now);
  const app = Fastify(
    process.env.NODE_ENV === "test"
      ? { logger: false }
      : { loggerInstance: logger as unknown as FastifyBaseLogger },
  );

  // Fastify's default JSON parser rejects an empty body when Content-Type: application/json is
  // set, even for methods like POST /confirm (no body needed) -- our own frontend sends that
  // header unconditionally on every request, so this bites any no-body call otherwise.
  app.addContentTypeParser("application/json", { parseAs: "string" }, (_request, body, done) => {
    if (body === "") {
      done(null, {});
      return;
    }
    try {
      done(null, JSON.parse(body as string));
    } catch (err) {
      done(err as Error, undefined);
    }
  });

  app.get("/healthz", async () => ({ status: "ok" }));

  // internal routes are only ever called by other services (Resolution Service), never the
  // frontend directly -- gated on a shared secret, not the end-user identity header
  app.addHook("preHandler", async (request: FastifyRequest, reply: FastifyReply) => {
    if (!request.url.startsWith("/internal/")) return;
    const token = request.headers["x-internal-service-token"];
    if (!token || token !== internalServiceToken) {
      request.log.warn("rejected internal request with missing/invalid service token");
      return reply.code(401).send({ error: "invalid internal service token" });
    }
  });

  const VALID_LOG_LEVELS = ["info", "debug", "error"];

  // runtime-mutable logging verbosity, no redeploy needed -- see src/logger.ts for the custom
  // info<debug<error severity ordering this project uses (not pino's default trace<debug<info<
  // warn<error<fatal). Gated the same as every other /internal/ route.
  app.get("/internal/log-level", async (_request, reply) => {
    return reply.send({ level: logger.level });
  });

  app.post<{ Body: { level?: string } }>("/internal/log-level", async (request, reply) => {
    const { level } = request.body ?? {};
    if (typeof level !== "string" || !VALID_LOG_LEVELS.includes(level)) {
      return reply.code(400).send({ error: `level must be one of ${VALID_LOG_LEVELS.join(", ")}` });
    }
    logger.level = level;
    request.log.info({ level }, "log level changed at runtime");
    return reply.send({ level: logger.level });
  });

  // user-facing routes trust the gateway-verified X-User-Id header, same pattern every other
  // service in this project uses -- this service never verifies JWTs itself
  app.addHook("preHandler", async (request: FastifyRequest, reply: FastifyReply) => {
    if (request.url.startsWith("/internal/") || request.url.split("?")[0] === "/healthz") return;
    const userId = request.headers["x-user-id"];
    if (!userId) {
      return reply.code(401).send({ error: "missing X-User-Id header" });
    }
  });

  app.post<{ Body: CollectBody }>("/internal/payments/collect", async (request, reply) => {
    const { userId, amountCents, type, referenceType, referenceId, recipientUserId, currency = "INR" } = request.body ?? {};

    if (!isUuidLike(userId)) {
      return reply.code(400).send({ error: "userId is required" });
    }
    if (typeof amountCents !== "number" || !Number.isInteger(amountCents) || amountCents <= 0) {
      return reply.code(400).send({ error: "amountCents must be a positive integer" });
    }
    if (typeof type !== "string" || !VALID_TYPES.includes(type as PaymentType)) {
      return reply.code(400).send({ error: `type must be one of ${VALID_TYPES.join(", ")}` });
    }
    if (typeof referenceType !== "string" || !VALID_REFERENCE_TYPES.includes(referenceType as ReferenceType)) {
      return reply.code(400).send({ error: `referenceType must be one of ${VALID_REFERENCE_TYPES.join(", ")}` });
    }
    if (!isUuidLike(referenceId)) {
      return reply.code(400).send({ error: "referenceId is required" });
    }
    if (recipientUserId !== undefined && !isUuidLike(recipientUserId)) {
      return reply.code(400).send({ error: "recipientUserId must be a non-empty string when present" });
    }
    if (currency !== "INR" && currency !== "CREDITS") {
      return reply.code(400).send({ error: "currency must be INR or CREDITS" });
    }
    // credits pay for 1:1 help only: seminars, GDs and clips are priced in rupees
    if (currency === "CREDITS" && type !== "resolution") {
      return reply.code(400).send({ error: "only 1:1 sessions can be paid in credits" });
    }

    // idempotent on (referenceType, referenceId) -- a retried collect call for the same booking
    // returns the existing payment rather than erroring or double-charging
    const existing = await paymentRepository.getByReference(referenceType, referenceId);
    if (existing) {
      request.log.info({ paymentId: existing.id }, "collect: returning existing payment for reference");
      return reply.code(201).send({ paymentId: existing.id });
    }

    const input: CreatePaymentInput = {
      userId,
      amountCents,
      type: type as PaymentType,
      referenceType: referenceType as ReferenceType,
      referenceId,
      recipientUserId: recipientUserId ?? null,
      currency,
    };
    const payment = await paymentRepository.create(input);
    request.log.info({ paymentId: payment.id }, "payment collected, pending confirmation");
    return reply.code(201).send({ paymentId: payment.id });
  });

  // shared by both refund routes below -- marks the payment refunded and, since this sandbox has
  // no separate "execute payout" step (a payout row is created pending and stays that way, no
  // real money movement to wait on), flips any payout for it to failed regardless of what state
  // it was sitting in. Money already paid out can't be cleanly un-paid-out in a real system
  // either, so this is the honest sandbox equivalent.
  // Creates the recipient's payout. "release" pays now (and moves credits for a credits payment);
  // "hold" waits for the hold-window sweep, which notifies once it releases; "withhold" never pays.
  async function createPayout(payment: Payment, decision: "release" | "withhold" | "hold", holdUntil: string | undefined, log: FastifyBaseLogger) {
    const payoutStatus = decision === "release" ? "pending" : decision === "withhold" ? "withheld" : "held";
    const payout = await paymentRepository.createPayout(
      payment.recipientUserId!,
      payment.recipientAmountCents!,
      payment.id,
      payoutStatus,
      decision === "hold" ? holdUntil : undefined,
    );
    if (decision === "release") {
      await methods.for(payment).settlePayout(payout);
      try {
        await notificationClient.notify({
          userId: payment.recipientUserId!,
          type: "payout_received",
          referenceType: "payment",
          referenceId: payment.id,
          title: "Payout received",
          body: `You've received a payout of ${formatAmount(payment.recipientAmountCents!, payment.currency)}.`,
        });
      } catch (err) {
        log.warn({ paymentId: payment.id, err }, "failed to send payout_received notification");
      }
    }
    return payout;
  }

  async function refundPayment(payment: Payment) {
    await paymentRepository.markRefunded(payment.id);
    await methods.for(payment).refund(payment);
    const payout = await paymentRepository.getPayoutByPaymentId(payment.id);
    if (payout && payout.status !== "failed") {
      await paymentRepository.markPayoutFailed(payout.id);
    }
  }

  app.post<{ Params: { id: string } }>("/internal/payments/:id/refund", async (request, reply) => {
    const payment = await paymentRepository.getById(request.params.id);
    if (!payment) {
      return reply.code(404).send({ error: "payment not found" });
    }
    if (payment.status !== "completed") {
      return reply.code(409).send({ error: `cannot refund a payment with status ${payment.status}` });
    }

    await refundPayment(payment);
    request.log.info({ paymentId: payment.id }, "payment refunded");
    return reply.send({ ok: true });
  });

  // admin dashboard: refunds the poster on a booking when a complaint turns out to be genuine.
  // Keyed by booking id (not payment id) since that's what the admin dashboard has on hand from
  // a complaint -- reuses the existing collect-time idempotency key (referenceType/referenceId)
  // to find the payment, same lookup Resolution Service's own collect call relies on.
  app.post<{ Params: { bookingId: string } }>(
    "/admin/payments/refund-by-booking/:bookingId",
    async (request, reply) => {
      if (!isAdminRole(request.headers["x-user-role"])) {
        return reply.code(403).send({ error: "admin access required" });
      }

      const payment = await paymentRepository.getByReference("booking", request.params.bookingId);
      if (!payment) {
        return reply.code(404).send({ error: "no payment found for this booking" });
      }
      if (payment.status !== "completed") {
        return reply.code(409).send({ error: `cannot refund a payment with status ${payment.status}` });
      }

      await refundPayment(payment);
      await auditLogClient.record({
        adminUserId: (request.headers["x-user-id"] as string) ?? "unknown",
        adminUsername: (request.headers["x-user-username"] as string) ?? "unknown",
        action: "refund_booking",
        targetType: "booking",
        targetId: request.params.bookingId,
        metadata: { paymentId: payment.id },
      });
      request.log.info({ paymentId: payment.id, bookingId: request.params.bookingId }, "payment refunded by admin");
      return reply.send({ ok: true, paymentId: payment.id });
    },
  );

  // admin dashboard: platform-wide payout ledger, optionally filtered by status -- the
  // aggregate view across every payout, distinct from a user's own /payouts (self-only).
  app.get<{ Querystring: { status?: string } }>("/admin/payouts", async (request, reply) => {
    if (!isAdminRole(request.headers["x-user-role"])) {
      return reply.code(403).send({ error: "admin access required" });
    }
    const status = request.query.status as Parameters<typeof paymentRepository.listAllPayouts>[0];
    return paymentRepository.listAllPayouts(status);
  });

  // admin dashboard: platform fee revenue, grouped by day and payment type (resolution/
  // seminar_entry/gd_organizer/gd_entry) -- the aggregate the Finance section needs, built
  // straight off the existing payments table, no new schema.
  app.get("/admin/revenue", async (request, reply) => {
    if (!isAdminRole(request.headers["x-user-role"])) {
      return reply.code(403).send({ error: "admin access required" });
    }
    return paymentRepository.getRevenueSummary();
  });

  // admin revenue analysis: one row per payment in a date range, for the dashboard to filter,
  // group and chart in any combination. from/to are days (YYYY-MM-DD, to inclusive); the default
  // is the last 90 days, and a range is at most three years.
  app.get<{ Querystring: { from?: string; to?: string } }>("/admin/revenue/facts", async (request, reply) => {
    if (!isAdminRole(request.headers["x-user-role"])) {
      return reply.code(403).send({ error: "admin access required" });
    }
    const range = revenueRange(request.query.from, request.query.to, Date.now());
    if ("error" in range) return reply.code(400).send({ error: range.error });
    const { rows, truncated } = await paymentRepository.listRevenueFacts(range.fromIso, range.toIso, REVENUE_FACTS_LIMIT);
    return { from: range.from, to: range.to, truncated, rows };
  });

  app.get<{ Querystring: ListPaymentsQuery }>("/payments", async (request) => {
    const userId = request.headers["x-user-id"] as string;
    const { type, status } = request.query;
    return paymentRepository.listByUser(userId, { type, status });
  });

  app.get<{ Params: { id: string } }>("/payments/:id", async (request, reply) => {
    const userId = request.headers["x-user-id"] as string;
    const payment = await paymentRepository.getById(request.params.id);
    if (!payment) {
      return reply.code(404).send({ error: "payment not found" });
    }
    // only the payer can view a payment here -- the recipient sees their own payout via
    // GET /payouts under their own identity
    if (payment.userId !== userId) {
      return reply.code(403).send({ error: "not authorized to view this payment" });
    }
    return reply.send(payment);
  });

  app.post<{ Params: { id: string } }>("/payments/:id/confirm", async (request, reply) => {
    const userId = request.headers["x-user-id"] as string;
    const payment = await paymentRepository.getById(request.params.id);
    if (!payment) {
      return reply.code(404).send({ error: "payment not found" });
    }
    if (payment.userId !== userId) {
      return reply.code(403).send({ error: "not authorized to confirm this payment" });
    }
    if (payment.status !== "pending") {
      return reply.code(409).send({ error: `cannot confirm a payment with status ${payment.status}` });
    }

    if (payment.currency === "INR") {
      let check;
      try {
        check = await spendLimits.check(payment.userId, payment.amountCents);
      } catch (err) {
        request.log.warn({ paymentId: payment.id, err }, "couldn't read the parent spend limit, payment not confirmed");
        return reply.code(503).send({ error: "we couldn't check your spending limit just now, please try again in a minute" });
      }
      if (!check.allowed) {
        request.log.info({ paymentId: payment.id }, "payment refused: over the parent's monthly limit");
        return reply.code(402).send({
          error: `this would go over the monthly limit your parent set (${formatAmount(check.limitCents, "INR")}, ${formatAmount(check.spentCents, "INR")} spent so far)`,
          code: "parent_limit",
        });
      }
    }

    const outcome = await methods.for(payment).charge(payment);

    if (outcome === "insufficient_credits") {
      const balance = await wallet.balance(payment.userId);
      return reply.code(402).send({ error: `not enough credits: this needs ${payment.amountCents}, you have ${balance}`, code: "insufficient_credits", balance });
    }

    if (outcome === "failed") {
      const updated = await paymentRepository.markFailed(payment.id);
      request.log.info({ paymentId: payment.id }, "payment confirm: gateway simulated failure");
      return reply.send(updated);
    }

    const { platformFeeCents, recipientAmountCents } = splitFee(payment.type, payment.currency, payment.amountCents);
    const updated = await paymentRepository.markCompleted(payment.id, platformFeeCents, recipientAmountCents);

    // a session's payout waits for the resolver's real attendance, decided by Resolution Service
    // at booking completion (POST /internal/payments/:id/release-payout). An answer clip has no
    // live session to dispute, so the helper's share is paid as soon as the unlock is confirmed.
    if (updated && updated.type === "answer_clip" && updated.recipientUserId && updated.recipientAmountCents) {
      try {
        await createPayout(updated, "release", undefined, request.log);
      } catch (err) {
        request.log.error({ paymentId: payment.id, err }, "clip payout failed, payment still confirmed");
      }
    }

    // notifications degrade gracefully -- same pattern as resolution-service's StatsClient,
    // never let this block or fail the confirm itself
    try {
      await notificationClient.notify({
        userId: payment.userId,
        type: "payment_confirmed",
        referenceType: "payment",
        referenceId: payment.id,
        title: "Payment confirmed",
        body: `Your payment of ${formatAmount(payment.amountCents, payment.currency)} has been confirmed.`,
      });
    } catch (err) {
      request.log.warn({ paymentId: payment.id, err }, "failed to send payment_confirmed notification");
    }

    request.log.info({ paymentId: payment.id }, "payment confirmed and completed");
    return reply.send(updated);
  });

  app.post<{ Params: { id: string }; Body: { decision?: string; holdUntil?: string } }>(
    "/internal/payments/:id/release-payout",
    async (request, reply) => {
      const { decision, holdUntil } = request.body ?? {};
      if (decision !== "release" && decision !== "withhold" && decision !== "hold") {
        return reply.code(400).send({ error: "decision must be 'release', 'withhold' or 'hold'" });
      }
      if (decision === "hold") {
        if (typeof holdUntil !== "string" || Number.isNaN(new Date(holdUntil).getTime())) {
          return reply.code(400).send({ error: "holdUntil must be a valid ISO date string when decision is 'hold'" });
        }
      }

      const payment = await paymentRepository.getById(request.params.id);
      if (!payment) {
        return reply.code(404).send({ error: "payment not found" });
      }
      if (payment.status !== "completed") {
        return reply.code(409).send({ error: `cannot release a payout for a payment with status ${payment.status}` });
      }

      // idempotent -- a retried complete-booking call must never create a second payout
      const existing = await paymentRepository.getPayoutByPaymentId(payment.id);
      if (existing) {
        request.log.info({ paymentId: payment.id, payoutId: existing.id }, "release-payout: returning existing payout");
        return reply.send({ payoutId: existing.id, status: existing.status });
      }

      if (!payment.recipientUserId || payment.recipientAmountCents === null) {
        request.log.warn({ paymentId: payment.id }, "release-payout called with no recipientUserId, no payout created");
        return reply.send({ payoutId: null, status: "no_recipient" });
      }

      const payout = await createPayout(payment, decision, holdUntil, request.log);

      request.log.info({ paymentId: payment.id, payoutId: payout.id, decision }, "payout decided");
      return reply.code(201).send({ payoutId: payout.id, status: payout.status });
    },
  );

  // a payment's status for another service (ai-notes-service checks a clip unlock was paid)
  app.get<{ Params: { id: string } }>("/internal/payments/:id", async (request, reply) => {
    const payment = await paymentRepository.getById(request.params.id);
    if (!payment) return reply.code(404).send({ error: "payment not found" });
    const { id, userId, type, referenceType, referenceId, status, amountCents, currency } = payment;
    return { id, userId, type, referenceType, referenceId, status, amountCents, currency };
  });

  // the signed-in person's teach-to-learn credits
  app.get("/credits", async (request) => {
    const userId = request.headers["x-user-id"] as string;
    const [balance, history] = await Promise.all([wallet.balance(userId), wallet.history(userId, 20)]);
    return { balance, history };
  });

  // internal: rupees a person has paid since a time (the parent view's "spent this month")
  app.get<{ Params: { id: string }; Querystring: { since?: string } }>("/internal/users/:id/spend", async (request, reply) => {
    const since = request.query.since;
    if (!since || Number.isNaN(new Date(since).getTime())) return reply.code(400).send({ error: "since must be an ISO date" });
    return { totalCents: await paymentRepository.sumCompletedSince(request.params.id, new Date(since).toISOString(), "INR") };
  });

  app.get("/payouts", async (request) => {
    const userId = request.headers["x-user-id"] as string;
    return paymentRepository.listPayoutsByUser(userId);
  });

  return app;
}
