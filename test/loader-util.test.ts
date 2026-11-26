import { describe, expect, test } from "bun:test";
import { modelsResemble } from "../loader/util.ts";

describe("modelsResemble", () => {
  test("matches decorated forms of the selected model", () => {
    expect(modelsResemble("anthropic/claude-opus-4-6", "claude-opus-4-6-20260101")).toBe(true);
    expect(modelsResemble("qwen38-heretic", "qwen38-heretic-gsq")).toBe(true);
    expect(modelsResemble("host/qwen38-heretic-q4", "heretic-qwen38-q4-custom")).toBe(true);
  });

  test("matches a response that is the selected id cut short at a token boundary", () => {
    const selected = "qwen38-heretic-gsq-iq3s_llamacpp_256k";
    for (const [response, expected] of [
      ["qwen38-heretic", true],
      ["host/Qwen38-Heretic-GSQ", true],
      ["qwen38-heretic-gsq-iq3s_llamacpp_256k", true],
      ["qwen38", false],
      ["qwen3-heretic", false],
      ["qwen38-hereti", false],
      ["qwen38-heretic-gsq-iq4s", false],
      ["qwen38-flash", false],
      ["qwen38-heretic-gsq-iq3s_llamacpp_256k-extra", true],
    ] as const) {
      expect(modelsResemble(selected, response)).toBe(expected);
    }
  });
});
