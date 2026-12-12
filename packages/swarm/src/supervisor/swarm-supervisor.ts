import { BoardStore } from "../store/board-store";
import { MemberRegistry } from "../store/member-registry";
import { WakeEngine } from "../wake/wake-engine";
import { WorktreeManager } from "../workspace/worktree-manager";
import { QuotaHandler } from "./quota-handler";
import { StallMonitor } from "./stall-monitor";
import { createSwarmTool } from "../tools/swarm-tool";
import { createPostMessageTool } from "../tools/post-message-tool";
import { createReadBoardTool } from "../tools/read-board-tool";
import { createSwarmWaitTool } from "../tools/swarm-wait-tool";
import type { BoardMessage, SwarmConfig, SwarmMember } from "../types";

export interface SwarmSnapshot {
	swarmId: string;
	title?: string;
	latestSeq: number;
	members: SwarmMember[];
	channels: string[];
	recentMessages: BoardMessage[];
}

export class SwarmSupervisor {
	public readonly swarmId: string;
	public readonly boardStore: BoardStore;
	public readonly registry: MemberRegistry;
	public readonly wakeEngine: WakeEngine;
	public readonly worktreeManager: WorktreeManager;
	public readonly quotaHandler = new QuotaHandler();
	public readonly stallMonitor = new StallMonitor();
	private monitorIntervalId?: ReturnType<typeof setInterval>;
	private lastMonitoredSeq = 0;
	private title?: string;

	constructor(config: SwarmConfig) {
		this.swarmId = config.swarmId;
		this.title = config.title;
		this.boardStore = new BoardStore(config.storageDir);
		this.registry = new MemberRegistry(config.storageDir);
		this.wakeEngine = new WakeEngine();
		this.worktreeManager = new WorktreeManager(config.rootRepoDir ?? process.cwd(), config.swarmId);

		this.initCoordinator(config.coordinatorModel);
		if (!config.disableAutoWatchdog) {
			this.startStallWatchdog(config.stallCheckIntervalMs ?? 180_000);
		}
	}

	private initCoordinator(model?: string): void {
		if (!this.registry.getMember("coordinator")) {
			this.registry.addMember({
				name: "coordinator",
				brief: "Orchestrate swarm tasks and review results",
				model,
				state: "working",
				workspace: "inherit",
				channels: ["main"],
				lastSeqRead: 0,
				createdAt: new Date().toISOString(),
			});
		}
	}

	private startStallWatchdog(intervalMs: number): void {
		this.monitorIntervalId = setInterval(() => {
			this.runStallCheck();
		}, intervalMs);
		this.monitorIntervalId.unref?.();
	}

	public runStallCheck(): BoardMessage | undefined {
		const members = this.registry.listMembers();
		const latest = this.boardStore.getLatestSeq();
		const recent = latest > 0 ? this.boardStore.readMessages({ sinceSeq: latest - 1 }) : [];
		const check = this.stallMonitor.checkStall(members, latest, this.lastMonitoredSeq, recent[0]);
		let emitted: BoardMessage | undefined;
		if (check.stalled && check.alertMessage) {
			emitted = this.postAndNotify({
				from: "monitor",
				channel: "alerts",
				content: check.alertMessage,
			});
		}
		this.lastMonitoredSeq = this.boardStore.getLatestSeq();
		return emitted;
	}

	public postAndNotify(params: {
		from: string;
		content: string;
		channel?: string;
		mentions?: string[];
		channelMentions?: string[];
	}): BoardMessage {
		const msg = this.boardStore.appendMessage(params);
		this.wakeEngine.notifyMessage(msg, (ch) => this.getChannelSubscribers(ch));
		return msg;
	}

	public setTitle(title: string): void {
		this.title = title.trim();
	}

	public getTitle(): string | undefined {
		return this.title;
	}

	public subscribeChannel(memberName: string, channel: string): SwarmMember | undefined {
		const normalized = channel.replace(/^#/, "").trim().toLowerCase();
		const member = this.registry.getMember(memberName);
		if (!member || !normalized) return undefined;
		const next = Array.from(new Set([...(member.channels ?? ["main"]), normalized]));
		return this.registry.updateMember(memberName, { channels: next });
	}

	public unsubscribeChannel(memberName: string, channel: string): SwarmMember | undefined {
		const normalized = channel.replace(/^#/, "").trim().toLowerCase();
		const member = this.registry.getMember(memberName);
		if (!member || !normalized) return undefined;
		const next = (member.channels ?? ["main"]).filter((c) => c !== normalized);
		return this.registry.updateMember(memberName, { channels: next });
	}

	public getChannelSubscribers(channel: string): string[] {
		const normalized = channel.replace(/^#/, "").trim().toLowerCase();
		if (!normalized) return [];
		return this.registry
			.listMembers()
			.filter((m) => m.state !== "killed" && (m.channels ?? ["main"]).includes(normalized))
			.map((m) => m.name);
	}

	public listChannels(): string[] {
		const set = new Set<string>(["main"]);
		for (const m of this.registry.listMembers()) {
			for (const c of m.channels ?? []) set.add(c);
		}
		for (const msg of this.boardStore.readMessages()) {
			if (msg.channel) set.add(msg.channel);
		}
		return Array.from(set).sort();
	}

	public getMembers(): SwarmMember[] {
		return this.registry.listMembers();
	}

	public getSnapshot(limit = 50): SwarmSnapshot {
		return {
			swarmId: this.swarmId,
			...(this.title ? { title: this.title } : {}),
			latestSeq: this.boardStore.getLatestSeq(),
			members: this.registry.listMembers(),
			channels: this.listChannels(),
			recentMessages: this.boardStore.readMessages({ limit }),
		};
	}

	public getToolsFor(callerName: string) {
		return [
			createSwarmTool({ registry: this.registry, worktreeManager: this.worktreeManager }),
			createPostMessageTool({ boardStore: this.boardStore, wakeEngine: this.wakeEngine, callerName }),
			createReadBoardTool({ boardStore: this.boardStore, registry: this.registry, callerName }),
			createSwarmWaitTool({ wakeEngine: this.wakeEngine, callerName }),
		];
	}

	public destroy(): void {
		if (this.monitorIntervalId) {
			clearInterval(this.monitorIntervalId);
			this.monitorIntervalId = undefined;
		}
		this.wakeEngine.cancelAll();
		this.worktreeManager.cleanupAll();
	}
}
