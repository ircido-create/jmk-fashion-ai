import { describe, it, expect } from "vitest";
import { saleDateToIso } from "@/components/sales/SaleDateDialog";
import { toSaoPauloDate } from "@/lib/tz";

describe("saleDateToIso", () => {
  it("mantém o dia escolhido no fuso de Brasília (meio-dia, sem virar o dia)", () => {
    expect(toSaoPauloDate(saleDateToIso("2026-11-30"))).toBe("2026-11-30");
    expect(toSaoPauloDate(saleDateToIso("2026-12-01"))).toBe("2026-12-01");
  });
});
