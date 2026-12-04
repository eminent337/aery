/**
 * Interactive Web Hub Types.
 */

export interface HubConfig {
	port: number;
	host: string;
	cwd: string;
}

export interface HubEventMessage {
	type:
		| "agent_update"
		| "sidecar_update"
		| "battle_update"
		| "voice_stream"
		| "log"
		| "projector_pages"
		| "projector_frame"
		| "projector_activity"
		| "projector_changes";
	payload: unknown;
	timestamp: number;
}
