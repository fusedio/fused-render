// One query-string writer, textual, for the shell's own param writes
// (lib/snapshot-clear's `_snapshot`). It outlived the file view's `_side`
// split it was written for.
//
// SET OR DELETE ONE PARAM, TEXTUALLY, LEAVING EVERY OTHER BYTE ALONE. `null`
// deletes; a value is appended (a replaced key therefore moves to the end, which
// is the only difference from URLSearchParams.set and is not something any reader
// can see).
//
// It exists because URLSearchParams was the writer and a round trip through it
// RE-ENCODES what it merely passes through: `stretch=2,1471` came back as
// `stretch=2%2C1471`, `sel=a b` as `sel=a+b`. Whatever this module returns is what
// goes in the address bar AND what the recents store records, and a recorded query
// is the shell's verbatim — the same reason the strip beside it is textual
// (platform/lib/session-params).
export function writeQueryParam(
  search: string,
  key: string,
  value: string | null
): string {
  const kept = search
    .split("&")
    .filter((p) => p !== "" && p.split("=", 1)[0] !== key);
  if (value !== null) kept.push(key + "=" + value);
  return kept.join("&");
}
