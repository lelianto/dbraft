import assert from "node:assert/strict";
import test from "node:test";

const skip = !process.features.typescript && "this Node build cannot load TypeScript";
const {calendarRange, calendarDate, moveCalendarDate, calendarResult} = skip ? {} : await import("../lib/backup-calendar.ts");

test("calendar bounds respect local days and both DST shifts", {skip}, () => {
  const range = (date, mode, zone) => calendarRange(date, mode, zone);
  assert.deepEqual(range("2026-03-08", "day", "America/New_York"), {
    from: "2026-03-08T05:00:00.000Z", to: "2026-03-09T04:00:00.000Z", first: "2026-03-08", last: "2026-03-08",
  });
  assert.equal(range("2026-11-01", "day", "America/New_York").to, "2026-11-02T05:00:00.000Z");
  assert.equal(calendarDate("2026-12-25T18:00:00Z", "Asia/Jakarta"), "2026-12-26");
  assert.equal(range("2026-12-25", "week", "Pacific/Auckland").first, "2026-12-21");
  assert.equal(range("2026-02-21", "month", "UTC").last, "2026-02-28");
  assert.equal(moveCalendarDate("2026-01-31", "month", 1), "2026-02-01");
  assert.throws(() => range("2026-02-30", "day", "UTC"), RangeError);
  assert.throws(() => range("2026-02-20", "day", "Mars/Base"), RangeError);
});

test("calendar keeps verified fields from healthy connections and reports partial failure", {skip}, () => {
  const range = calendarRange("2026-12-25", "day", "UTC");
  const available = {id: "good", name: "Good"};
  const unavailable = {id: "down", name: "Down"};
  const result = calendarResult(range, [
    {...available, items: [{ID: "backup", At: range.from, Status: "succeeded", Recorded: true, token: "synthetic-secret"},
      {ID: "out-of-range", At: range.to, Status: "failed", Recorded: true}], more: false},
    {...unavailable, items: [], unavailable: true, more: false},
  ]);
  assert.deepEqual(result.events, [{database: "good", id: "backup", at: range.from, status: "succeeded", recorded: true}]);
  assert.deepEqual(result.connections, [{...available, more: false, unavailable: false}, {...unavailable, more: false, unavailable: true}]);
  assert.deepEqual(calendarResult(range, []).events, []);
});

test("calendar includes both midnights when a clock change revisits the previous date", {skip}, () => {
  const zone = "America/St_Johns";
  const previous = calendarRange("2009-10-31", "day", zone);
  const range = calendarRange("2009-11-01", "day", zone);
  assert.equal(previous.to, "2009-11-01T03:30:00.000Z");
  assert.equal(range.from, "2009-11-01T02:30:00.000Z");
  const source = {
    id: "orders", name: "Orders", more: false,
    items: [["first", "2009-11-01T02:30:30Z"], ["previous", "2009-11-01T02:45:00Z"], ["second", "2009-11-01T03:30:30Z"]]
      .map(([ID, At]) => ({ID, At, Status: "succeeded", Recorded: true})),
  };
  assert.deepEqual(calendarResult(range, [source], zone).events.map(event => event.id), ["first", "second"]);
  assert.deepEqual(calendarResult(previous, [source], zone).events.map(event => event.id), ["previous"]);
  const skipped = calendarRange("2011-12-30", "day", "Pacific/Apia");
  assert.equal(skipped.from, skipped.to);
});
