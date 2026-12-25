import { PaymentType } from "./payments/repository.js";

// Who gets what share of a payment, by what it pays for. Credits carry no fee: they are the
// free, teach-to-learn side of the marketplace.
//   1:1 session, seminar entry: 10% to Unblur, the rest to the helper or host
//   GD organiser fee: all of it is Unblur's (it pays for running the discussion)
//   GD entry: all of it goes to the organiser (the organiser already paid Unblur)
//   answer clip: 30% to Unblur, 70% to the helper (a digital-goods split; nothing live to run)
export const PLATFORM_SHARE: Record<PaymentType, number> = {
  resolution: 0.1,
  seminar_entry: 0.1,
  gd_organizer: 1,
  gd_entry: 0,
  answer_clip: 0.3,
};

export interface FeeSplit {
  platformFeeCents: number;
  recipientAmountCents: number;
}

// rounded, not truncated, and the recipient gets the remainder, so the two always add up
export function splitFee(type: PaymentType, currency: string, amountCents: number): FeeSplit {
  const share = currency === "CREDITS" ? 0 : PLATFORM_SHARE[type];
  const platformFeeCents = Math.round(amountCents * share);
  return { platformFeeCents, recipientAmountCents: amountCents - platformFeeCents };
}
