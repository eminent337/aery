import { describe, expect, it } from "bun:test";
import { isKnownVisionModel } from "@aryee337/aery-ai";
import { logger } from "@aryee337/aery-utils";
import { Settings } from "../src/config/settings";
import { SessionObserverRegistry } from "../src/modes/session-observer-registry";
import { getCards } from "../src/task/kanban/board.js";
import { TASK_SUBAGENT_LIFECYCLE_CHANNEL } from "../src/task/types";
import { EventBus } from "../src/utils/event-bus";

logger.setTransports({ file: false });

describe("Comprehensive Capability Parity (Vision, Verification, Swarm Board)", () => {
	it("identifies known vision models reliably across diverse provider conventions", () => {
		expect(isKnownVisionModel("claude-sonnet-4.5")).toBe(true);
		expect(isKnownVisionModel("claude-3-5-sonnet-20241022")).toBe(true);
		expect(isKnownVisionModel("claude-3-7-sonnet")).toBe(true);
		expect(isKnownVisionModel("gpt-4o")).toBe(true);
		expect(isKnownVisionModel("gpt-4o-mini")).toBe(true);
		expect(isKnownVisionModel("gemini-1.5-pro")).toBe(true);
		expect(isKnownVisionModel("gemini-2.0-flash-001")).toBe(true);
		expect(isKnownVisionModel("qwen-vl-plus")).toBe(true);
		expect(isKnownVisionModel("pixtral-12b")).toBe(true);

		// Non-vision models must stay false
		expect(isKnownVisionModel("deepseek-chat")).toBe(false);
		expect(isKnownVisionModel("deepseek-coder")).toBe(false);
		expect(isKnownVisionModel("text-embedding-3-small")).toBe(false);
		expect(isKnownVisionModel("whisper-1")).toBe(false);
	});

	it("declares verification gate in settings schema with default true", () => {
		const settings = Settings.isolated();
		expect(settings.get("task.verificationGate" as any)).toBe(true);
	});

	it("automatically synchronizes subagent lifecycle events to the live Kanban swarm board", () => {
		const eventBus = new EventBus();
		const registry = new SessionObserverRegistry();
		registry.subscribeToEventBus(eventBus);

		const testTaskId = `parity-task-${Date.now()}`;
		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id: testTaskId,
			agent: "implementer",
			agentSource: "bundled",
			description: "Implement parity feature",
			status: "started",
			index: 0,
		});

		let card = getCards().find(c => c.id === testTaskId);
		expect(card).toBeDefined();
		expect(card?.title).toBe("Implement parity feature");
		expect(card?.status).toBe("in_progress");

		eventBus.emit(TASK_SUBAGENT_LIFECYCLE_CHANNEL, {
			id: testTaskId,
			agent: "implementer",
			agentSource: "bundled",
			description: "Implement parity feature",
			status: "completed",
			index: 0,
		});

		card = getCards().find(c => c.id === testTaskId);
		expect(card).toBeDefined();
		expect(card?.status).toBe("done");
	});
});
