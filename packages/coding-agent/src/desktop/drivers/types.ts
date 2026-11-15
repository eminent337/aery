/**
 * Driver abstractions for native desktop interaction.
 */

export interface DriverClickOptions {
	button?: "left" | "right" | "middle";
	clickCount?: number;
}

export interface DriverTypeOptions {
	pressEnter?: boolean;
}

export interface WindowInfo {
	id: string;
	title: string;
	appName?: string;
	x: number;
	y: number;
	width: number;
	height: number;
	isFocused?: boolean;
}

export interface DesktopDriver {
	readonly name: string;
	readonly platform: NodeJS.Platform | "any";

	// Pointer actions
	click?(x: number, y: number, options?: DriverClickOptions): Promise<{ ok: boolean; error?: string }>;
	moveCursor?(x: number, y: number): Promise<{ ok: boolean; error?: string }>;
	dragAndDrop?(fromX: number, fromY: number, toX: number, toY: number): Promise<{ ok: boolean; error?: string }>;
	scroll?(x: number, y: number, direction: "up" | "down" | "left" | "right", count: number): Promise<{ ok: boolean; error?: string }>;

	// Keyboard actions
	typeText?(text: string, options?: DriverTypeOptions): Promise<{ ok: boolean; error?: string }>;
	pressKey?(key: string): Promise<{ ok: boolean; error?: string }>;

	// Window & process management
	focusWindow?(target: string): Promise<{ ok: boolean; error?: string }>;
	listWindows?(): Promise<WindowInfo[]>;
	getActiveWindow?(): Promise<WindowInfo | null>;
}
