import { describe, expect, it } from "vitest";

import { dropClientPosition, formatDroppedPaths, quoteDroppedPath } from "./fileDrop";

describe("quoteDroppedPath", () => {
  it("leaves plain POSIX paths unquoted", () => {
    expect(quoteDroppedPath("/Users/jacob/Desktop/cat.png", false)).toBe(
      "/Users/jacob/Desktop/cat.png",
    );
    expect(quoteDroppedPath("/tmp/a_b-c.1+2@3:4,5.jpg", false)).toBe("/tmp/a_b-c.1+2@3:4,5.jpg");
  });

  it("single-quotes POSIX paths with spaces, macOS narrow spaces, or shell metacharacters", () => {
    expect(
      quoteDroppedPath("/Users/jacob/Desktop/Screenshot 2026-12-04 at 8.02.47\u202fPM.png", false),
    ).toBe("'/Users/jacob/Desktop/Screenshot 2026-12-04 at 8.02.47\u202fPM.png'");
    expect(quoteDroppedPath("/tmp/image (1).png", false)).toBe("'/tmp/image (1).png'");
    expect(quoteDroppedPath("/tmp/$HOME`id`.png", false)).toBe("'/tmp/$HOME`id`.png'");
  });

  it("escapes embedded single quotes on POSIX", () => {
    expect(quoteDroppedPath("/tmp/jacob's photo.png", false)).toBe("'/tmp/jacob'\\''s photo.png'");
  });

  it("quotes Windows paths only when they contain spaces or special characters", () => {
    expect(quoteDroppedPath("C:\\Users\\jacob\\cat.png", true)).toBe("C:\\Users\\jacob\\cat.png");
    expect(quoteDroppedPath("C:\\Users\\jacob\\My Photos\\cat.png", true)).toBe(
      '"C:\\Users\\jacob\\My Photos\\cat.png"',
    );
    expect(quoteDroppedPath('C:\\tmp\\a"b.png', true)).toBe('"C:\\tmp\\a\\"b.png"');
  });
});

describe("formatDroppedPaths", () => {
  it("joins multiple paths with spaces and drops empty entries", () => {
    expect(
      formatDroppedPaths(["", "/tmp/one.png", "/tmp/two shots.png", ""], false),
    ).toBe("/tmp/one.png '/tmp/two shots.png'");
  });

  it("returns empty text when there are no paths", () => {
    expect(formatDroppedPaths([], false)).toBe("");
    expect(formatDroppedPaths([""], false)).toBe("");
  });
});

describe("dropClientPosition", () => {
  it("keeps macOS and Linux coordinates as-is on high-DPI displays", () => {
    expect(dropClientPosition({ x: 420, y: 310 }, { windows: false, devicePixelRatio: 2 })).toEqual(
      { x: 420, y: 310 },
    );
  });

  it("divides Windows physical coordinates by the device pixel ratio", () => {
    expect(dropClientPosition({ x: 600, y: 300 }, { windows: true, devicePixelRatio: 1.5 })).toEqual(
      { x: 400, y: 200 },
    );
  });

  it("ignores a non-positive device pixel ratio", () => {
    expect(dropClientPosition({ x: 100, y: 200 }, { windows: true, devicePixelRatio: 0 })).toEqual({
      x: 100,
      y: 200,
    });
  });
});
