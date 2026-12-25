import { describe, expect, it } from "vitest";
import { buildApp } from "./app.js";
import { InMemoryPaymentRepository } from "./payments/repository.js";
import { FakeSandboxGateway } from "./gateway/provider.js";
import { FakeNotificationClient } from "./notifications/client.js";
import { FakeAuditLogClient } from "./admin/audit-log-client.js";
import { CreditWallet, InMemoryCreditRepository } from "./credits/wallet.js";
import { FakeParentsClient } from "./parents/spend-limit.js";
import { splitFee } from "./fees.js";

const TOKEN = "t";
const LEARNER = "11111111-1111-1111-1111-111111111111";
const HELPER = "22222222-2222-2222-2222-222222222222";
const internal = { "x-internal-service-token": TOKEN };

function setup(now = new Date("2026-12-20T10:00:00Z")) {
  const wallet = new CreditWallet(new InMemoryCreditRepository());
  const parentsClient = new FakeParentsClient();
  const repo = new InMemoryPaymentRepository();
  const app = buildApp(repo, new FakeSandboxGateway(), TOKEN, new FakeNotificationClient(), new FakeAuditLogClient(), {
    wallet,
    parentsClient,
    now: () => now,
  });
  return { app, wallet, parentsClient, repo };
}

async function pay(app: ReturnType<typeof setup>["app"], body: Record<string, unknown>) {
  const collected = await app.inject({
    method: "POST",
    url: "/internal/payments/collect",
    headers: internal,
    payload: { userId: LEARNER, amountCents: 1000, type: "resolution", referenceType: "booking", referenceId: crypto.randomUUID(), recipientUserId: HELPER, ...body },
  });
  expect(collected.statusCode).toBe(201);
  const paymentId = collected.json().paymentId as string;
  const confirm = await app.inject({ method: "POST", url: `/payments/${paymentId}/confirm`, headers: { "x-user-id": LEARNER } });
  return { paymentId, confirm };
}

describe("fee policy", () => {
  it("keeps the whole GD organiser fee and none of a GD entry", () => {
    expect(splitFee("gd_organizer", "INR", 4900)).toEqual({ platformFeeCents: 4900, recipientAmountCents: 0 });
    expect(splitFee("gd_entry", "INR", 2000)).toEqual({ platformFeeCents: 0, recipientAmountCents: 2000 });
  });

  it("splits clips 30/70 and takes no cut of credits", () => {
    expect(splitFee("answer_clip", "INR", 1000)).toEqual({ platformFeeCents: 300, recipientAmountCents: 700 });
    expect(splitFee("resolution", "INR", 10000)).toEqual({ platformFeeCents: 1000, recipientAmountCents: 9000 });
    expect(splitFee("resolution", "CREDITS", 20)).toEqual({ platformFeeCents: 0, recipientAmountCents: 20 });
  });
});

describe("credit wallet", () => {
  it("starts with welcome credits and never goes below zero", async () => {
    const wallet = new CreditWallet(new InMemoryCreditRepository());
    expect(await wallet.balance(LEARNER)).toBe(30);
    expect(await wallet.debit({ userId: LEARNER, amount: 31, reason: "payment", referenceType: "payment", referenceId: "p1" })).toBe("insufficient");
    expect(await wallet.balance(LEARNER)).toBe(30);
  });

  it("moves credits once per reference", async () => {
    const wallet = new CreditWallet(new InMemoryCreditRepository());
    const m = { userId: LEARNER, amount: 10, reason: "payment" as const, referenceType: "payment", referenceId: "p1" };
    expect(await wallet.debit(m)).toBe("applied");
    expect(await wallet.debit(m)).toBe("duplicate");
    expect(await wallet.balance(LEARNER)).toBe(20);
  });
});

describe("paying in credits", () => {
  it("debits the learner and credits the helper on release, with no platform fee", async () => {
    const { app, wallet } = setup();
    const { paymentId, confirm } = await pay(app, { amountCents: 20, currency: "CREDITS" });
    expect(confirm.statusCode).toBe(200);
    expect(await wallet.balance(LEARNER)).toBe(10);

    const release = await app.inject({ method: "POST", url: `/internal/payments/${paymentId}/release-payout`, headers: internal, payload: { decision: "release" } });
    expect(release.statusCode).toBe(201);
    expect(await wallet.balance(HELPER)).toBe(50);

    const credits = await app.inject({ method: "GET", url: "/credits", headers: { "x-user-id": HELPER } });
    expect(credits.json().balance).toBe(50);
    expect(credits.json().history.map((h: { reason: string }) => h.reason)).toContain("payout");
  });

  it("402s when the learner doesn't have enough credits", async () => {
    const { app, wallet } = setup();
    const { confirm } = await pay(app, { amountCents: 45, currency: "CREDITS" });
    expect(confirm.statusCode).toBe(402);
    expect(confirm.json().code).toBe("insufficient_credits");
    expect(await wallet.balance(LEARNER)).toBe(30);
  });

  it("gives the credits back on refund", async () => {
    const { app, wallet } = setup();
    const { paymentId } = await pay(app, { amountCents: 20, currency: "CREDITS" });
    const refund = await app.inject({ method: "POST", url: `/internal/payments/${paymentId}/refund`, headers: internal });
    expect(refund.statusCode).toBe(200);
    expect(await wallet.balance(LEARNER)).toBe(30);
  });

  it("only allows credits for 1:1 sessions", async () => {
    const { app } = setup();
    const res = await app.inject({
      method: "POST",
      url: "/internal/payments/collect",
      headers: internal,
      payload: { userId: LEARNER, amountCents: 1000, type: "seminar_entry", referenceType: "seminar_registration", referenceId: crypto.randomUUID(), currency: "CREDITS" },
    });
    expect(res.statusCode).toBe(400);
  });
});

describe("parent spend limit", () => {
  it("allows payments under the limit and blocks the one that would cross it", async () => {
    const { app, parentsClient } = setup();
    parentsClient.limits.set(LEARNER, [null, 15000]);
    expect((await pay(app, { amountCents: 10000 })).confirm.statusCode).toBe(200);
    const blocked = await pay(app, { amountCents: 6000 });
    expect(blocked.confirm.statusCode).toBe(402);
    expect(blocked.confirm.json().code).toBe("parent_limit");
  });

  it("does not cap credits", async () => {
    const { app, parentsClient } = setup();
    parentsClient.limits.set(LEARNER, [0]);
    expect((await pay(app, { amountCents: 10, currency: "CREDITS" })).confirm.statusCode).toBe(200);
  });

  it("fails closed when the limits can't be read", async () => {
    const { app, parentsClient } = setup();
    parentsClient.fail = true;
    expect((await pay(app, { amountCents: 1000 })).confirm.statusCode).toBe(503);
  });

  it("reports rupees spent since a date for the parent view", async () => {
    const { app } = setup();
    await pay(app, { amountCents: 2500 });
    await pay(app, { amountCents: 10, currency: "CREDITS" });
    const res = await app.inject({ method: "GET", url: `/internal/users/${LEARNER}/spend?since=2026-12-01T00:00:00Z`, headers: internal });
    expect(res.json()).toEqual({ totalCents: 2500 });
    const bad = await app.inject({ method: "GET", url: `/internal/users/${LEARNER}/spend?since=nope`, headers: internal });
    expect(bad.statusCode).toBe(400);
  });
});

describe("answer clips", () => {
  it("collects a clip purchase with a 70/30 split", async () => {
    const { app, repo } = setup();
    const { paymentId, confirm } = await pay(app, { type: "answer_clip", referenceType: "clip_purchase", amountCents: 1000 });
    expect(confirm.statusCode).toBe(200);
    const p = await repo.getById(paymentId);
    expect(p?.platformFeeCents).toBe(300);
    expect(p?.recipientAmountCents).toBe(700);
  });

  it("pays the helper as soon as the unlock is confirmed, once", async () => {
    const { app } = setup();
    const { paymentId } = await pay(app, { type: "answer_clip", referenceType: "clip_purchase", amountCents: 1000 });
    const payouts = await app.inject({ method: "GET", url: "/payouts", headers: { "x-user-id": HELPER } });
    expect(payouts.json()).toEqual([expect.objectContaining({ amountCents: 700, status: "pending" })]);
    const again = await app.inject({ method: "POST", url: `/internal/payments/${paymentId}/release-payout`, headers: internal, payload: { decision: "release" } });
    expect(again.statusCode).toBe(200);
  });

  it("tells other services whether a payment went through", async () => {
    const { app } = setup();
    const { paymentId } = await pay(app, { type: "answer_clip", referenceType: "clip_purchase", amountCents: 1000 });
    const res = await app.inject({ method: "GET", url: `/internal/payments/${paymentId}`, headers: internal });
    expect(res.json()).toMatchObject({ id: paymentId, userId: LEARNER, type: "answer_clip", status: "completed" });
    expect((await app.inject({ method: "GET", url: `/internal/payments/${paymentId}` })).statusCode).toBe(401);
  });
});
