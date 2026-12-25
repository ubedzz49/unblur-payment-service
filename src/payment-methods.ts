import { PaymentGateway } from "./gateway/provider.js";
import { CreditWallet } from "./credits/wallet.js";
import { Payment, Payout } from "./payments/repository.js";

// How money actually moves, by payment currency (strategy pattern). The routes run the same
// flow for every payment (collect, confirm, release payout, refund) and ask the method to do
// the moving, so adding a real gateway or another currency doesn't touch a route.

export type ChargeOutcome = "completed" | "failed" | "insufficient_credits";

export interface PaymentMethod {
  charge(payment: Payment): Promise<ChargeOutcome>;
  refund(payment: Payment): Promise<void>;
  // the recipient actually receives the payout (called when a payout is released)
  settlePayout(payout: Payout): Promise<void>;
}

// Rupees through the payment gateway (the sandbox for now). Refunds and payouts are records only
// until a real gateway is connected.
export class MoneyMethod implements PaymentMethod {
  constructor(private readonly gateway: PaymentGateway) {}

  async charge(payment: Payment): Promise<ChargeOutcome> {
    return this.gateway.simulateOutcome(payment.id, payment.amountCents);
  }

  async refund(): Promise<void> {}

  async settlePayout(): Promise<void> {}
}

// Teach-to-learn credits from the payer's wallet. The payment id (or payout id) is the ledger
// reference, so a retried charge, refund or payout moves credits once.
export class CreditsMethod implements PaymentMethod {
  constructor(private readonly wallet: CreditWallet) {}

  async charge(payment: Payment): Promise<ChargeOutcome> {
    const result = await this.wallet.debit({
      userId: payment.userId,
      amount: payment.amountCents,
      reason: "payment",
      referenceType: "payment",
      referenceId: payment.id,
    });
    return result === "insufficient" ? "insufficient_credits" : "completed";
  }

  async refund(payment: Payment): Promise<void> {
    await this.wallet.credit({ userId: payment.userId, amount: payment.amountCents, reason: "refund", referenceType: "payment", referenceId: payment.id });
  }

  async settlePayout(payout: Payout): Promise<void> {
    await this.wallet.credit({ userId: payout.userId, amount: payout.amountCents, reason: "payout", referenceType: "payout", referenceId: payout.id });
  }
}

export class PaymentMethods {
  constructor(
    private readonly money: PaymentMethod,
    private readonly credits: PaymentMethod,
  ) {}

  for(payment: Pick<Payment, "currency">): PaymentMethod {
    return payment.currency === "CREDITS" ? this.credits : this.money;
  }
}
