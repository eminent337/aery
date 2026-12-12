import { EventEmitter } from "node:events";
import type { BoardMessage } from "../types";

interface Waiter {
	memberName: string;
	resolve: (msgs: BoardMessage[]) => void;
	reject: (err: Error) => void;
	timeoutId?: ReturnType<typeof setTimeout>;
}

export class WakeEngine {
	private readonly emitter = new EventEmitter();
	private waiters = new Map<string, Waiter[]>();

	public waitForWake(memberName: string, timeoutMs?: number): Promise<BoardMessage[]> {
		return new Promise<BoardMessage[]>((resolve, reject) => {
			const waiter: Waiter = {
				memberName,
				resolve,
				reject,
			};

			if (timeoutMs && timeoutMs > 0) {
				waiter.timeoutId = setTimeout(() => {
					this.removeWaiter(memberName, waiter);
					resolve([]);
				}, timeoutMs);
			}

			const list = this.waiters.get(memberName) ?? [];
			list.push(waiter);
			this.waiters.set(memberName, list);
		});
	}

	public hasWaiter(memberName: string): boolean {
		return (this.waiters.get(memberName)?.length ?? 0) > 0;
	}

	public wakeMember(memberName: string, messages: BoardMessage[] = []): void {
		const waitersList = this.waiters.get(memberName);
		if (!waitersList || waitersList.length === 0) return;
		for (const waiter of waitersList) {
			if (waiter.timeoutId) clearTimeout(waiter.timeoutId);
			waiter.resolve(messages);
		}
		this.waiters.delete(memberName);
	}

	public notifyMessage(
		msg: BoardMessage,
		resolveChannelSubscribers?: (channel: string) => string[],
	): void {
		this.emitter.emit("message", msg);

		const mentions = msg.mentions ?? [];
		const channelMentions = msg.channelMentions ?? [];
		const isBroadcast = mentions.includes("all") || mentions.includes("swarm");

		if (isBroadcast) {
			for (const [memberName, waitersList] of Array.from(this.waiters.entries())) {
				if (memberName === msg.from) continue;
				for (const waiter of waitersList) {
					if (waiter.timeoutId) clearTimeout(waiter.timeoutId);
					waiter.resolve([msg]);
				}
				this.waiters.delete(memberName);
			}
			return;
		}

		const targets = new Set<string>(mentions);
		if (resolveChannelSubscribers) {
			for (const ch of channelMentions) {
				for (const sub of resolveChannelSubscribers(ch)) {
					if (sub !== msg.from) targets.add(sub);
				}
			}
		}

		for (const target of targets) {
			this.wakeMember(target, [msg]);
		}
	}

	public cancelAll(): void {
		for (const waitersList of this.waiters.values()) {
			for (const waiter of waitersList) {
				if (waiter.timeoutId) clearTimeout(waiter.timeoutId);
				waiter.resolve([]);
			}
		}
		this.waiters.clear();
	}

	private removeWaiter(memberName: string, target: Waiter): void {
		const list = this.waiters.get(memberName);
		if (!list) return;
		const filtered = list.filter(w => w !== target);
		if (filtered.length === 0) {
			this.waiters.delete(memberName);
		} else {
			this.waiters.set(memberName, filtered);
		}
	}

	public onMessage(listener: (msg: BoardMessage) => void): () => void {
		this.emitter.on("message", listener);
		return () => this.emitter.off("message", listener);
	}
}
