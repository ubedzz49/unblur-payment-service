// Rupee amounts for notification copy, matching the app: whole rupees without decimals (₹49),
// paise only when there are some (₹49.50).
export function formatRupees(amountCents: number): string {
  const rupees = amountCents / 100;
  return Number.isInteger(rupees) ? `₹${rupees}` : `₹${rupees.toFixed(2)}`;
}

// an amount in its own unit: rupees for INR payments, credits for teach-to-learn payments
export function formatAmount(amount: number, currency: string): string {
  if (currency === "CREDITS") return `${amount} credit${amount === 1 ? "" : "s"}`;
  return formatRupees(amount);
}
