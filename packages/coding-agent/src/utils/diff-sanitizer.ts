/**
 * Sensitive-File Unified Diff Sanitizer.
 *
 * Ports Claude Desktop's `DiffOverview` sensitive-path redaction so diff
 * inspection tools and automated QA reviewers never transmit credentials or
 * secret configuration files to external LLM prompts.
 */

const SENSITIVE_BASENAME_RE =
	/^(?:\.env(?:\..*)?|env\.(?:prod|production|staging|dev|development|local)|\.?[._](?:npmrc|netrc|pgpass|pypirc|vault_pass)|\.yarnrc\.yml|kubeconfig.*|(?:auth|vault)\.(?:json|ya?ml)|.*adminsdk.*\.json|.*service[-_]?account.*\.json|.*\.tfvars\.json|id_(?:rsa|ed25519|ecdsa|dsa))$/i;

const SENSITIVE_PATH_RE =
	/(?:^|\/)(?:\.docker\/config\.json|\.kube\/config|\.aws\/(?:credentials|config)|\.ssh\/(?:id_[^/]+|authorized_keys|known_hosts))$/i;

const SENSITIVE_EXT_RE = /\.(?:pem|key|p12|pfx|keystore|jks)$/i;

export interface SanitizedDiffResult {
	diff: string;
	redactedFiles: string[];
	keptFiles: string[];
}

/**
 * Returns true if the given repo-relative path points to a sensitive
 * credential, token, SSH key, kubeconfig, or environment file.
 */
export function isSensitiveDiffPath(filePath: string): boolean {
	const normalized = filePath.replace(/\\/g, "/").replace(/^(?:a|b)\//, "").trim();
	if (!normalized || normalized === "/dev/null") return false;
	const base = normalized.split("/").pop() ?? "";
	return (
		SENSITIVE_BASENAME_RE.test(base) ||
		SENSITIVE_PATH_RE.test(normalized) ||
		SENSITIVE_EXT_RE.test(base)
	);
}

function extractPathsFromDiffHeader(headerLine: string): [string, string] {
	const m = /^diff --git a\/(.+?) b\/(.+)$/.exec(headerLine.trimEnd());
	if (m) return [m[1], m[2]];
	return ["", ""];
}

/**
 * Split a unified git diff by `diff --git ` file sections and redact the patch
 * body of any sensitive files while preserving normal code diffs intact.
 */
export function sanitizeUnifiedDiff(rawDiff: string): SanitizedDiffResult {
	if (!rawDiff || rawDiff.trim().length === 0) {
		return { diff: rawDiff ?? "", redactedFiles: [], keptFiles: [] };
	}

	const redactedFiles: string[] = [];
	const keptFiles: string[] = [];
	const sections = rawDiff.split(/(?=^diff --git )/m);
	const output: string[] = [];

	for (const section of sections) {
		if (!section) continue;
		if (!section.startsWith("diff --git ")) {
			output.push(section);
			continue;
		}
		const nlIdx = section.indexOf("\n");
		const headerLine = nlIdx === -1 ? section : section.slice(0, nlIdx);
		const [aPath, bPath] = extractPathsFromDiffHeader(headerLine);
		const targetPath = bPath || aPath;

		if (isSensitiveDiffPath(aPath) || isSensitiveDiffPath(bPath)) {
			if (targetPath && !redactedFiles.includes(targetPath)) {
				redactedFiles.push(targetPath);
			}
			output.push(`${headerLine.trimEnd()}\n[REDACTED sensitive file: ${targetPath || "unknown"}]\n`);
		} else {
			if (targetPath && !keptFiles.includes(targetPath)) {
				keptFiles.push(targetPath);
			}
			output.push(section);
		}
	}

	return {
		diff: output.join(""),
		redactedFiles,
		keptFiles,
	};
}
