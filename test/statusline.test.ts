import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createSettingsState, saveSettings } from "../statusline/settings.ts";
import { installStatusline } from "../statusline/index.ts";
import { KeybindingsManager } from "/Users/korenkrita/.bun/install/global/node_modules/@earendil-works/pi-coding-agent/dist/core/keybindings.js";
import { getEditorTheme } from "/Users/korenkrita/.bun/install/global/node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import * as themeModule from "/Users/korenkrita/.bun/install/global/node_modules/@earendil-works/pi-coding-agent/dist/modes/interactive/theme/theme.js";
import { stripTerminalSequences } from "@earendil-works/pi-tui";

const agentDir = () => process.env.PI_CODING_AGENT_DIR!;
const ownFile = () => join(agentDir(), "pi-frame", "statusline.json");
const legacyFile = () => join(agentDir(), "pi-topping-statusline", "settings.json");
const write = (file: string, data: unknown) => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(data));
};

describe("statusline settings", () => {
  afterEach(() => {
    rmSync(ownFile(), { force: true });
    rmSync(legacyFile(), { force: true });
  });

  test("pi-topping-statusline settings seed the first run", () => {
    write(legacyFile(), { separator: "pipe", borderStyle: "heavy", segments: { provider: true } });
    const state = createSettingsState();
    expect(state.settings.separator).toBe("pipe");
    expect(state.settings.borderStyle).toBe("heavy");
    expect(state.settings.segments?.provider).toBe(true);
  });

  test("saving writes pi-frame's own file, which then wins over the legacy one", () => {
    write(legacyFile(), { separator: "pipe" });
    saveSettings({ separator: "slash" });
    expect(JSON.parse(readFileSync(ownFile(), "utf8")).separator).toBe("slash");
    expect(JSON.parse(readFileSync(legacyFile(), "utf8")).separator).toBe("pipe");
    expect(createSettingsState().settings.separator).toBe("slash");
  });

  test("no settings anywhere falls back to defaults without creating files", () => {
    expect(createSettingsState().settings).toEqual({});
    expect(existsSync(ownFile())).toBe(false);
  });

  test("the import happens once: later edits to the old file no longer leak in", () => {
    write(legacyFile(), { borderStyle: "heavy" });
    expect(createSettingsState().settings.borderStyle).toBe("heavy");
    write(legacyFile(), { borderStyle: "single" });
    expect(createSettingsState().settings.borderStyle).toBe("heavy");
  });

  test("a corrupt pi-frame file falls back to defaults, not to the old file", () => {
    write(legacyFile(), { borderStyle: "heavy" });
    mkdirSync(dirname(ownFile()), { recursive: true });
    writeFileSync(ownFile(), "{not json");
    expect(createSettingsState().settings).toEqual({});
  });
});


themeModule.initTheme("dark");

describe("boxed editor", () => {
  test("clicks land on the character drawn under the pointer", () => {
    const handlers: Record<string, Function[]> = {};
    let factory: any;
    installStatusline({
      on: (event: string, handler: Function) => (handlers[event] ??= []).push(handler),
      exec: async () => ({ code: 1, stdout: "", stderr: "", killed: false }),
      getThinkingLevel: () => "medium",
    } as any);
    const notices: string[] = [];
    const ctx: any = {
      hasUI: true,
      mode: "tui",
      cwd: process.cwd(),
      model: { id: "m1", provider: "p", contextWindow: 200_000 },
      getContextUsage: () => undefined,
      sessionManager: { getBranch: () => [], buildContextEntries: () => [], getEntries: () => [], getSessionName: () => undefined },
      ui: {
        theme: themeModule.theme,
        getEditorComponent: () => factory,
        setEditorComponent: (next: unknown) => (factory = next),
        notify: (message: string) => notices.push(message),
      },
    };
    for (const handler of handlers.session_start ?? []) handler({}, ctx);
    const tui: any = { requestRender() {}, terminal: { rows: 40, columns: 60 }, children: [] };
    const editor = factory(tui, getEditorTheme(), KeybindingsManager.create(agentDir()));
    editor.setText("abcdef\nghijkl");
    const lines: string[] = editor.render(60).map((line: string) => stripTerminalSequences(line));
    expect(notices).toEqual([]);
    expect(lines[1]).toStartWith("╭");
    const click = (text: string) => {
      const y = lines.findIndex((line) => line.includes(text));
      editor.handleMouse({ type: "click", button: "left", x: lines[y]!.indexOf(text), y, width: 60, height: lines.length, shift: false, alt: false, ctrl: false });
      return editor.getCursor();
    };
    expect(click("abcdef")).toEqual({ line: 0, col: 0 });
    expect(click("jkl")).toEqual({ line: 1, col: 3 });
    for (const handler of handlers.session_shutdown ?? []) handler({}, ctx);
  });
  test("honors cross-load Symbol.for markers, non-extensible editors, inner shutdown, and shared footer restore", () => {
    let factory: any;
    const mount = () => {
      const handlers: Record<string, Function[]> = {};
      installStatusline({
        on: (event: string, handler: Function) => (handlers[event] ??= []).push(handler),
        exec: async () => ({ code: 1, stdout: "", stderr: "", killed: false }),
        getThinkingLevel: () => "medium",
      } as any);
      return handlers;
    };
    const origFooterRender = function (this: { label: string }) {
      return ["cwd-line", "stats-line", this.label];
    };
    const FooterProto = { render: origFooterRender };
    const footer: any = Object.create(FooterProto);
    footer.label = "ext-status";
    footer.setAutoCompactEnabled = () => {};
    footer.setSession = () => {};
    const footerSlot = { component: footer, minSize: 1 };
    const tui: any = {
      requestRender() {},
      terminal: { rows: 40, columns: 60 },
      children: [footer],
      layoutRoot: { entries: [footerSlot] },
    };
    const ctx: any = {
      hasUI: true,
      mode: "tui",
      cwd: process.cwd(),
      model: { id: "m1", provider: "p", contextWindow: 200_000 },
      getContextUsage: () => undefined,
      sessionManager: { getBranch: () => [], buildContextEntries: () => [], getEntries: () => [], getSessionName: () => undefined },
      ui: {
        theme: themeModule.theme,
        getEditorComponent: () => factory,
        setEditorComponent: (next: unknown) => (factory = next),
        notify: () => {},
      },
    };

    // 1) Cross-load factory marker: active foreign owner stays untouched; once shut down, non-empty inner is reclaimed and restored on shutdown.
    let foreignActive = true;
    let sealedClicks = 0;
    const foreignInner = () =>
      Object.seal({
        render: () => ["┌────┐", "│seal│", "└────┘"],
        handleMouse: () => {
          sealedClicks++;
          return { handled: true };
        },
        invalidate() {},
      });
    const foreignFactory = () => ({ render: () => ["foreign"], invalidate() {} });
    Object.defineProperty(foreignFactory, Symbol.for("pi-frame/statusline/editor-factory"), {
      value: { active: () => foreignActive, inner: foreignInner },
    });
    factory = foreignFactory;

    const first = mount();
    for (const handler of first.session_start ?? []) handler({}, ctx);
    expect(factory).toBe(foreignFactory);

    foreignActive = false;
    const second = mount();
    for (const handler of second.session_start ?? []) handler({}, ctx);
    expect(factory).not.toBe(foreignFactory);
    const sealedEditor = factory(tui, getEditorTheme(), KeybindingsManager.create(agentDir()));
    const sealedLines: string[] = sealedEditor.render(60).map((line: string) => stripTerminalSequences(line));
    expect(sealedLines.filter((line) => line.includes("╭"))).toHaveLength(1);
    expect(sealedLines.some((line) => line.includes("seal"))).toBe(true);
    sealedEditor.handleMouse({ type: "click", button: "left", x: 3, y: 2, width: 60, height: sealedLines.length, shift: false, alt: false, ctrl: false });
    expect(sealedClicks).toBe(1);

    // Shutting down second restores foreignInner rather than foreignFactory.
    for (const handler of second.session_shutdown ?? []) handler({}, ctx);
    expect(factory).toBe(foreignInner);

    // 2) Live inner owner + unmarked forwarding wrapper -> single box even if inner shuts down while outer stays active.
    factory = undefined;
    const innerOwner = mount();
    for (const handler of innerOwner.session_start ?? []) handler({}, ctx);
    const innerFactory = factory;

    // Forwarding wrapper returns a brand-new object whose render/handleMouse delegate to the inner editor.
    const forwardingFactory = (t: any, et: any, kb: any) => {
      const innerEd = innerFactory(t, et, kb);
      return {
        render: (w: number) => innerEd.render(w),
        handleMouse: (e: any) => innerEd.handleMouse?.(e),
        invalidate: () => innerEd.invalidate(),
        setText: (s: string) => innerEd.setText(s),
      };
    };
    factory = forwardingFactory;
    const outerOwner = mount();
    for (const handler of outerOwner.session_start ?? []) handler({}, ctx);
    const wrappedEditor = factory(tui, getEditorTheme(), KeybindingsManager.create(agentDir()));
    wrappedEditor.setText("hello");
    const dualLines: string[] = wrappedEditor.render(60).map((line: string) => stripTerminalSequences(line));
    expect(dualLines.filter((line) => line.includes("╭"))).toHaveLength(1);
    expect(dualLines.some((line) => line.includes("hello"))).toBe(true);

    // Inner owner shuts down while outer wrapper still delegates to its editor: outer keeps the box intact.
    for (const handler of innerOwner.session_shutdown ?? []) handler({}, ctx);
    const afterInnerLines: string[] = wrappedEditor.render(60).map((line: string) => stripTerminalSequences(line));
    expect(afterInnerLines.filter((line) => line.includes("╭"))).toHaveLength(1);
    expect(afterInnerLines.some((line) => line.includes("hello"))).toBe(true);

    // Global box-render re-entrancy guard (cross-load Symbol.for) suppresses boxing when already inside an outer frame.
    const guardKey = Symbol.for("pi-frame/statusline/box-render-active");
    const globalReg = globalThis as unknown as Record<symbol, number | undefined>;
    globalReg[guardKey] = 1;
    try {
      const unboxedLines: string[] = wrappedEditor.render(60).map((line: string) => stripTerminalSequences(line));
      expect(unboxedLines.filter((line) => line.includes("╭"))).toHaveLength(0);
    } finally {
      globalReg[guardKey] = 0;
    }

    // 3) Cross-load shared footer patch & layout minSize: single slice across multiple owners, exact prototype restore on last shutdown.
    for (const handler of outerOwner.session_start ?? []) handler({}, ctx);
    expect(footer.render(80)).toEqual(["ext-status"]);
    expect(footerSlot.minSize).toBe(0);

    factory = undefined;
    const coOwner = mount();
    for (const handler of coOwner.session_start ?? []) handler({}, ctx);
    factory(tui, getEditorTheme(), KeybindingsManager.create(agentDir()));
    for (const handler of coOwner.session_start ?? []) handler({}, ctx);
    expect(footer.render(80)).toEqual(["ext-status"]);
    expect(footerSlot.minSize).toBe(0);
    const footerPatches = (globalThis as unknown as Record<symbol, WeakMap<object, any> | undefined>)[
      Symbol.for("pi-frame/statusline/footer-patches")
    ];
    expect(footerPatches?.has(footer)).toBe(true);

    for (const handler of coOwner.session_shutdown ?? []) handler({}, ctx);
    expect(footer.render(80)).toEqual(["ext-status"]);
    expect(footerSlot.minSize).toBe(0);

    for (const handler of outerOwner.session_shutdown ?? []) handler({}, ctx);
    for (const handler of first.session_shutdown ?? []) handler({}, ctx);
    expect(footer.render).toBe(origFooterRender);
    expect(Object.prototype.hasOwnProperty.call(footer, "render")).toBe(false);
    expect(footerSlot.minSize).toBe(1);
  });
});
