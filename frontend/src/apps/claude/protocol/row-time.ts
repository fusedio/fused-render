// The muted clock on the first row of a run of tool rows: "9:57 am", with a
// short date in front when it was not today. Epoch seconds in.
export function rowTime(ts: number | null | undefined, now: Date = new Date()): string {
  if (typeof ts !== "number" || !Number.isFinite(ts) || ts <= 0) return "";
  const d = new Date(ts * 1000);
  let h = d.getHours();
  const ap = h >= 12 ? "pm" : "am";
  h = h % 12 || 12;
  const clock = `${h}:${String(d.getMinutes()).padStart(2, "0")} ${ap}`;
  if (d.toDateString() === now.toDateString()) return clock;
  const mon = d.toLocaleString("en-US", { month: "short" });
  return `${mon} ${d.getDate()}, ${clock}`;
}
