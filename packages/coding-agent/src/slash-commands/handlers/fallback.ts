import type { Settings } from "../../config/settings";

export interface FallbackCommandContext {
	settings: Settings;
}

/**
 * Manage Aery's ordered model fallback chain (`retry.fallbackChains.default`)
 * and strict fallback mode (`retry.strictFallbackOnly`) from `/fallback`.
 */
export function handleFallbackCommand(rawArgs: string, ctx: FallbackCommandContext): string {
	const trimmed = rawArgs.trim();
	const parts = trimmed ? trimmed.split(/\s+/) : [];
	const sub = (parts[0] ?? "status").toLowerCase();
	const rest = parts.slice(1);

	const getChains = (): Record<string, string[]> => {
		const raw = ctx.settings.get("retry.fallbackChains");
		return raw && typeof raw === "object" && !Array.isArray(raw) ? { ...(raw as Record<string, string[]>) } : {};
	};

	if (sub === "status" || sub === "list" || sub === "show") {
		const chains = getChains();
		const defaultChain = chains.default ?? [];
		const strict = Boolean(ctx.settings.get("retry.strictFallbackOnly"));
		const revert = ctx.settings.get("retry.fallbackRevertPolicy");
		const chainText = defaultChain.length > 0 ? defaultChain.join(" -> ") : "(none configured - smart quality ranking active)";
		return [
			`Fallback chain (default): ${chainText}`,
			`Strict fallback only: ${strict ? "ON (only approved chain models)" : "OFF (smart quality-ranked cross-provider fallback)"}`,
			`Revert policy: ${revert}`,
			`Usage: /fallback set <provider/model ...> | /fallback add <provider/model> | /fallback clear | /fallback strict on|off`,
		].join("\n");
	}

	if (sub === "set") {
		const selectors = rest.map(s => s.trim()).filter(Boolean);
		if (selectors.length === 0) {
			return "Usage: /fallback set <provider/model1> [provider/model2 ...]";
		}
		const chains = getChains();
		chains.default = selectors;
		ctx.settings.set("retry.fallbackChains", chains);
		return `Updated default fallback chain: ${selectors.join(" -> ")}`;
	}

	if (sub === "add") {
		const selector = rest[0]?.trim();
		if (!selector) {
			return "Usage: /fallback add <provider/model>";
		}
		const chains = getChains();
		const current = [...(chains.default ?? [])];
		if (!current.includes(selector)) {
			current.push(selector);
		}
		chains.default = current;
		ctx.settings.set("retry.fallbackChains", chains);
		return `Default fallback chain: ${current.join(" -> ")}`;
	}

	if (sub === "clear" || sub === "reset") {
		const chains = getChains();
		delete chains.default;
		ctx.settings.set("retry.fallbackChains", chains);
		return "Cleared default fallback chain.";
	}

	if (sub === "strict") {
		const flag = (rest[0] ?? "").toLowerCase();
		if (flag !== "on" && flag !== "off" && flag !== "true" && flag !== "false") {
			return "Usage: /fallback strict on | off";
		}
		const enabled = flag === "on" || flag === "true";
		ctx.settings.set("retry.strictFallbackOnly", enabled);
		return enabled
			? "Strict fallback enabled: Aery will ONLY fall back to models in your configured fallback chain."
			: "Strict fallback disabled: Aery will use your fallback chain first, then smart quality-ranked fallback.";
	}

	return "Unknown subcommand. Usage: /fallback [status | set <models...> | add <model> | clear | strict on|off]";
}
