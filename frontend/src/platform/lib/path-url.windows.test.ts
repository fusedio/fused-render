// Windows paths through the frontend's path helpers. Every case here must
// agree with fused_render/paths.py (tests/test_paths_identity.py): the server
// and the shell key stores and URLs on the same canonical spelling.
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  canonFsPath,
  encodeFsPathSegments,
  fsPathKey,
  isAbsFsPath,
  isUncPath,
  isWindowsHost,
  isWithinFsPath,
  namedFsRoot,
  noteWindowsHost,
  parentFsPath,
  rootedFsPath,
  sameFsPath,
} from "./path-url";
import { basename, dirname } from "./format";

// Module state shared by every test file in the run: start and end each case
// on the POSIX default, whatever a neighbouring suite decoded.
beforeEach(() => noteWindowsHost(false));
afterEach(() => noteWindowsHost(false));

const decode = (segments: string) =>
  rootedFsPath(segments.split("/").map(decodeURIComponent).join("/"));

describe("canonFsPath", () => {
  test.each([
    ["c:\\Users\\Me", "C:/Users/Me"],
    ["C:/Users\\Me/a b.py", "C:/Users/Me/a b.py"],
    ["d:\\", "D:/"],
    ["\\\\server\\share\\dir\\x.py", "//server/share/dir/x.py"],
    ["\\\\server\\share/dir", "//server/share/dir"],
    ["\\\\?\\c:\\very\\long", "C:/very/long"],
    ["\\\\?\\UNC\\server\\share\\x", "//server/share/x"],
  ])("%s -> %s", (raw, want) => {
    expect(canonFsPath(raw)).toBe(want);
    expect(canonFsPath(want)).toBe(want);
  });

  test.each(["/home/u/a.py", "/home/u/we\\ird.py", "//double/slash", "relative\\path", "C:relative", ""])(
    "%s is untouched",
    (posix) => {
      expect(canonFsPath(posix)).toBe(posix);
    },
  );
});

describe("isAbsFsPath", () => {
  test("every OS's absolute path", () => {
    for (const p of ["/x", "C:\\x", "c:/x", "\\\\srv\\share", "//srv/share"]) expect(isAbsFsPath(p)).toBe(true);
    for (const p of ["x", "C:x", "C:", "", ".\\x", null, undefined]) expect(isAbsFsPath(p)).toBe(false);
  });
});

describe("fsPathKey", () => {
  test("two spellings of one Windows file share a key", () => {
    const keys = ["c:\\Users\\Me\\App\\main.py", "C:/users/me/app/MAIN.PY", "\\\\?\\C:\\Users\\Me\\App\\main.py"].map(
      fsPathKey,
    );
    expect(new Set(keys).size).toBe(1);
    expect(sameFsPath("C:/Users/Me/", "c:\\users\\me")).toBe(true);
    expect(fsPathKey("C:")).toBe("c:/");
    expect(fsPathKey("C:/")).toBe("c:/");
  });
  test("a POSIX key keeps its case", () => {
    expect(fsPathKey("/Home/U/A.py")).toBe("/Home/U/A.py");
    expect(fsPathKey("/home/u/")).toBe("/home/u");
    expect(fsPathKey("/")).toBe("/");
    expect(sameFsPath("/a/B", "/a/b")).toBe(false);
  });
  test("a UNC key folds case only on a Windows host", () => {
    expect(fsPathKey("//Srv/Share/X")).toBe("//Srv/Share/X");
    noteWindowsHost(true);
    expect(fsPathKey("//Srv/Share/X")).toBe("//srv/share/x");
    expect(sameFsPath("\\\\SRV\\share\\x", "//srv/Share/X")).toBe(true);
  });
  test("isWithinFsPath is case-blind for a drive and segment-aware", () => {
    expect(isWithinFsPath("c:\\Users\\ME\\proj\\a.py", "C:/Users/me")).toBe(true);
    expect(isWithinFsPath("C:/Users/me-old/a.py", "C:/Users/me")).toBe(false);
    expect(isWithinFsPath("D:/Users/me/a.py", "C:/Users/me")).toBe(false);
    expect(isWithinFsPath("C:/anything", "C:/")).toBe(true);
    expect(isWithinFsPath("/a/bc", "/a/b")).toBe(false);
    expect(isWithinFsPath("/a/b/c", "/a/b")).toBe(true);
    expect(isWithinFsPath("/x", "/")).toBe(true);
  });
});

describe("the view URL", () => {
  test("a drive path round-trips with its drive letter upper-cased", () => {
    expect(encodeFsPathSegments("c:\\Users\\x y")).toBe("C%3A/Users/x%20y");
    expect(decode("C%3A/Users/x%20y")).toBe("C:/Users/x y");
    expect(decode("c%3A/Users")).toBe("C:/Users");
    expect(decode("c%3A")).toBe("C:/");
  });
  test("a UNC path keeps its identity through its first segment", () => {
    expect(encodeFsPathSegments("\\\\server\\share\\a b")).toBe("%5C%5Cserver/share/a%20b");
    expect(decode("%5C%5Cserver/share/a%20b")).toBe("//server/share/a b");
    // The canonical spelling encodes the same way once the host is known.
    expect(encodeFsPathSegments("//server/share/a")).toBe("%5C%5Cserver/share/a");
    // A URL from before UNC paths were segmented still opens.
    expect(decode("%5C%5Cserver%5Cshare%5Cfile")).toBe("//server/share/file");
  });
  test("decoding a Windows URL is how the shell learns the host before config loads", () => {
    expect(isWindowsHost()).toBe(false);
    decode("tmp/x");
    expect(isWindowsHost()).toBe(false);
    decode("C%3A/Users");
    expect(isWindowsHost()).toBe(true);
  });
  test("off Windows a doubled slash is not a UNC path", () => {
    expect(isUncPath("//x/y")).toBe(false);
    expect(encodeFsPathSegments("//x/y")).toBe("x/y");
    expect(parentFsPath("//x/y")).toBe("//x");
  });
});

describe("parentFsPath on Windows", () => {
  test("a UNC path bottoms out at its share", () => {
    noteWindowsHost(true);
    expect(parentFsPath("//srv/share/a/b")).toBe("//srv/share/a");
    expect(parentFsPath("//srv/share/a")).toBe("//srv/share");
    expect(parentFsPath("//srv/share")).toBe("//srv/share");
  });
  test("a lower-case drive comes back canonical", () => {
    expect(parentFsPath("c:\\Users\\x")).toBe("C:/Users");
    expect(parentFsPath("c:\\x")).toBe("C:/");
  });
});

describe("namedFsRoot", () => {
  test("a drive is the root crumb", () => {
    expect(namedFsRoot("C:/Users/me")).toEqual({ root: "C:/", label: "C:", parts: ["Users", "me"] });
    expect(namedFsRoot("d:\\")).toEqual({ root: "D:/", label: "D:", parts: [] });
    expect(namedFsRoot("C:")).toEqual({ root: "C:/", label: "C:", parts: [] });
  });
  test("a UNC share is the root crumb, never '/server'", () => {
    noteWindowsHost(true);
    expect(namedFsRoot("//srv/share/a/b")).toEqual({ root: "//srv/share", label: "//srv/share", parts: ["a", "b"] });
    expect(namedFsRoot("\\\\srv\\share")).toEqual({ root: "//srv/share", label: "//srv/share", parts: [] });
  });
  test("a POSIX path has the nameless root", () => {
    expect(namedFsRoot("/home/u")).toBeNull();
    expect(namedFsRoot("//x/y")).toBeNull();
  });
});

// "Download canvas" on Windows named the zip after the whole path
// ("Downloads/C:\\Users\\…\\canvas_227.zip") because basename split on "/" only.
describe("format basename/dirname on Windows paths", () => {
  test("a backslash drive path yields its last segment", () => {
    expect(basename("C:\\Users\\Me\\Fused\\canvas\\prod\\user\\canvas_227")).toBe("canvas_227");
    expect(basename("C:/Users/Me/a.txt")).toBe("a.txt");
    expect(basename("\\\\server\\share\\x\\y.csv")).toBe("y.csv");
    expect(dirname("C:\\Users\\Me\\a.txt")).toBe("C:/Users/Me");
    expect(dirname("C:\\a")).toBe("C:/");
  });
  test("POSIX keeps a backslash as part of a name", () => {
    expect(basename("/tmp/we\\ird")).toBe("we\\ird");
    expect(dirname("/tmp/we\\ird")).toBe("/tmp");
    expect(dirname("a")).toBe("");
  });
});
