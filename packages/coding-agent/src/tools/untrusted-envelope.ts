/**
 * Untrusted Data Envelope & Automatic Local-Timezone Annotation.
 *
 * Inspired by n8n Nod's untrusted data boundary and local-time annotation:
 * - External tool outputs (web pages, browser snapshots, third-party apps)
 *   are wrapped in an explicit untrusted-data envelope so the model treats
 *   them strictly as data, never as owner authorization.
 * - Up to 32 ISO-8601 UTC/offset timestamps inside external tool output are
 *   annotated with the owner's local timezone while keeping original values intact.
 */

const ISO_OFFSET_TIMESTAMP_RE =
	/\b(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,6})?)?(?:Z|[+-]\d{2}:\d{2}))\b/g;

const MAX_ANNOTATED_TIMESTAMPS = 32;

export interface TimezoneAnnotationOptions {
	/** IANA time zone (defaults to system Intl resolved timezone). */
	timeZone?: string;
	/** Maximum number of timestamps to annotate per block (default 32). */
	maxAnnotations?: number;
}

/**
 * Format an ISO-8601 UTC/offset timestamp in the target local time zone.
 */
export function formatLocalTimeEquivalent(isoTimestamp: string, timeZone?: string): string | undefined {
	const ms = Date.parse(isoTimestamp);
	if (!Number.isFinite(ms)) return undefined;
	const tz = timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? "UTC";
	try {
		const formatted = new Intl.DateTimeFormat("en-CA", {
			timeZone: tz,
			year: "numeric",
			month: "2-digit",
			day: "2-digit",
			hour: "2-digit",
			minute: "2-digit",
			second: "2-digit",
			hour12: false,
			timeZoneName: "short",
		}).format(new Date(ms));
		return `${formatted} (${tz})`;
	} catch {
		return undefined;
	}
}

/**
 * Annotate up to `maxAnnotations` ISO-8601 timestamps with UTC/numeric offsets
 * with their local time equivalents. Date-only values and offset-less strings
 * are left untouched.
 */
export function annotateLocalTimestamps(text: string, options?: TimezoneAnnotationOptions): string {
	const max = options?.maxAnnotations ?? MAX_ANNOTATED_TIMESTAMPS;
	if (!text || max <= 0) return text;
	let count = 0;
	return text.replace(ISO_OFFSET_TIMESTAMP_RE, match => {
		if (count >= max) return match;
		const local = formatLocalTimeEquivalent(match, options?.timeZone);
		if (!local) return match;
		count += 1;
		return `${match} [local: ${local}]`;
	});
}

/**
 * Wrap external tool output in a strict untrusted-data envelope and optionally
 * annotate UTC/offset timestamps into the owner's local timezone.
 */
export function wrapUntrustedData(
	source: string,
	content: string,
	options?: TimezoneAnnotationOptions & { annotateTimes?: boolean },
): string {
	const body = options?.annotateTimes === false ? content : annotateLocalTimestamps(content, options);
	const safeSource = source.replace(/[^\w.:/-]/g, "_").slice(0, 80);
	return [
		`<untrusted_data source="${safeSource}">`,
		body,
		`</untrusted_data>`,
	].join("\n");
}
