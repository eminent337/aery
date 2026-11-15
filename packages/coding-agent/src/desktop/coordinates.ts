/**
 * Dual coordinate transformation and window-offset math engine.
 */

export interface FrameGeometry {
	width: number;
	height: number;
}

export interface WindowOffset {
	x: number;
	y: number;
}

export interface TargetCoordinatesInput {
	x?: number;
	y?: number;
	coordinate_system?: "normalized_1000" | "frame" | "physical";
}

export interface ResolvedCoordinates {
	physX: number;
	physY: number;
	frameX: number;
	frameY: number;
}

/**
 * Resolves target input coordinates (0..1000 normalized, window-frame relative, or physical)
 * into exact global compositor screen coordinates.
 */
export function resolveTargetCoordinates(
	input: TargetCoordinatesInput,
	frame: FrameGeometry,
	windowOffset?: WindowOffset,
): ResolvedCoordinates {
	const rawX = input.x ?? 0;
	const rawY = input.y ?? 0;

	// Determine coordinate system: auto-detect 0..1000 if not specified
	const coordSys = input.coordinate_system ?? (
		input.x !== undefined && input.y !== undefined && input.x >= 0 && input.x <= 1000 && input.y >= 0 && input.y <= 1000
			? "normalized_1000"
			: "physical"
	);

	let frameX = rawX;
	let frameY = rawY;

	if (coordSys === "normalized_1000") {
		// Clamp normalized coordinates between 0 and 1000
		const clampedNormX = Math.max(0, Math.min(1000, rawX));
		const clampedNormY = Math.max(0, Math.min(1000, rawY));
		frameX = Math.round((clampedNormX / 1000) * frame.width);
		frameY = Math.round((clampedNormY / 1000) * frame.height);
	} else {
		// Clamp frame/physical coordinates within frame dimensions
		frameX = Math.max(0, Math.min(frame.width, rawX));
		frameY = Math.max(0, Math.min(frame.height, rawY));
	}

	const offsetX = windowOffset?.x ?? 0;
	const offsetY = windowOffset?.y ?? 0;

	return {
		physX: offsetX + frameX,
		physY: offsetY + frameY,
		frameX,
		frameY,
	};
}
