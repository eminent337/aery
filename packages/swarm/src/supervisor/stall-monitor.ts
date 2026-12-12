import type { BoardMessage, SwarmMember } from "../types";

export interface StallCheckResult {
	stalled: boolean;
	alertMessage?: string;
}

export class StallMonitor {
	public checkStall(
		members: SwarmMember[],
		latestSeq: number,
		lastMonitoredSeq: number,
		latestMessage?: BoardMessage,
	): StallCheckResult {
		const liveWorkers = members.filter(
			(m) => m.name.toLowerCase() !== "coordinator" && m.state !== "killed",
		);
		if (liveWorkers.length === 0) {
			return { stalled: false };
		}

		const quotaPaused = liveWorkers.filter((m) => m.state === "paused");
		if (quotaPaused.length > 0 && latestSeq === lastMonitoredSeq) {
			const names = quotaPaused.map((m) => m.name).join(", ");
			return {
				stalled: true,
				alertMessage: `@coordinator [stall] Quota-paused worker(s): ${names}. Swap model with swarm(action="model") to resume.`,
			};
		}

		const allIdle = liveWorkers.every((m) => m.state === "waiting" || m.state === "stopped");
		const noNewActivity = latestSeq === lastMonitoredSeq;

		if (allIdle && noNewActivity) {
			if (
				latestMessage &&
				(latestMessage.mentions?.length ?? 0) === 0 &&
				(latestMessage.channelMentions?.length ?? 0) === 0
			) {
				return {
					stalled: true,
					alertMessage: `@coordinator [stall] #${latestMessage.seq} from ${latestMessage.from} was addressed to nobody.`,
				};
			}
			return {
				stalled: true,
				alertMessage: `@coordinator [stall] Swarm is idle. All workers are parked at seq #${latestSeq}. Review board or assign next steps.`,
			};
		}

		return { stalled: false };
	}
}
