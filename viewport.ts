// viewport.ts — keep the reader's place in the fullscreen transcript across a re-layout.
//
// Pi's fullscreen ScrollView remembers a line number, not a place in the document. When a
// display change re-flows rows above the viewport (Ctrl+O switching every tool row from one
// line to a full frame, a fold, a click that expands one tool), the same scrollTop now points
// at different content and the reader loses their place. This helper records which chat row
// (or header/resources block) is under the first viewport line, plus its in-row offset, and
// restores that place after the change.
//
// Positions come from the containers' own render layout (`rendered` in Pi 1.7+, `childLines`
// in Pi 1.6, falling back to `mouseLayout` in Pi 1.4/1.5; filled by Container.render on every
// frame at the transcript width), so they match what the layout engine produced. After the
// change the *document* is rendered once at that width: this runs pi-frame's chat.render hook
// (fold/tight recomputation), refreshes every container layout, and
// accounts for header/loaded-resources rows above the chat changing height. The ScrollView's
// bounds are then updated to the new content height before scrolling, so scrollTo() clamps
// against the new layout rather than the old one.
//
// Restoring never turns follow-end on: the reader was scrolled up, and landing on the last
// line by coincidence must not start auto-scrolling (`disableFollow`). Pi clears that
// suppression as soon as the viewport is no longer at the end.
//
// No-op (change still runs) when: the TUI is not a viewport TUI (regular mode), no chat is
// known, no layout has been computed yet, or the transcript is following its end.
//
// Read-only over pi internals except ScrollView.updateLayout()/scrollTo() on the transcript.
import { isViewportTUI, type ScrollView, type TUI } from "@earendil-works/pi-tui";

import type { ContainerLike, Renderable } from "./chat.ts";

interface RowLayoutEntry {
  component: Renderable;
  height: number;
}

interface RenderedContainerLayout {
  width: number;
  children: readonly Renderable[];
  heights: readonly number[];
}

interface ChildLinesLayout {
  width: number;
  children: readonly Renderable[];
  parts: readonly (readonly string[])[];
}

interface WithContainerLayout extends Renderable {
  children?: Renderable[];
  mountedRows?: readonly Renderable[];
  childComponents?: () => readonly Renderable[];
  rendered?: RenderedContainerLayout;
  childLines?: ChildLinesLayout;
  mouseLayout?: { width: number; children: readonly RowLayoutEntry[] };
}

interface LayoutBoxLike {
  component?: unknown;
  children?: LayoutBoxLike[];
  scrollView?: unknown;
}

interface AltScreenInternals {
  currentLayout?: { root: LayoutBoxLike; primaryScrollView?: ScrollView };
  getPrimaryScrollView?: () => ScrollView;
  requestRender?: () => void;
}

interface Anchor {
  tui: AltScreenInternals;
  scrollView: ScrollView;
  /** The ScrollView's child: pi's documentContainer. */
  document: WithContainerLayout;
  /** Chat rows, or document-level blocks while reading the header/resources. */
  container: WithContainerLayout;
  /** Siblings at anchor time; used to find a survivor when the row is gone. */
  order: Renderable[];
  index: number;
  /** Lines into the row at the first viewport line. */
  offset: number;
  width: number;
}

function readRowLayout(container: WithContainerLayout): { width: number; entries: readonly RowLayoutEntry[] } | undefined {
  const rendered = container.rendered as Partial<RenderedContainerLayout> | undefined;
  if (
    rendered &&
    typeof rendered.width === "number" &&
    Array.isArray(rendered.children) &&
    Array.isArray(rendered.heights) &&
    rendered.children.length === rendered.heights.length
  ) {
    return {
      width: rendered.width,
      entries: rendered.children.map((component, index) => ({
        component,
        height: rendered.heights![index]!,
      })),
    };
  }
  const childLines = container.childLines as Partial<ChildLinesLayout> | undefined;
  if (
    childLines &&
    typeof childLines.width === "number" &&
    Array.isArray(childLines.children) &&
    Array.isArray(childLines.parts) &&
    childLines.children.length === childLines.parts.length
  ) {
    return {
      width: childLines.width,
      entries: childLines.children.map((component, index) => ({
        component,
        height: childLines.parts![index]!.length,
      })),
    };
  }
  const legacy = container.mouseLayout as { width?: unknown; children?: unknown } | undefined;
  if (legacy && typeof legacy.width === "number" && Array.isArray(legacy.children)) {
    return { width: legacy.width, entries: legacy.children as readonly RowLayoutEntry[] };
  }
  return undefined;
}

function findScrollBox(box: LayoutBoxLike | undefined, scrollView: unknown): LayoutBoxLike | undefined {
  if (!box) return undefined;
  if (box.scrollView === scrollView) return box;
  for (const child of box.children ?? []) {
    const hit = findScrollBox(child, scrollView);
    if (hit) return hit;
  }
  return undefined;
}

/** Line offset of `target` inside `root`, summing last-frame container row heights through nested containers. */
function offsetWithin(root: WithContainerLayout, target: Renderable): number | undefined {
  if (root === target) return 0;
  const rows = readRowLayout(root)?.entries;
  if (!rows) return undefined;
  let y = 0;
  for (const entry of rows) {
    const inner = offsetWithin(entry.component as WithContainerLayout, target);
    if (inner !== undefined) return y + inner;
    y += entry.height;
  }
  return undefined;
}

function takeAnchor(tui: unknown, chat: WithContainerLayout | undefined): Anchor | undefined {
  if (!chat || !tui || typeof tui !== "object") return undefined;
  if (!isViewportTUI(tui as TUI)) return undefined;
  const internals = tui as unknown as AltScreenInternals;
  const layout = internals.currentLayout;
  if (!layout) return undefined;
  const scrollView = layout.primaryScrollView ?? internals.getPrimaryScrollView?.();
  if (!scrollView || scrollView.isFollowingEnd) return undefined;

  const document = findScrollBox(layout.root, scrollView)?.children?.[0]?.component as WithContainerLayout | undefined;
  if (!document) return undefined;
  const chatTop = offsetWithin(document, chat);
  if (chatTop === undefined) return undefined;
  // Global tool expansion also changes Pi's header and loaded resources. Anchor those
  // blocks by identity too, rather than leaving an absolute scrollTop in the old layout.
  const container = scrollView.scrollTop < chatTop ? document : chat;
  const rows = readRowLayout(container);
  if (!rows) return undefined;
  const target = scrollView.scrollTop - (container === chat ? chatTop : 0);

  const order = rows.entries.map((entry) => entry.component);
  let y = 0;
  for (let index = 0; index < rows.entries.length; index++) {
    const height = rows.entries[index]!.height;
    if (target < y + height) {
      return { tui: internals, scrollView, document, container, order, index, offset: Math.max(0, target - y), width: rows.width };
    }
    y += height;
  }
  // First viewport line is below the last chat row (trailing spacer): nothing to anchor.
  return undefined;
}

function restoreAnchor(anchor: Anchor): void {
  const { container } = anchor;
  const live = new Set<Renderable>(container.mountedRows ?? container.childComponents?.() ?? container.children ?? []);
  // The anchored row, or the first row after it that still exists.
  let row: Renderable | undefined;
  let offset = anchor.offset;
  for (let i = anchor.index; i < anchor.order.length; i++) {
    const candidate = anchor.order[i]!;
    if (live.has(candidate)) {
      row = candidate;
      if (i !== anchor.index) offset = 0;
      break;
    }
  }
  if (!row) return;

  // One document render at the transcript width: runs pi-frame's chat hook, refreshes
  // every container layout, and yields the new content height. The next frame renders the same.
  const contentHeight = anchor.document.render(anchor.width).length;
  const containerTop = offsetWithin(anchor.document, container);
  const rows = readRowLayout(container)?.entries;
  if (containerTop === undefined || !rows) return;
  let top = 0;
  let rowHeight = 0;
  for (const entry of rows) {
    if (entry.component === row) {
      rowHeight = entry.height;
      break;
    }
    top += entry.height;
  }
  const clampedOffset = Math.min(offset, Math.max(0, rowHeight - 1));

  const { scrollView } = anchor;
  scrollView.updateLayout(contentHeight, scrollView.viewportHeight, () => anchor.tui.requestRender?.());
  const target = containerTop + top + clampedOffset;
  // Clamping can put a still-visible row below the first viewport line. It does not mean
  // the reader chose to follow new output, even when all current content fits on screen.
  scrollView.scrollTo(target, { disableFollow: true });
}

/**
 * Run `change` while keeping the chat row (or header/resources block) under the first
 * viewport line at the same on-screen position. Falls back to plain `change()` in regular
 * mode, before the first layout, or when the transcript is following its end.
 */
export function withTranscriptAnchor<T>(tui: unknown, chat: ContainerLike | undefined, change: () => T): T {
  const anchor = takeAnchor(tui, chat as WithContainerLayout | undefined);
  const result = change();
  if (anchor) restoreAnchor(anchor);
  return result;
}
