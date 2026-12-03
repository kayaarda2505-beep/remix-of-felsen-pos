import { describe, expect, it } from "vitest";
import { formatScheduledTime } from "./scheduled-time";

describe("Geplante Schweizer Lieferzeit", () => {
  it("behält die ausgewählten 18:00 am 03.12. ohne Zeitzone", () => {
    expect(formatScheduledTime("2026-12-03T18:00")).toBe("03.12., 18:00");
    expect(formatScheduledTime("2026-12-03T18:00:00")).toBe("03.12., 18:00");
  });
  it("verschiebt unzonierte Zeiten auch im Sommer nicht", () => {
    expect(formatScheduledTime("2026-07-03T18:00")).toBe("03.07., 18:00");
  });
  it("rechnet explizite UTC-Zeit genau einmal nach Zürich um", () => {
    expect(formatScheduledTime("2026-12-03T17:00:00Z")).toBe("03.12., 18:00");
    expect(formatScheduledTime("2026-07-03T16:00:00Z")).toBe("03.07., 18:00");
  });
  it("berücksichtigt einen ausdrücklich angegebenen Offset", () => {
    expect(formatScheduledTime("2026-12-03T18:00:00+01:00")).toBe("03.12., 18:00");
  });
  it("behält bereits formatierte Zeiten bei", () => {
    expect(formatScheduledTime("03.12., 18:00")).toBe("03.12., 18:00");
    expect(formatScheduledTime("18:00")).toBe("18:00");
    expect(formatScheduledTime("sofort")).toBe("");
  });
});