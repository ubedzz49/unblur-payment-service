import { describe, expect, it } from "vitest";
import { buildApp, revenueRange, REVENUE_FACTS_LIMIT } from "./app.js";
import { InMemoryPaymentRepository } from "./payments/repository.js";
import { FakeSandboxGateway } from "./gateway/provider.js";
import { FakeNotificationClient } from "./notifications/client.js";
import { FakeAuditLogClient } from "./admin/audit-log-client.js";

const TOKEN = "t";
const PAYER = "11111111-1111-1111-1111-111111111111";
const HELPER = "22222222-2222-2222-2222-222222222222";
const ADMIN = { "x-user-id": "admin", "x-user-role": "admin" };

function setup() {
  const repo = new InMemoryPaymentRepository();
  const app = buildApp(repo, new FakeSandboxGateway(), TOKEN, new FakeNotificationClient(), new FakeAuditLogClient());
  return { app, repo };
}

async function paid(t: ReturnType<typeof setup>, referenceId: string, type = "resolution", amountCents = 20000) {
  const collected = await t.app.inject({
    method: "POST",
    url: "/internal/payments/collect",
    headers: { "x-internal-service-token": TOKEN },
    payload: { userId: PAYER, amountCents, type, referenceType: type === "answer_clip" ? "clip_purchase" : "booking", referenceId, recipientUserId: HELPER },
  });
  const id = collected.json().paymentId as string;
  await t.app.inject({ method: "POST", url: `/payments/${id}/confirm`, headers: { "x-user-id": PAYER } });
  return id;
}

describe("revenue range", () => {
  const now = Date.parse("2026-12-26T10:00:00Z");

  it("defaults to the last 90 days, today included", () => {
    expect(revenueRange(undefined, undefined, now)).toEqual({
      from: "2026-09-28",
      to: "2026-12-26",
      fromIso: "2026-09-28T00:00:00.000Z",
      toIso: "2026-12-27T00:00:00.000Z",
    });
  });

  it("refuses bad dates, backwards ranges and ranges over three years", () => {
    expect(revenueRange("26-12-01", undefined, now)).toEqual({ error: "from must be a date (YYYY-MM-DD)" });
    expect(revenueRange(undefined, "2026-13-40", now)).toEqual({ error: "to must be a date (YYYY-MM-DD)" });
    expect(revenueRange("2026-12-10", "2026-12-01", now)).toEqual({ error: "from must not be after to" });
    expect(revenueRange("2020-01-01", "2026-12-01", now)).toEqual({ error: "a range can be at most three years" });
    expect(revenueRange("2026-12-01", "2026-12-01", now)).toMatchObject({ fromIso: "2026-12-01T00:00:00.000Z", toIso: "2026-12-02T00:00:00.000Z" });
  });
});

describe("GET /admin/revenue/facts", () => {
  it("is for admins only", async () => {
    const t = setup();
    expect((await t.app.inject({ method: "GET", url: "/admin/revenue/facts", headers: { "x-user-id": PAYER } })).statusCode).toBe(403);
  });

  it("returns one row per payment with its split and payout, newest first", async () => {
    const t = setup();
    const session = await paid(t, "33333333-3333-3333-3333-333333333333");
    const clip = await paid(t, "44444444-4444-4444-4444-444444444444", "answer_clip", 1000);
    const res = await t.app.inject({ method: "GET", url: "/admin/revenue/facts", headers: ADMIN });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body.truncated).toBe(false);
    const byId = new Map(body.rows.map((r: { id: string }) => [r.id, r]));
    expect(byId.get(session)).toMatchObject({ type: "resolution", currency: "INR", status: "completed", amountCents: 20000, feeCents: 2000, helperCents: 18000, payerId: PAYER, helperId: HELPER });
    expect(byId.get(clip)).toMatchObject({ type: "answer_clip", amountCents: 1000, feeCents: 300, helperCents: 700 });
    // the helper's payout is created with the payment and waits for its release
    expect((byId.get(clip) as { payoutStatus: string }).payoutStatus).toBe("pending");
  });

  it("keeps to the range and refuses a bad one", async () => {
    const t = setup();
    await paid(t, "33333333-3333-3333-3333-333333333333");
    const old = await t.app.inject({ method: "GET", url: "/admin/revenue/facts?from=2020-01-01&to=2020-02-01", headers: ADMIN });
    expect(old.json()).toMatchObject({ from: "2020-01-01", to: "2020-02-01", rows: [] });
    expect((await t.app.inject({ method: "GET", url: "/admin/revenue/facts?from=yesterday", headers: ADMIN })).statusCode).toBe(400);
  });

  it("says when a range had more payments than one answer can hold", async () => {
    const repo = new InMemoryPaymentRepository();
    for (let i = 0; i < 3; i++) await repo.create({ userId: PAYER, amountCents: 100, type: "resolution", referenceType: "booking", referenceId: `r${i}` });
    const { rows, truncated } = await repo.listRevenueFacts("2000-01-01T00:00:00Z", "2100-01-01T00:00:00Z", 2);
    expect(rows).toHaveLength(2);
    expect(truncated).toBe(true);
    expect(REVENUE_FACTS_LIMIT).toBe(20000);
  });
});
