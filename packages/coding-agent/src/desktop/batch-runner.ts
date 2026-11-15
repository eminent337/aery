/**
 * Single-turn multi-action batch execution engine.
 */

import { resolveTargetCoordinates, type FrameGeometry, type WindowOffset } from "./coordinates";
import type { DesktopDriver } from "./drivers/types";

export type BatchActionKind =
	| "focus_window"
	| "click_at"
	| "double_click_at"
	| "right_click_at"
	| "middle_click_at"
	| "move_cursor"
	| "type_text"
	| "press_key"
	| "drag_and_drop_at"
	| "scroll_at"
	| "wait";

export interface BatchStep {
	action: BatchActionKind;
	target?: string;
	ref?: string;
	x?: number;
	y?: number;
	from_x?: number;
	from_y?: number;
	to_x?: number;
	to_y?: number;
	coordinate_system?: "normalized_1000" | "frame" | "physical";
	text?: string;
	press_enter?: boolean;
	key?: string;
	button?: "left" | "right" | "middle";
	count?: number;
	direction?: "up" | "down" | "left" | "right";
	wait_ms?: number;
}

export interface BatchExecutionResult {
	ok: boolean;
	stepsCompleted: number;
	stepsTotal: number;
	failedStepIndex?: number;
	failedStep?: BatchStep;
	error?: string;
}

const SUPPORTED_BATCH_ACTIONS = new Set<string>([
	"focus_window",
	"click_at",
	"double_click_at",
	"right_click_at",
	"middle_click_at",
	"move_cursor",
	"type_text",
	"press_key",
	"drag_and_drop_at",
	"scroll_at",
	"wait",
]);

/**
 * Validates a batch plan upfront and executes it sequentially using the active desktop driver.
 */
export async function executeBatch(
	steps: BatchStep[],
	driver: DesktopDriver,
	frame: FrameGeometry = { width: 1920, height: 1080 },
	windowOffset?: WindowOffset,
): Promise<BatchExecutionResult> {
	if (!Array.isArray(steps) || steps.length === 0) {
		return { ok: false, stepsCompleted: 0, stepsTotal: 0, error: "Batch must contain at least one step" };
	}

	// 1. Upfront validation: every step must have a supported action
	for (let i = 0; i < steps.length; i++) {
		const step = steps[i];
		if (!step || !SUPPORTED_BATCH_ACTIONS.has(step.action)) {
			return {
				ok: false,
				stepsCompleted: 0,
				stepsTotal: steps.length,
				failedStepIndex: i,
				failedStep: step,
				error: `Unsupported batch action: "${step?.action}" at index ${i}`,
			};
		}
	}

	// 2. Sequential execution
	let completed = 0;
	for (let i = 0; i < steps.length; i++) {
		const step = steps[i];
		let stepRes: { ok: boolean; error?: string } = { ok: true };

		switch (step.action) {
			case "focus_window": {
				if (!driver.focusWindow) {
					stepRes = { ok: false, error: "Driver does not support focusWindow" };
				} else {
					stepRes = await driver.focusWindow(step.target ?? "");
				}
				break;
			}

			case "click_at":
			case "double_click_at":
			case "right_click_at":
			case "middle_click_at": {
				if (!driver.click) {
					stepRes = { ok: false, error: "Driver does not support click" };
				} else {
					const coords = resolveTargetCoordinates(
						{ x: step.x, y: step.y, coordinate_system: step.coordinate_system },
						frame,
						windowOffset,
					);
					const button = step.action === "right_click_at"
						? "right"
						: step.action === "middle_click_at"
							? "middle"
							: step.button ?? "left";
					const clickCount = step.action === "double_click_at" ? 2 : step.count ?? 1;
					stepRes = await driver.click(coords.physX, coords.physY, { button, clickCount });
				}
				break;
			}

			case "move_cursor": {
				if (!driver.moveCursor) {
					stepRes = { ok: false, error: "Driver does not support moveCursor" };
				} else {
					const coords = resolveTargetCoordinates(
						{ x: step.x, y: step.y, coordinate_system: step.coordinate_system },
						frame,
						windowOffset,
					);
					stepRes = await driver.moveCursor(coords.physX, coords.physY);
				}
				break;
			}

			case "type_text": {
				if (!driver.typeText) {
					stepRes = { ok: false, error: "Driver does not support typeText" };
				} else {
					stepRes = await driver.typeText(step.text ?? "", { pressEnter: step.press_enter });
				}
				break;
			}

			case "press_key": {
				if (!driver.pressKey) {
					stepRes = { ok: false, error: "Driver does not support pressKey" };
				} else {
					stepRes = await driver.pressKey(step.key ?? "");
				}
				break;
			}

			case "drag_and_drop_at": {
				if (!driver.dragAndDrop) {
					stepRes = { ok: false, error: "Driver does not support dragAndDrop" };
				} else {
					const from = resolveTargetCoordinates(
						{ x: step.from_x, y: step.from_y, coordinate_system: step.coordinate_system },
						frame,
						windowOffset,
					);
					const to = resolveTargetCoordinates(
						{ x: step.to_x, y: step.to_y, coordinate_system: step.coordinate_system },
						frame,
						windowOffset,
					);
					stepRes = await driver.dragAndDrop(from.physX, from.physY, to.physX, to.physY);
				}
				break;
			}

			case "scroll_at": {
				if (!driver.scroll) {
					stepRes = { ok: false, error: "Driver does not support scroll" };
				} else {
					const coords = resolveTargetCoordinates(
						{ x: step.x, y: step.y, coordinate_system: step.coordinate_system },
						frame,
						windowOffset,
					);
					stepRes = await driver.scroll(coords.physX, coords.physY, step.direction ?? "down", step.count ?? 1);
				}
				break;
			}

			case "wait": {
				const delay = Math.max(0, Math.min(5000, step.wait_ms ?? 100));
				await new Promise(r => setTimeout(r, delay));
				stepRes = { ok: true };
				break;
			}
		}

		if (!stepRes.ok) {
			return {
				ok: false,
				stepsCompleted: completed,
				stepsTotal: steps.length,
				failedStepIndex: i,
				failedStep: step,
				error: stepRes.error || `Step ${i + 1} (${step.action}) failed`,
			};
		}

		completed++;
	}

	return {
		ok: true,
		stepsCompleted: completed,
		stepsTotal: steps.length,
	};
}
