/**
 * Accessibility Tree Diff Engine & Safe UTF-8 Snapshot Truncation.
 *
 * Direct port of Google Antigravity Desktop v2.40.0 `axDiff.js` & `truncateSnapshot`:
 * keeps surviving element refs stable across turns, emits compact REMOVE/CHANGE/ADD
 * deltas instead of re-sending full trees, and fails closed to a full snapshot
 * whenever structure changes too sharply or diff size exceeds thresholds.
 */

import * as crypto from "node:crypto";

export const MAX_AX_SNAPSHOT_BYTES = 32 * 1024;
export const MAX_AX_BASELINES = 32;
export const MAX_AX_DIFF_CHAIN = 3;
export const MAX_AX_DIFF_OPS = 4096;
export const MAX_AX_CHURN = 0.4;
export const MAX_AX_DIFF_BYTE_RATIO = 0.6;

export const AX_SNAPSHOT_TRUNCATED_NOTICE =
	"[AX snapshot truncated at 32 KiB: later elements were omitted; snapshot one window (window_id) or raise interactive_only to see them]";

const REF_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const LINE_RE = /^( *)(\S+) (.*)$/;
const utf8 = new TextEncoder();
const utf8Decoder = new TextDecoder();

export interface AxLine {
	indent: number;
	ref: string;
	desc: string;
}

export interface AxDiffOp {
	kind: "add" | "change" | "remove";
	ref: string;
	line: string;
	parentRef: string;
}

export interface AxBaselineKey {
	actorId: string;
	appId: string;
	windowId: string;
	includeMenubar: boolean;
}

export interface AxBaselineResult {
	snapshotId: string;
	text: string;
	isDiff: boolean;
	opsCount: number;
	fallbackReason?: string;
}

interface StoredBaseline {
	key: string;
	actorId: string;
	appId: string;
	includeMenubar: boolean;
	gen: number;
	chain: number;
	lines: AxLine[];
}

/** Truncates UTF-8 text to at most `maxBytes` without splitting a multi-byte character. */
export function truncateUtf8(s: string, maxBytes: number): string {
	const bytes = utf8.encode(s);
	if (bytes.length <= maxBytes) return s;
	let end = Math.max(0, maxBytes);
	while (end > 0 && (bytes[end]! & 0xc0) === 0x80) {
		end--;
	}
	return utf8Decoder.decode(bytes.subarray(0, end));
}

/**
 * Caps an accessibility snapshot at `maxBytes` on a line boundary so refs like
 * `s1:e123` are never sliced into a different valid ref (`s1:e12`).
 */
export function truncateSnapshot(
	text: string,
	maxBytes = MAX_AX_SNAPSHOT_BYTES,
): { text: string; truncated: boolean } {
	if (utf8.encode(text).length <= maxBytes) {
		return { text, truncated: false };
	}
	const notice = `\n${AX_SNAPSHOT_TRUNCATED_NOTICE}`;
	const head = truncateUtf8(text, Math.max(0, maxBytes - utf8.encode(notice).length));
	const cut = head.lastIndexOf("\n");
	return {
		text: cut < 0 ? AX_SNAPSHOT_TRUNCATED_NOTICE : head.slice(0, cut) + notice,
		truncated: true,
	};
}

/**
 * Parses indented `s<epoch>:e<N> <desc>` snapshot lines.
 * Returns `undefined` if any line lacks a colon-bearing ref or repeats a ref.
 */
export function parseAxSnapshot(text: string): AxLine[] | undefined {
	const out: AxLine[] = [];
	const seen = new Set<string>();
	const body = text.endsWith("\n") ? text.slice(0, -1) : text;
	if (body === "") return out;
	for (const raw of body.split("\n")) {
		const m = LINE_RE.exec(raw);
		if (!m || !REF_RE.test(m[2]!) || !m[2]!.includes(":") || seen.has(m[2]!)) {
			return undefined;
		}
		seen.add(m[2]!);
		out.push({ indent: m[1]!.length, ref: m[2]!, desc: m[3]! });
	}
	return out;
}

function lineOf(line: AxLine, ref: string): string {
	return `${" ".repeat(line.indent)}${ref} ${line.desc}`;
}

function computeParents(lines: AxLine[]): number[] {
	const out: number[] = [];
	const stack: number[] = [];
	for (let i = 0; i < lines.length; i++) {
		while (stack.length > 0 && lines[stack[stack.length - 1]!]!.indent >= lines[i]!.indent) {
			stack.pop();
		}
		out.push(stack.length > 0 ? stack[stack.length - 1]! : -1);
		stack.push(i);
	}
	return out;
}

/**
 * Computes a minimal REMOVE/CHANGE/ADD diff between `base` and `next` given
 * `aliases[i]` (the ref in `next` corresponding to `base[i]`, or `""`).
 * Preserves baseline refs on surviving elements for stable multi-turn targeting.
 */
export function computeAxDiff(
	base: AxLine[],
	next: AxLine[],
	aliases: string[],
	fullTextBytes: number,
): { ok: true; ops: AxDiffOp[]; view: AxLine[] } | { ok: false; reason: string } {
	if (aliases.length !== base.length) {
		return { ok: false, reason: "alias count" };
	}
	const nextIdx = new Map(next.map((l, i) => [l.ref, i]));
	const fromBase = new Map<number, number>();
	for (let bi = 0; bi < aliases.length; bi++) {
		const a = aliases[bi];
		const ni = a ? nextIdx.get(a) : undefined;
		if (ni !== undefined && !fromBase.has(ni)) {
			fromBase.set(ni, bi);
		}
	}
	const viewRefs = next.map((l, i) => {
		const bi = fromBase.get(i);
		return bi === undefined ? l.ref : base[bi]!.ref;
	});
	if (new Set(viewRefs).size !== viewRefs.length) {
		return { ok: false, reason: "ref collision" };
	}

	const baseParents = computeParents(base);
	const nextParents = computeParents(next);
	let lastBase = -1;
	const ops: AxDiffOp[] = [];
	const kept = new Set<number>();

	for (let i = 0; i < next.length; i++) {
		const bi = fromBase.get(i);
		const np = nextParents[i]!;
		const parentRef = np < 0 ? "" : viewRefs[np]!;
		if (bi === undefined) {
			ops.push({
				kind: "add",
				ref: next[i]!.ref,
				line: lineOf(next[i]!, next[i]!.ref),
				parentRef,
			});
			continue;
		}
		if (bi < lastBase) {
			return { ok: false, reason: "reordered" };
		}
		lastBase = bi;
		const bp = baseParents[bi]!;
		if ((bp < 0 ? "" : base[bp]!.ref) !== parentRef) {
			return { ok: false, reason: "moved" };
		}
		kept.add(bi);
		if (next[i]!.desc !== base[bi]!.desc || next[i]!.indent !== base[bi]!.indent) {
			ops.push({
				kind: "change",
				ref: base[bi]!.ref,
				line: lineOf(next[i]!, base[bi]!.ref),
				parentRef: "",
			});
		}
	}

	const removes: AxDiffOp[] = [];
	for (let bi = 0; bi < base.length; bi++) {
		if (!kept.has(bi)) {
			removes.push({ kind: "remove", ref: base[bi]!.ref, line: "", parentRef: "" });
		}
	}

	const all = [...removes, ...ops];
	if (all.length > MAX_AX_DIFF_OPS) {
		return { ok: false, reason: "too many ops" };
	}
	const churn = all.length / Math.max(base.length, next.length, 1);
	if (churn > MAX_AX_CHURN) {
		return { ok: false, reason: "churn" };
	}
	const bytes = all.reduce(
		(n, o) => n + Buffer.byteLength(o.ref) + Buffer.byteLength(o.line) + Buffer.byteLength(o.parentRef) + 4,
		0,
	);
	if (bytes > MAX_AX_DIFF_BYTE_RATIO * fullTextBytes) {
		return { ok: false, reason: "bytes" };
	}
	return {
		ok: true,
		ops: all,
		view: next.map((l, i) => ({ ...l, ref: viewRefs[i]! })),
	};
}

/** Formats computed AX diff ops into a compact, model-readable text block. */
export function formatAxDiffText(baseSnapshotId: string, ops: AxDiffOp[]): string {
	if (ops.length === 0) {
		return `AX DIFF vs ${baseSnapshotId} (0 ops): unchanged`;
	}
	const header = `AX DIFF vs ${baseSnapshotId} (${ops.length} ops):`;
	const body = ops.map(o => {
		if (o.kind === "remove") return `- ${o.ref}`;
		if (o.kind === "change") return `~ ${o.line}`;
		return o.parentRef ? `+ ${o.parentRef} -> ${o.line}` : `+ ${o.line}`;
	});
	return [header, ...body].join("\n");
}

/** LRU store of post-redaction AX snapshot baselines (max 32 entries, max diff chain 3). */
export class AxBaselineStore {
	#map = new Map<string, StoredBaseline>();
	#gen = 0;

	#keyOf(k: AxBaselineKey): string {
		return `${k.actorId}|${k.appId.toLowerCase()}|${k.windowId}|${k.includeMenubar ? 1 : 0}|${this.#gen}`;
	}

	/** Invalidates all stored baselines (called on takeover, stop, or policy change). */
	clear(): void {
		this.#gen++;
		this.#map.clear();
	}

	/** Returns baseline metadata if `id` is valid, matches actor/generation, and has chain room left. */
	usable(
		id: string | undefined,
		actorId: string,
	): { id: string; appId: string; includeMenubar: boolean; refs: string[] } | undefined {
		if (!id) return undefined;
		const b = this.#map.get(id);
		if (!b || b.actorId !== actorId || b.gen !== this.#gen || b.chain >= MAX_AX_DIFF_CHAIN) {
			return undefined;
		}
		return {
			id,
			appId: b.appId,
			includeMenubar: b.includeMenubar,
			refs: b.lines.map(l => l.ref),
		};
	}

	/** Registers a fresh snapshot and returns either a compact diff against `baseId` or the full snapshot. */
	finish(
		key: AxBaselineKey,
		text: string,
		opts: { baseId?: string; aliases?: string[]; truncated?: boolean } = {},
	): AxBaselineResult {
		const snapshotId = crypto.randomBytes(12).toString("base64url");
		const k = this.#keyOf(key);
		const next = opts.truncated ? undefined : parseAxSnapshot(text);
		let fallbackReason: string | undefined;
		let diffOps: AxDiffOp[] | undefined;
		let lines = next;
		let chain = 0;

		const base = opts.baseId ? this.#map.get(opts.baseId) : undefined;
		if (opts.baseId) {
			if (!base) {
				fallbackReason = "unknown base";
			} else if (base.key !== k) {
				fallbackReason = "another app, window or generation";
			} else if (base.chain >= MAX_AX_DIFF_CHAIN) {
				fallbackReason = "chain";
			} else if (!next) {
				fallbackReason = opts.truncated ? "truncated" : "unparsable";
			} else if (!opts.aliases) {
				fallbackReason = "no aliases";
			} else {
				const diff = computeAxDiff(base.lines, next, opts.aliases, Buffer.byteLength(text));
				if (diff.ok) {
					diffOps = diff.ops;
					lines = diff.view;
					chain = base.chain + 1;
				} else {
					fallbackReason = diff.reason;
				}
			}
		}

		if (lines) {
			this.#map.set(snapshotId, {
				key: k,
				actorId: key.actorId,
				appId: key.appId,
				includeMenubar: key.includeMenubar,
				gen: this.#gen,
				chain,
				lines,
			});
			while (this.#map.size > MAX_AX_BASELINES) {
				const oldest = this.#map.keys().next().value;
				if (!oldest) break;
				this.#map.delete(oldest);
			}
		}

		if (diffOps && opts.baseId) {
			return {
				snapshotId,
				text: formatAxDiffText(opts.baseId, diffOps),
				isDiff: true,
				opsCount: diffOps.length,
			};
		}
		return {
			snapshotId,
			text,
			isDiff: false,
			opsCount: 0,
			...(fallbackReason ? { fallbackReason } : {}),
		};
	}
}
