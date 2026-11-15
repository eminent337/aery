/**
 * Semantic grounding engine combining OCR word boxes and AT-SPI accessibility trees.
 */

export interface OcrWordBox {
	text: string;
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface AccessibilityNode {
	name?: string;
	role?: string;
	x: number;
	y: number;
	width: number;
	height: number;
}

export interface GroundingContext {
	ocrWords?: OcrWordBox[];
	accessibilityNodes?: AccessibilityNode[];
}

export interface ResolvedSemanticTarget {
	source: "ocr" | "accessibility";
	matchedText: string;
	centerX: number;
	centerY: number;
	x: number;
	y: number;
	width: number;
	height: number;
}

/**
 * Resolves a text target query against available visual OCR words and accessibility nodes.
 */
export function resolveSemanticTarget(
	targetQuery: string,
	context: GroundingContext,
): ResolvedSemanticTarget | null {
	const query = targetQuery.trim();
	if (!query) return null;
	const lowerQuery = query.toLowerCase();

	// 1. Check exact match in OCR word boxes
	if (context.ocrWords) {
		const exact = context.ocrWords.find(w => w.text === query);
		if (exact) {
			return {
				source: "ocr",
				matchedText: exact.text,
				centerX: Math.round(exact.x + exact.width / 2),
				centerY: Math.round(exact.y + exact.height / 2),
				x: exact.x,
				y: exact.y,
				width: exact.width,
				height: exact.height,
			};
		}

		// 2. Case-insensitive / substring match in OCR word boxes
		const ci = context.ocrWords.find(w => w.text.toLowerCase().includes(lowerQuery));
		if (ci) {
			return {
				source: "ocr",
				matchedText: ci.text,
				centerX: Math.round(ci.x + ci.width / 2),
				centerY: Math.round(ci.y + ci.height / 2),
				x: ci.x,
				y: ci.y,
				width: ci.width,
				height: ci.height,
			};
		}
	}

	// 3. Check accessibility tree nodes
	if (context.accessibilityNodes) {
		const node = context.accessibilityNodes.find(n =>
			(n.name && n.name.toLowerCase().includes(lowerQuery)) ||
			(n.role && n.role.toLowerCase().includes(lowerQuery))
		);
		if (node) {
			return {
				source: "accessibility",
				matchedText: node.name ?? node.role ?? "",
				centerX: Math.round(node.x + node.width / 2),
				centerY: Math.round(node.y + node.height / 2),
				x: node.x,
				y: node.y,
				width: node.width,
				height: node.height,
			};
		}
	}

	return null;
}
