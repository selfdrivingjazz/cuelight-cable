import { expect, it, vi } from "vitest";
import { retryDelay } from "./retry.ts";

it("spreads simultaneous retries without exceeding the range or guide backoff", () => {
  using random = vi.spyOn(Math, "random");
  for (const ceiling of [250, 1500, 15_000]) {
    random.mockReturnValueOnce(0).mockReturnValueOnce(0.99);
    const early = retryDelay(ceiling);
    const late = retryDelay(ceiling);
    expect(early).toBeGreaterThan(0);
    expect(late - early).toBeGreaterThan(ceiling / 10);
    expect(late).toBeLessThanOrEqual(ceiling);
  }
});
