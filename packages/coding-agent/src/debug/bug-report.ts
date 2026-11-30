/**
 * Redacted Diagnostic / Bug-Report Generator.
 *
 * Inspired by n8n Nod's `bug-report.ts` + `feedback-redaction.ts`:
 * - Collects bounded technical facts (OS, arch, Bun/Node version, error counts)
 *   and aggressively redacts API keys, OAuth tokens, emails, URLs, and home
 *   directory paths before the owner reviews or shares the report.
 */

import * as os from "node:os";

export function redactDiagnosticText(input: string): string {
	return input
		.replace(/\b(?:sk-[A-Za-z0-9_-]{12,}|ya29\.[A-Za-z0-9._-]{16,}|ghp_[A-Za-z0-9]{16,}|Bearer\s+[A-Za-z0-9._-]{12,})\b/gi, "[REDACTED_TOKEN]")
		.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "[REDACTED_EMAIL]")
		.replace(/https?:\/\/[^\s"'<>]+/gi, "[REDACTED_URL]")
		.replace(/\/(?:home|Users)\/[A-Za-z0-9._-]+/g, "/<user>")
		.replace(/[A-Za-z]:\\Users\\[A-Za-z0-9._-]+/g, "<user>");
}

export interface DiagnosticReportInput {
	appVersion?: string;
	recentLogLines?: string[];
	activeProviders?: string[];
	extraNotes?: string;
}

export interface RedactedDiagnosticReport {
	generatedAt: string;
	platform: string;
	arch: string;
	runtime: string;
	appVersion: string;
	activeProviderCount: number;
	errorCount: number;
	warnCount: number;
	redactedRecentErrors: string[];
	notes?: string;
}

export function buildRedactedBugReport(input: DiagnosticReportInput = {}): RedactedDiagnosticReport {
	const lines = input.recentLogLines ?? [];
	let errorCount = 0;
	let warnCount = 0;
	const errorSamples: string[] = [];

	for (const line of lines) {
		const lower = line.toLowerCase();
		if (lower.includes('"level":"error"') || lower.includes("error:")) {
			errorCount += 1;
			if (errorSamples.length < 15) {
				errorSamples.push(redactDiagnosticText(line).slice(0, 300));
			}
		} else if (lower.includes('"level":"warn"') || lower.includes("warn:")) {
			warnCount += 1;
		}
	}

	return {
		generatedAt: new Date().toISOString(),
		platform: os.platform(),
		arch: os.arch(),
		runtime: typeof Bun !== "undefined" ? `bun ${Bun.version}` : `node ${process.version}`,
		appVersion: input.appVersion ?? "local-dev",
		activeProviderCount: input.activeProviders?.length ?? 0,
		errorCount,
		warnCount,
		redactedRecentErrors: errorSamples,
		...(input.extraNotes ? { notes: redactDiagnosticText(input.extraNotes) } : {}),
	};
}

export function formatBugReportMarkdown(report: RedactedDiagnosticReport): string {
	const lines = [
		"# Aery Redacted Diagnostic Report",
		"",
		`- **Generated**: ${report.generatedAt}`,
		`- **Platform**: ${report.platform} (${report.arch})`,
		`- **Runtime**: ${report.runtime}`,
		`- **Version**: ${report.appVersion}`,
		`- **Active Providers**: ${report.activeProviderCount}`,
		`- **Recent Errors / Warnings**: ${report.errorCount} errors, ${report.warnCount} warnings`,
	];
	if (report.notes) {
		lines.push("", "## Notes", report.notes);
	}
	if (report.redactedRecentErrors.length > 0) {
		lines.push("", "## Recent Errors (Redacted)", "```text", ...report.redactedRecentErrors, "```");
	}
	return lines.join("\n");
}
