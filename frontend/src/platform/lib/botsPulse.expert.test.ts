import { describe, expect, test } from "bun:test";
import { expertPulseRow } from "./botsPulse";
import type { Expert } from "./experts";

// D1638: the left +'s list rows an expert from this.
const expert = (over: Partial<Expert>): Expert =>
  ({ id: "e1", name: "Ledger", about: "Month-end\n close rules", working: false, created: 5, last: null, ...over }) as Expert;

describe("an expert as a pulse row", () => {
  test("with no chat yet it reads what it is about, on one line, with no time", () => {
    const row = expertPulseRow(expert({}));
    expect(row.expert).toBe(true);
    expect(row.last_text).toBe("Month-end close rules");
    expect(row.last_ts).toBe(0);
    expect(row.created).toBe(5);
  });

  test("with a chat it reads its last line and when; working reads as running", () => {
    const row = expertPulseRow(expert({ working: true, last: { text: "Posted the accruals", at: 42 } }));
    expect(row.last_text).toBe("Posted the accruals");
    expect(row.last_ts).toBe(42);
    expect(row.status).toBe("running");
  });
});
