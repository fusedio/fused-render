import { installDomShim } from "@platform/lib/testDomShim";
installDomShim();
import { expect, test } from "bun:test";

import { PERMISSION_LABELS } from "@platform/lib/permission-modes";

const { PERMISSION_CHOICES } = await import("./toggles");

test("the default-permission select offers every mode the prefs accept", () => {
  expect([...PERMISSION_CHOICES].sort() as string[]).toEqual(Object.keys(PERMISSION_LABELS).sort());
  expect(PERMISSION_CHOICES).not.toContain("riskyStrict");
});
