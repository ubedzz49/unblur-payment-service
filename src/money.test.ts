import { describe, expect, it } from "vitest";
import { formatRupees } from "./money.js";

describe("formatRupees", () => {
  it("drops .00 for whole rupees and keeps paise otherwise", () => {
    expect(formatRupees(4900)).toBe("₹49");
    expect(formatRupees(4950)).toBe("₹49.50");
    expect(formatRupees(0)).toBe("₹0");
  });
});
