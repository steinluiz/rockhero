import { expect, test } from "bun:test";
import { nearestDifficulty } from "./chart-selection.ts";

test("a song without the picked level plays the closest one it charts", () => {
  expect(nearestDifficulty(["expert"], "medium")).toBe("expert");
  expect(nearestDifficulty(["hard", "expert"], "easy")).toBe("hard");
  expect(nearestDifficulty(["easy", "expert"], "hard")).toBe("expert");
  // Equally far: the easier level.
  expect(nearestDifficulty(["easy", "hard"], "medium")).toBe("easy");
  expect(nearestDifficulty(["medium", "hard"], "medium")).toBe("medium");
  expect(nearestDifficulty([], "hard")).toBe("hard");
});
