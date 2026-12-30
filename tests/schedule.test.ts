import { describe, expect, test } from "bun:test";
import "../src/time";
import { formatOccurrence, getOccurrences, nextOccurrence, timezoneFor } from "../src/schedule";

const PARIS_RULE = JSON.stringify({
  kind: "monthly_second_weekend",
  times: { Thu: "16:00-20:00", Fri: "09:00-17:00", Sat: "09:00-17:00", Sun: "10:00-16:00" },
});
const CANTON_RULE = JSON.stringify({
  kind: "first_monday_week",
  times: { Thu: "08:00-17:00", Fri: "08:00-17:00", Sat: "08:00-17:00", Sun: "08:00-16:00" },
});

const paris = { lat: 37.7096891, lon: -121.7184535, opening_hours: "", schedule_rules: PARIS_RULE };
const cdaFlea = { lat: 47.6698684, lon: -116.7762977, opening_hours: "May-Sep Su[2,-1] 10:00-15:00", schedule_rules: "" };
const canton = { lat: 32.5556, lon: -95.8644, opening_hours: "", schedule_rules: CANTON_RULE };
const shipshewana = { lat: 41.6723682, lon: -85.577686, opening_hours: "May-Sep Tu,We 08:00-16:00", schedule_rules: "" };
const roseBowl = { lat: 34.1598085, lon: -118.1666423, opening_hours: "Su[2] 05:00-15:00", schedule_rules: "" };

describe("schedule engine", () => {
  test("Paris Flea Market (Livermore) opens the Thursday–Sunday of the second weekend each month, matching the published 2027 dates", () => {
    const list = getOccurrences(paris, new Date("2026-12-30T00:00:00Z"), new Date("2027-05-01T00:00:00Z"), 16);
    const dates = list.map((o) => o.local_date);
    expect(dates).toEqual([
      "2027-01-07", "2027-01-08", "2027-01-09", "2027-01-10",
      "2027-02-11", "2027-02-12", "2027-02-13", "2027-02-14",
      "2027-03-11", "2027-03-12", "2027-03-13", "2027-03-14",
      "2027-04-08", "2027-04-09", "2027-04-10", "2027-04-11",
    ]);
    expect(list[0].local_start).toBe("16:00");
    expect(list[0].local_end).toBe("20:00");
    expect(list[3].local_start).toBe("10:00");
    expect(list[3].local_end).toBe("16:00");
    // Pacific time: January is PST (UTC-8), April is PDT (UTC-7).
    expect(list[0].start).toBe("2027-01-08T00:00:00.000Z");
    expect(list[12].start).toBe("2027-04-08T23:00:00.000Z");
    expect(timezoneFor(paris.lat, paris.lon)).toBe("America/Los_Angeles");
    expect(formatOccurrence(list[0])).toBe("Thu, Jan 7 · 4:00 PM–8:00 PM");
  });

  test("Coeur d'Alene Flea (CDA Flea) opens second + last Sundays, May–September", () => {
    const list = getOccurrences(cdaFlea, new Date("2026-12-30T00:00:00Z"), new Date("2027-09-30T00:00:00Z"), 12);
    expect(list.map((o) => o.local_date)).toEqual([
      "2027-05-09", "2027-05-30", "2027-06-13", "2027-06-27",
      "2027-07-11", "2027-07-25", "2027-08-08", "2027-08-29",
      "2027-09-12", "2027-09-26",
    ]);
    expect(list.every((o) => o.local_start === "10:00" && o.local_end === "15:00")).toBe(true);
    expect(list[0].start).toBe("2027-05-09T17:00:00.000Z"); // PDT
  });

  test("First Monday Canton opens Thursday through Sunday before the first Monday", () => {
    const list = getOccurrences(canton, new Date("2026-12-30T00:00:00Z"), new Date("2027-04-01T00:00:00Z"), 8);
    expect(list.map((o) => `${o.local_date} ${o.local_start}-${o.local_end}`)).toEqual([
      "2026-12-31 08:00-17:00", "2027-01-01 08:00-17:00", "2027-01-02 08:00-17:00", "2027-01-03 08:00-16:00",
      "2027-01-28 08:00-17:00", "2027-01-29 08:00-17:00", "2027-01-30 08:00-17:00", "2027-01-31 08:00-16:00",
    ]);
    // Texas is CST (UTC-6) in December/January.
    expect(list[0].start).toBe("2026-12-31T14:00:00.000Z");
  });

  test("Shipshewana and Rose Bowl opening_hours are parsed into market-local occurrences", () => {
    const ships = getOccurrences(shipshewana, new Date("2026-12-30T00:00:00Z"), new Date("2027-06-01T00:00:00Z"), 4);
    expect(ships.map((o) => o.local_date)).toEqual(["2027-05-04", "2027-05-05", "2027-05-11", "2027-05-12"]);
    expect(ships[0].local_start).toBe("08:00");
    expect(ships[0].local_end).toBe("16:00");
    const rose = getOccurrences(roseBowl, new Date("2027-01-01T00:00:00Z"), new Date("2027-04-01T00:00:00Z"), 3);
    expect(rose.map((o) => o.local_date)).toEqual(["2027-01-10", "2027-02-14", "2027-03-14"]);
    expect(rose[0].local_start).toBe("05:00");
    expect(rose[0].local_end).toBe("15:00");
  });

  test("markets without a machine-readable schedule do not invent occurrences", () => {
    const unknown = { lat: 40.7, lon: -74, opening_hours: "", schedule_rules: "", schedule: "Select weekends" };
    expect(getOccurrences(unknown, new Date("2027-01-01T00:00:00Z"), new Date("2027-12-31T00:00:00Z"))).toEqual([]);
    expect(nextOccurrence(unknown, new Date("2027-01-01T00:00:00Z"))).toBeNull();
    const invalid = { lat: 40.7, lon: -74, opening_hours: "definitely not valid opening hours", schedule_rules: "" };
    expect(getOccurrences(invalid, new Date("2027-01-01T00:00:00Z"), new Date("2027-02-01T00:00:00Z"))).toEqual([]);
  });
});
