/**
 * Statusline, ported from pi-topping-statusline (MIT, see LICENSE in this
 * directory), which is itself oh-my-pi's statusline as a pi extension.
 *
 * Direct port of oh-my-pi's status-line module (can1357/oh-my-pi,
 * packages/coding-agent/src/modes/components/status-line/, MIT). OMP mounts
 * the bar via its editor's setTopBorderProvider. Upstream pi's editor draws
 * plain ─── rows with no corners or sides, so the wrapper re-renders the inner
 * editor 6 columns narrower and rebuilds a full rounded box around its rows:
 * the bar in ╭─ … ─╮, │ sides on every text row, and a dedicated ╰─ … ─╯
 * bottom border carrying configurable left/right segment groups. Upstream's
 * own bottom border row is dropped.
 *
 * ctx.ui.setEditorComponent is a single last-writer-wins slot that other
 * extensions also claim (e.g. rpiv-pi's lane dock installs its own editor on
 * every session_start, and npm packages load after global extensions). Rather
 * than racing for the slot, this extension wraps whichever factory currently
 * owns it — decorating the produced editor's render() output — and re-wraps
 * when the owner changes (checked on an unref'd 1s timer). The host preserves
 * editor text and handlers across setEditorComponent swaps, so re-installing
 * the wrapper mid-session is lossless.
 */
import {
	CustomEditor,
	type ExtensionAPI,
	type ExtensionCommandContext,
	type ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import type { Component, TUI } from "@earendil-works/pi-tui";
import { makeBoxPainters, renderBoxRow, renderBoxRowIfVisible } from "./box.js";
import {
	getStatuslineFactoryMeta,
	isInsideBoxRender,
	markStatuslineFactory,
	withBoxRenderGuard,
} from "./editor-factory.js";
import { SegmentContextBuilder } from "./context.js";
import {
	collapseFooterLayoutSlot,
	filterVisibleRows,
	isBorderRow,
	stripAnsi,
	stripRedundantStats,
} from "./footer.js";
import { buildStatusLine } from "./layout.js";
import { NvidiaGreenBorder, isSwitchyardProvider } from "./nvidia-green.js";
import { RAINBOW_DEG_PER_FRAME, RAINBOW_FRAME_MS, RainbowBorder, type BorderColorizer } from "./rainbow.js";
import { openStatuslineSettings } from "./settings-menu.js";
import { createSettingsState, topLeftSegments } from "./settings.js";
import { theme } from "./theme.js";
import { TokenRateMonitor } from "./token-rate.js";
import { isMessageKind, type StatusIndicatorKind, StatusTransition } from "./working-status.js";
type EditorFactory = NonNullable<ReturnType<ExtensionContext["ui"]["getEditorComponent"]>>;
type RenderOutput = ReturnType<ReturnType<EditorFactory>["render"]>;

const WORKING_FADE_FRAME_MS = 30;
const FOOTER_PATCHES = Symbol.for("pi-frame/statusline/footer-patches");
type FooterPatchState = {
	readonly original: Component["render"];
	readonly boundOriginal: Component["render"];
	readonly hadOwnRender: boolean;
	restoreLayout: (() => void) | undefined;
	readonly owners: Set<object>;
};

function getFooterPatches(): WeakMap<Component, FooterPatchState> {
	const g = globalThis as unknown as Record<symbol, WeakMap<Component, FooterPatchState> | undefined>;
	let map = g[FOOTER_PATCHES];
	if (!map) {
		map = new WeakMap();
		g[FOOTER_PATCHES] = map;
	}
	return map;
}

export function installStatusline(pi: ExtensionAPI) {
	const state = createSettingsState();
	const builder = new SegmentContextBuilder(pi);

	let activeTui: TUI | undefined;
	let activeCtx: ExtensionContext | undefined;
	let ourFactory: EditorFactory | undefined;
	let wrappedFactory: EditorFactory | undefined;
	let instanceActive = false;
	const footerOwner = {};
	let ensureTimer: ReturnType<typeof setInterval> | undefined;
	let patchedFooter: Component | undefined;
	let footerRenderOriginal: Component["render"] | undefined;
	// The CustomEditor this extension constructed itself (undefined when it wraps
	// another extension's editor), and the host's status spinner captured from
	// that editor. pi 0.85 sends only working; 0.86 sends all four kinds.
	let activeEditor: CustomEditor | undefined;
	let embeddedWorkingStatus: ((width: number) => string) | undefined;
	let embeddedStatusKind: StatusIndicatorKind | undefined;
	const statusTransition = new StatusTransition();
	let workingFadeTimer: ReturnType<typeof setInterval> | undefined;
	const stopWorkingFadeTimer = (): void => {
		if (workingFadeTimer) clearInterval(workingFadeTimer);
		workingFadeTimer = undefined;
	};

	const syncEmbed = (): void => {
		const ctx = activeCtx;
		const factory = ourFactory;
		if (!activeEditor || !ctx || !factory) return;
		const next = state.effective.embedWorkingStatus;
		if (activeEditor.embedWorkingStatus === next) return;
		ctx.ui.setEditorComponent(factory);
	};

	const requestRender = () => activeTui?.requestRender();
	builder.setRequestRender(requestRender);
	const startWorkingFadeTimer = (): void => {
		if (workingFadeTimer) return;
		workingFadeTimer = setInterval(() => {
			requestRender();
			if (!statusTransition.pending(Date.now())) stopWorkingFadeTimer();
		}, WORKING_FADE_FRAME_MS);
		workingFadeTimer.unref?.();
	};

	const rateMonitor = new TokenRateMonitor(requestRender);
	rateMonitor.attach(pi);
	builder.setTokenRateProvider(() => rateMonitor.getDisplay());

	// The active border colorizer is visible independently of whether its phase
	// is animated. Stopping the timer preserves the current live phase.
	const rainbow = new RainbowBorder();
	const green = new NvidiaGreenBorder();
	let borderTimer: ReturnType<typeof setInterval> | undefined;
	const rainbowActive = (): boolean =>
		state.effective.rainbowBorder && activeCtx !== undefined && pi.getThinkingLevel() === "max";
	const greenActive = (): boolean =>
		state.effective.nvidiaGreenBorder && activeCtx !== undefined && isSwitchyardProvider(activeCtx.model?.provider);
	const borderColorizer = (): BorderColorizer | undefined => (greenActive() ? green : rainbowActive() ? rainbow : undefined);
	const borderAnimationActive = (): boolean => {
		if (greenActive()) return state.effective.nvidiaGreenAnimation;
		if (rainbowActive()) return state.effective.rainbowAnimation;
		return false;
	};
	const syncBorderAnimation = (): void => {
		if (borderAnimationActive()) {
			if (!borderTimer) {
				borderTimer = setInterval(() => {
					const colorizer = borderColorizer();
					if (!borderAnimationActive() || colorizer === undefined) {
						syncBorderAnimation();
						return;
					}
					colorizer.step(RAINBOW_DEG_PER_FRAME);
					requestRender();
				}, RAINBOW_FRAME_MS);
				borderTimer.unref?.();
			}
		} else if (borderTimer) {
			clearInterval(borderTimer);
			borderTimer = undefined;
		}
	};

	const onSettingsChange = () => {
		syncBorderAnimation();
		syncEmbed();
		requestRender();
	};

	const MIN_BOXED_WIDTH = 12;

	/** Where the inner editor's rows ended up in the last boxed render; undefined when it rendered unboxed. */
	type BoxGeometry = { innerWidth: number; innerHeight: number; bottomIdx: number; bottomShown: boolean };

	const renderBoxed = (
		innerRender: (width: number) => RenderOutput,
		width: number,
		editor: { borderColor?: (str: string) => string },
		layout: { geometry?: BoxGeometry },
	): RenderOutput => {
		layout.geometry = undefined;
		const ctx = activeCtx;
		if (!ctx || width < MIN_BOXED_WIDTH) return innerRender(width);

		// Chrome totals 6 cells on every row, so the bar and the inner text rows
		// share one width budget. Border rows split it 3/3 (╭── … ──╮); text rows
		// split it 2/4 to sit the cursor one column closer to the left edge.
		const innerWidth = width - 6;
		const lines = withBoxRenderGuard(() => innerRender(innerWidth));
		// Rows are [top border, ...text rows, bottom border, ...autocomplete rows];
		// autocomplete rows only exist while the dropdown is open, so the bottom
		// border is the last row unless autocompleteState (TS-private on Editor,
		// a plain property at runtime) says otherwise.
		let bottomIdx = lines.length - 1;
		if ((editor as unknown as { autocompleteState?: unknown }).autocompleteState) {
			while (bottomIdx > 0 && !isBorderRow(lines[bottomIdx] ?? "")) bottomIdx--;
		}
		if (lines.length < 3 || bottomIdx < 2) return withBoxRenderGuard(() => innerRender(width));

		const hint = stripAnsi(lines[bottomIdx] ?? "").match(/[↑↓] \d+ more/)?.[0] ?? "";
		const effective = state.effective;
		const include = effective.includes;
		const segCtx = builder.build(innerWidth, effective.segmentOptions, include, hint || undefined);
		// borderColor is assigned by the host after the factory returns — read late.
		const border = editor.borderColor ?? ((s: string) => s);
		const colorizer = borderColorizer();
		const box = theme.getBox(effective.borderStyle);
		const painters = makeBoxPainters({
			colorizerOn: colorizer !== undefined,
			colorizer: colorizer ?? rainbow,
			box,
			width,
			bottomIdx,
			flat: border,
		});
		// The layout truncates the status to fit, so it is rendered at full width here.
		const live = effective.embedWorkingStatus ? embeddedWorkingStatus?.(innerWidth) || undefined : undefined;
		const frame = statusTransition.resolve(live, embeddedStatusKind, Date.now());
		if (frame.pending) startWorkingFadeTimer();
		const bar = buildStatusLine(
			innerWidth,
			{ ...segCtx, workingStatus: frame.status },
			effective,
			painters.gapColor,
			{
				left: topLeftSegments(effective, frame.status !== undefined),
				right: effective.rightSegments,
			},
			{ col: 3, row: 0 },
			{
				leftFade: frame.leftFade,
				workingEllipsis: isMessageKind(frame.kind) ? "…" : "",
			},
		);
		// Leading spacer row: keeps the transcript from sitting flush on the box.
		const out: string[] = ["", renderBoxRow(painters, bar, 0, width, box.topLeft, box.topRight)];
		for (let i = 1; i < bottomIdx; i++) {
			out.push(
				painters.paint(i, 0, box.vertical) + " " + (lines[i] ?? "") + "   " + painters.paint(i, width - 1, box.vertical),
			);
		}
		const bottomBar = buildStatusLine(
			innerWidth,
			segCtx,
			effective,
			painters.gapColor,
			{
				left: effective.bottomLeftSegments,
				right: effective.bottomRightSegments,
			},
			{ col: 3, row: bottomIdx },
		);
		const bottomRows = renderBoxRowIfVisible(painters, bottomBar, bottomIdx, width, box.bottomLeft, box.bottomRight);
		out.push(...bottomRows);
		for (let i = bottomIdx + 1; i < lines.length; i++) {
			out.push(`  ${lines[i]}`);
		}
		layout.geometry = { innerWidth, innerHeight: lines.length, bottomIdx, bottomShown: bottomRows.length > 0 };
		return out;
	};

	const wrapFactory = (inner: EditorFactory | undefined): EditorFactory => {
		return (tui, editorTheme, keybindings) => {
			activeTui = tui;
			let editor: ReturnType<EditorFactory>;
			if (inner) {
				// A wrapped third-party editor is not opted in: pi keeps its
				// standalone status-spinner row for it.
				editor = inner(tui, editorTheme, keybindings);
				activeEditor = undefined;
				embeddedWorkingStatus = undefined;
				embeddedStatusKind = undefined;
			} else {
				const own = new CustomEditor(tui, editorTheme, keybindings, {
					embedWorkingStatus: state.effective.embedWorkingStatus,
				});
				// Capture the host's status indicator on its way in; renderBoxed
				// draws it in the top bar because the inner border is discarded.
				if (typeof own.setWorkingStatusIndicator === "function") {
					const setIndicator = own.setWorkingStatusIndicator.bind(own);
					own.setWorkingStatusIndicator = indicator => {
						// pi 0.86 sends retry, compaction, and branch-summary indicators
						// through this setter too; renderInBorder now lives on the base class.
						embeddedWorkingStatus = indicator ? width => indicator.renderInBorder(width) : undefined;
						embeddedStatusKind = indicator?.kind;
						setIndicator(indicator);
					};
				}
				activeEditor = own;
				editor = own;
			}
			const innerRender = editor.render.bind(editor);
			const layout: { geometry?: BoxGeometry } = {};
			let boxRenderFailed = false;
			editor.render = width => {
				layout.geometry = undefined;
				if (!instanceActive || boxRenderFailed || isInsideBoxRender()) return innerRender(width);
				try {
					return renderBoxed(innerRender, width, editor, layout);
				} catch (err) {
					if (!boxRenderFailed) {
						boxRenderFailed = true;
						activeCtx?.ui.notify(
							`Statusline render failed, using plain editor: ${err instanceof Error ? err.message : String(err)}`,
							"error",
						);
					}
					return innerRender(width);
				}
			};
			// The box adds a spacer row, puts inner row 0 on the top bar, and indents content two
			// columns; translate clicks back so cursor placement and autocomplete hits line up.
			const innerMouse = editor.handleMouse?.bind(editor);
			if (innerMouse) {
				editor.handleMouse = event => {
					if (!instanceActive) return innerMouse(event);
					const g = layout.geometry;
					if (!g) return innerMouse(event);
					if (event.y < 1) return undefined;
					// Every row below the spacer is one row lower than inside the editor, except
					// autocomplete rows when the bottom border was dropped.
					const y = !g.bottomShown && event.y > g.bottomIdx ? event.y : event.y - 1;
					return innerMouse({ ...event, x: Math.max(0, event.x - 2), y, width: g.innerWidth, height: g.innerHeight });
				};
			}
			return editor;
		};
	};

	const ensureInstalled = () => {
		const ctx = activeCtx;
		if (!ctx) return;
		const current = ctx.ui.getEditorComponent();
		// Another live/reloaded instance already owns this editor. Never nest
		// statusline wrappers, even when their factory identities differ.
		const meta = getStatuslineFactoryMeta(current);
		if (meta) {
			if (meta.active()) return;
			// Reclaim a factory left behind by an already shut-down statusline instance.
			const base = meta.inner as EditorFactory | undefined;
			wrappedFactory = base;
			ourFactory = markStatuslineFactory(wrapFactory(base), {
				active: () => instanceActive,
				inner: base,
			});
			ctx.ui.setEditorComponent(ourFactory);
			return;
		}
		wrappedFactory = current;
		ourFactory = markStatuslineFactory(wrapFactory(current), {
			active: () => instanceActive,
			inner: current,
		});
		ctx.ui.setEditorComponent(ourFactory);
	};

	const PI_STATS_CACHE_MS = 250;
	let piStatsCache: { at: number; value: string | undefined } | undefined;
	// From pi 0.86 these host totals include cache_warm usage entries, so R/W
	// and cost can change while idle; mirroring the footer keeps this exact.
	builder.setPiStatsProvider(width => {
		if (!footerRenderOriginal) return undefined;
		const now = Date.now();
		if (piStatsCache && now - piStatsCache.at < PI_STATS_CACHE_MS) return piStatsCache.value;
		// Render wide so Pi does not truncate the model side before
		// stripRedundantStats finds its separating padding.
		const line = footerRenderOriginal(Math.max(width, 200))[1];
		const value = stripRedundantStats(line);
		piStatsCache = { at: now, value };
		return value;
	});

	// The default footer is the only component with both setAutoCompactEnabled
	// and setSession. Pi >= 0.84 nests it inside the fullscreen dock's footer
	// Container rather than mounting it directly on the TUI, so search the whole
	// subtree instead of just the top-level children.
	const findFooter = (node: Component): Component | undefined => {
		const probe = node as unknown as Record<string, unknown>;
		if (typeof probe.setAutoCompactEnabled === "function" && typeof probe.setSession === "function") return node;
		if (!Array.isArray(probe.children)) return undefined;
		for (const child of probe.children as Component[]) {
			const found = findFooter(child);
			if (found) return found;
		}
		return undefined;
	};

	// setFooter would replace the whole component (stats + extension-status
	// lines included), so instead patch the live default footer in place and drop
	// its cwd and stats lines, which the box now carries itself.
	const ensureFooterPatched = () => {
		const tui = activeTui;
		if (!tui) return;
		if (!patchedFooter) {
			let footer: Component | undefined;
			for (const child of tui.children) {
				footer = findFooter(child);
				if (footer) break;
			}
			if (!footer) return;
			const patches = getFooterPatches();
			const existing = patches.get(footer);
			if (existing && existing.owners.size > 0) {
				existing.owners.add(footerOwner);
				footerRenderOriginal = existing.boundOriginal;
			} else {
				const hadOwnRender = Object.prototype.hasOwnProperty.call(footer, "render");
				const orig = footer.render;
				const bound = orig.bind(footer);
				const patch: FooterPatchState = {
					original: orig,
					boundOriginal: bound,
					hadOwnRender,
					restoreLayout: undefined,
					owners: new Set([footerOwner]),
				};
				patches.set(footer, patch);
				footerRenderOriginal = bound;
				footer.render = width => filterVisibleRows(bound(width).slice(2));
			}
			patchedFooter = footer;
		}
		const patch = getFooterPatches().get(patchedFooter);
		if (patch && !patch.restoreLayout) {
			const layoutRoot = (tui as unknown as { layoutRoot?: unknown }).layoutRoot;
			// No-op on pi >= 0.86; retained for supported 0.84/0.85 hosts.
			patch.restoreLayout = collapseFooterLayoutSlot(layoutRoot, patchedFooter);
		}
	};

	pi.on("model_select", () => {
		syncBorderAnimation();
		requestRender();
	});
	pi.on("thinking_level_select", () => {
		syncBorderAnimation();
		requestRender();
	});
	pi.on("session_info_changed", () => requestRender());

	pi.on("session_start", (_event, ctx) => {
		if (!ctx.hasUI || ctx.mode !== "tui") return;
		instanceActive = true;
		activeCtx = ctx;
		builder.attach(ctx);
		rateMonitor.enable();
		syncBorderAnimation();
		ensureInstalled();
		syncEmbed();
		ensureFooterPatched();
		ensureTimer ??= setInterval(() => {
			ensureInstalled();
			ensureFooterPatched();
			// The host's /settings dialog can change the thinking level without
			// firing thinking_level_select, so reconcile the animator periodically.
			syncBorderAnimation();
		}, 1000);
		ensureTimer.unref?.();
	});

	pi.on("session_shutdown", () => {
		rateMonitor.disable();
		builder.dispose();
		if (borderTimer) {
			clearInterval(borderTimer);
			borderTimer = undefined;
		}
		if (ensureTimer) {
			clearInterval(ensureTimer);
			ensureTimer = undefined;
		}
		instanceActive = false;
		if (activeCtx && ourFactory && activeCtx.ui.getEditorComponent() === ourFactory) {
			activeCtx.ui.setEditorComponent(wrappedFactory);
		}
		if (patchedFooter) {
			const patches = getFooterPatches();
			const patch = patches.get(patchedFooter);
			if (patch) {
				patch.owners.delete(footerOwner);
				if (patch.owners.size === 0) {
					if (patch.hadOwnRender) {
						patchedFooter.render = patch.original;
					} else {
						Reflect.deleteProperty(patchedFooter, "render");
					}
					patch.restoreLayout?.();
					patches.delete(patchedFooter);
				}
			} else if (footerRenderOriginal) {
				patchedFooter.render = footerRenderOriginal;
			}
		}
		patchedFooter = undefined;
		footerRenderOriginal = undefined;
		ourFactory = undefined;
		wrappedFactory = undefined;
		activeEditor = undefined;
		embeddedWorkingStatus = undefined;
		embeddedStatusKind = undefined;
		stopWorkingFadeTimer();
		statusTransition.reset();
		activeTui = undefined;
		activeCtx = undefined;
	});

	return {
		openSettings: (ctx: ExtensionCommandContext) => openStatuslineSettings(ctx, state, builder, onSettingsChange),
	};
}
