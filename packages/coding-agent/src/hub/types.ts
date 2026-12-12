/**
 * Interactive Web Hub Types.
 */

import type { MCPManager } from "../mcp/manager";

export interface HubConfig {
	port: number;
	host: string;
	cwd: string;
	agentDir?: string;
	sessionId?: string;
	sessionLabel?: string;
	getMcpManager?: () => MCPManager | undefined;
}

export interface BrowsercastSessionInfo {
	id: string;
	label: string;
	cwd: string;
	url: string;
	wsUrl: string;
	pid: number;
	isPrimary?: boolean;
	registeredAt: number;
	lastSeenAt: number;
}

export interface HubEventMessage {
	type:
		| "agent_update"
		| "sidecar_update"
		| "battle_update"
		| "voice_stream"
		| "log"
		| "projector_sessions"
		| "projector_pages"
		| "projector_frame"
		| "projector_cursor"
		| "projector_activity"
		| "projector_changes"
		| "mcp_app_tool_result";
	payload: unknown;
	timestamp: number;
}
