/**
 * Personal App Suite Tool (`personal_apps`).
 *
 * Inspired by n8n Nod's calendar availability/buffer math and morning call brief:
 * - `calendar_gaps`: Computes conflict-free availability windows using exact
 *   interval math (ranges sharing only an endpoint do NOT overlap) and applies
 *   explicit travel/preparation buffers before and after busy events.
 * - `call_brief`: Synthesizes a structured one-page morning call brief from
 *   calendar metadata, recent messages, and notes.
 */

import type { AgentTool, AgentToolResult } from "@aryee337/aery-core";
import * as z from "zod/v4";

export interface TimeInterval {
	start: string;
	end: string;
	title?: string;
}

export interface FreeSlot {
	start: string;
	end: string;
	durationMinutes: number;
}

/**
 * Compute free availability windows within `[windowStart, windowEnd]` given
 * busy intervals and an optional symmetric prep/travel buffer in minutes.
 * Ranges sharing only an endpoint (end === start) do NOT overlap.
 */
export function findAvailableCalendarSlots(input: {
	windowStart: string;
	windowEnd: string;
	busy: TimeInterval[];
	minDurationMinutes?: number;
	bufferMinutes?: number;
}): FreeSlot[] {
	const winStart = Date.parse(input.windowStart);
	const winEnd = Date.parse(input.windowEnd);
	if (!Number.isFinite(winStart) || !Number.isFinite(winEnd) || winEnd <= winStart) {
		throw new Error("Invalid windowStart/windowEnd ISO timestamps");
	}
	const bufferMs = Math.max(0, input.bufferMinutes ?? 0) * 60_000;
	const minMs = Math.max(1, input.minDurationMinutes ?? 15) * 60_000;

	const blocked = input.busy
		.map(ev => ({
			start: Date.parse(ev.start) - bufferMs,
			end: Date.parse(ev.end) + bufferMs,
		}))
		.filter(ev => Number.isFinite(ev.start) && Number.isFinite(ev.end) && ev.end > ev.start)
		.map(ev => ({
			start: Math.max(winStart, ev.start),
			end: Math.min(winEnd, ev.end),
		}))
		.filter(ev => ev.end > ev.start)
		.sort((a, b) => a.start - b.start || a.end - b.end);

	// Merge overlapping or touching blocked intervals
	const merged: Array<{ start: number; end: number }> = [];
	for (const interval of blocked) {
		const last = merged[merged.length - 1];
		if (!last || interval.start > last.end) {
			merged.push({ ...interval });
		} else {
			last.end = Math.max(last.end, interval.end);
		}
	}

	const free: FreeSlot[] = [];
	let cursor = winStart;
	for (const interval of merged) {
		if (interval.start - cursor >= minMs) {
			free.push({
				start: new Date(cursor).toISOString(),
				end: new Date(interval.start).toISOString(),
				durationMinutes: Math.floor((interval.start - cursor) / 60_000),
			});
		}
		cursor = Math.max(cursor, interval.end);
	}
	if (winEnd - cursor >= minMs) {
		free.push({
			start: new Date(cursor).toISOString(),
			end: new Date(winEnd).toISOString(),
			durationMinutes: Math.floor((winEnd - cursor) / 60_000),
		});
	}
	return free;
}

export function buildMorningCallBrief(input: {
	meetingTitle: string;
	meetingTime: string;
	attendees?: string[];
	recentMessages?: string[];
	notes?: string[];
}): string {
	const lines = [
		`# Call Brief: ${input.meetingTitle}`,
		`- **When**: ${input.meetingTime}`,
		...(input.attendees?.length ? [`- **Attendees**: ${input.attendees.join(", ")}`] : []),
		"",
		"## Recent Thread Context",
		...(input.recentMessages?.length ? input.recentMessages.map(m => `- ${m}`) : ["- None provided"]),
		"",
		"## Key Notes & Talking Points",
		...(input.notes?.length ? input.notes.map(n => `- ${n}`) : ["- Review open action items and confirm next steps"]),
	];
	return lines.join("\n");
}

const PersonalAppsParamsSchema = z.object({
	action: z.enum(["calendar_gaps", "call_brief"]).describe("Action: calendar_gaps or call_brief"),
	window_start: z.string().optional().describe("ISO window start (for calendar_gaps)"),
	window_end: z.string().optional().describe("ISO window end (for calendar_gaps)"),
	busy: z
		.array(z.object({ start: z.string(), end: z.string(), title: z.string().optional() }))
		.optional()
		.describe("Busy calendar intervals (for calendar_gaps)"),
	min_duration_minutes: z.number().optional().describe("Minimum slot duration in minutes (default 15)"),
	buffer_minutes: z.number().optional().describe("Prep/travel buffer in minutes around busy events (default 0)"),
	meeting_title: z.string().optional().describe("Meeting title (for call_brief)"),
	meeting_time: z.string().optional().describe("Meeting time (for call_brief)"),
	attendees: z.array(z.string()).optional(),
	recent_messages: z.array(z.string()).optional(),
	notes: z.array(z.string()).optional(),
});

export class PersonalAppsTool implements AgentTool<typeof PersonalAppsParamsSchema> {
	readonly name = "personal_apps";
	readonly label = "Personal Apps";
	readonly loadMode = "discoverable" as const;
	readonly summary = "Inspect and invoke connected personal desktop and messaging integrations";
	readonly description =
		"Deterministic personal assistant utilities: exact calendar availability/buffer math (calendar_gaps) and structured morning call briefs (call_brief).";
	readonly parameters = PersonalAppsParamsSchema;

	async execute(
		_toolCallId: string,
		params: z.infer<typeof PersonalAppsParamsSchema>,
	): Promise<AgentToolResult<Record<string, unknown>>> {
		if (params.action === "calendar_gaps") {
			if (!params.window_start || !params.window_end) {
				return {
					content: [{ type: "text", text: "Error: window_start and window_end are required for calendar_gaps." }],
					details: { error: "missing_window" },
				};
			}
			const slots = findAvailableCalendarSlots({
				windowStart: params.window_start,
				windowEnd: params.window_end,
				busy: params.busy ?? [],
				minDurationMinutes: params.min_duration_minutes,
				bufferMinutes: params.buffer_minutes,
			});
			const text =
				slots.length === 0
					? "No available calendar slots match the requested duration and buffer."
					: slots.map(s => `- ${s.start} to ${s.end} (${s.durationMinutes} min)`).join("\n");
			return {
				content: [{ type: "text", text }],
				details: { count: slots.length, slots },
			};
		}

		const brief = buildMorningCallBrief({
			meetingTitle: params.meeting_title ?? "Upcoming Call",
			meetingTime: params.meeting_time ?? "TBD",
			attendees: params.attendees,
			recentMessages: params.recent_messages,
			notes: params.notes,
		});
		return {
			content: [{ type: "text", text: brief }],
			details: { meetingTitle: params.meeting_title ?? "Upcoming Call" },
		};
	}
}
