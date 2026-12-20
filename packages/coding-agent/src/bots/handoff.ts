/**
 * Bot-to-Bot Handoffs: pass structured summaries, payloads, and artifact paths
 * from one persistent bot to another (e.g. @geobot -> @socialbot, @jobbot -> @mailbot).
 */

import { type BotRegistry, getGlobalBotRegistry } from "./registry";
import { buildBotTurnPrompt } from "./router";
import type { BotChannel, BotDefinition, BotHandoffRecord } from "./types";

export interface BotHandoffResult {
	handoff: BotHandoffRecord;
	fromBot: BotDefinition;
	toBot: BotDefinition;
	followUpPrompt: string;
}

export function handoffBetweenBots(input: {
	fromHandle: string;
	toHandle: string;
	summary: string;
	payload?: Record<string, unknown>;
	artifacts?: string[];
	channel?: BotChannel;
	registry?: BotRegistry;
}): BotHandoffResult {
	const registry = input.registry ?? getGlobalBotRegistry();
	const fromBot = registry.get(input.fromHandle);
	if (!fromBot) {
		throw new Error(`Source bot not found: @${input.fromHandle.replace(/^@+/, "")}`);
	}
	const toBot = registry.get(input.toHandle);
	if (!toBot) {
		throw new Error(`Target bot not found: @${input.toHandle.replace(/^@+/, "")}`);
	}
	if (fromBot.handle === toBot.handle) {
		throw new Error(`Cannot hand off @${fromBot.handle} to itself.`);
	}

	const summary = input.summary.trim();
	if (!summary) {
		throw new Error("Handoff summary is required.");
	}

	const channel: BotChannel = input.channel ?? "tui";
	const fromStore = registry.getStore(fromBot.handle);
	const toStore = registry.getStore(toBot.handle);

	const handoff = toStore.recordIncomingHandoff({
		fromBot: fromBot.handle,
		summary,
		payload: input.payload,
		artifacts: input.artifacts,
	});

	const artifactNote = handoff.artifacts.length > 0 ? ` [artifacts: ${handoff.artifacts.join(", ")}]` : "";
	fromStore.appendMessage(channel, "system", `Handed off ${handoff.id} -> @${toBot.handle}: ${summary}${artifactNote}`);
	toStore.appendMessage(channel, "system", `Received handoff ${handoff.id} <- @${fromBot.handle}: ${summary}${artifactNote}`);

	const payloadBlock =
		Object.keys(handoff.payload).length > 0 ? `\nPayload: ${JSON.stringify(handoff.payload)}` : "";
	const artifactsBlock =
		handoff.artifacts.length > 0 ? `\nArtifacts: ${handoff.artifacts.join(", ")}` : "";
	const requestBody = `Process incoming handoff ${handoff.id} from @${fromBot.handle}:\n${summary}${artifactsBlock}${payloadBlock}\nWhen finished, call bot(action="consume_handoff", handle="${toBot.handle}", handoff_id="${handoff.id}").`;

	const followUpPrompt = buildBotTurnPrompt(toBot, toStore, requestBody, channel);
	return { handoff, fromBot, toBot, followUpPrompt };
}
