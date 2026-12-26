import { describe, expect, it } from "vitest";
import { Deadline } from "../../packages/core/dist/timing.js";

describe("Deadline.observe", () => {
  it("rejects with the operation's own error when it throws before returning a promise, and leaves no unhandled rejection", async () => {
    const unhandled: unknown[] = [];
    const record = (reason: unknown) => { unhandled.push(reason); };
    process.on("unhandledRejection", record);
    try {
      const deadline = new Deadline(1_000, new AbortController().signal);
      await expect(deadline.observe(() => { throw new Error("thrown while building the call"); })).rejects.toThrow("thrown while building the call");
      // Give a stray timeout rejection a chance to surface.
      await new Promise((done) => setTimeout(done, 20));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", record);
    }
  });
});
