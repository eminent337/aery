/**
 * Lightweight, zero-dependency LaTeX-to-Unicode renderer for terminal Markdown.
 *
 * Converts common mathematical LaTeX expressions (`$$...$$`, `$...$`, `\[...\]`,
 * `\(...\)`, and ` ```latex ` / ` ```math ` blocks) into crisp Unicode math
 * glyphs, superscripts, subscripts, fractions, and radicals.
 */

const SUPERSCRIPTS: Record<string, string> = {
	"0": "⁰",
	"1": "¹",
	"2": "²",
	"3": "³",
	"4": "⁴",
	"5": "⁵",
	"6": "⁶",
	"7": "⁷",
	"8": "⁸",
	"9": "⁹",
	"+": "⁺",
	"-": "⁻",
	"=": "⁼",
	"(": "⁽",
	")": "⁾",
	a: "ᵃ",
	b: "ᵇ",
	c: "ᶜ",
	d: "ᵈ",
	e: "ᵉ",
	f: "ᶠ",
	g: "ᵍ",
	h: "ʰ",
	i: "ⁱ",
	j: "ʲ",
	k: "ᵏ",
	l: "ˡ",
	m: "ᵐ",
	n: "ⁿ",
	o: "ᵒ",
	p: "ᵖ",
	r: "ʳ",
	s: "ˢ",
	t: "ᵗ",
	u: "ᵘ",
	v: "ᵛ",
	w: "ʷ",
	x: "ˣ",
	y: "ʸ",
	z: "ᶻ",
	T: "ᵀ",
	"*": "⁎",
};

const SUBSCRIPTS: Record<string, string> = {
	"0": "₀",
	"1": "₁",
	"2": "₂",
	"3": "₃",
	"4": "₄",
	"5": "₅",
	"6": "₆",
	"7": "₇",
	"8": "₈",
	"9": "₉",
	"+": "₊",
	"-": "₋",
	"=": "₌",
	"(": "₍",
	")": "₎",
	a: "ₐ",
	e: "ₑ",
	h: "ₕ",
	i: "ᵢ",
	j: "ⱼ",
	k: "ₖ",
	l: "ₗ",
	m: "ₘ",
	n: "ₙ",
	o: "ₒ",
	p: "ₚ",
	r: "ᵣ",
	s: "ₛ",
	t: "ₜ",
	u: "ᵤ",
	v: "ᵥ",
	x: "ₓ",
};

const BLACKBOARD: Record<string, string> = {
	N: "ℕ",
	Z: "ℤ",
	Q: "ℚ",
	R: "ℝ",
	C: "ℂ",
	P: "ℙ",
	E: "𝔼",
	H: "ℍ",
};

const SYMBOLS: Record<string, string> = {
	// Lowercase Greek
	alpha: "α",
	beta: "β",
	gamma: "γ",
	delta: "δ",
	epsilon: "ϵ",
	varepsilon: "ε",
	zeta: "ζ",
	eta: "η",
	theta: "θ",
	vartheta: "ϑ",
	iota: "ι",
	kappa: "κ",
	lambda: "λ",
	mu: "μ",
	nu: "ν",
	xi: "ξ",
	pi: "π",
	varpi: "ϖ",
	rho: "ρ",
	varrho: "ϱ",
	sigma: "σ",
	varsigma: "ς",
	tau: "τ",
	upsilon: "υ",
	phi: "ϕ",
	varphi: "φ",
	chi: "χ",
	psi: "ψ",
	omega: "ω",
	// Uppercase Greek
	Gamma: "Γ",
	Delta: "Δ",
	Theta: "Θ",
	Lambda: "Λ",
	Xi: "Ξ",
	Pi: "Π",
	Sigma: "Σ",
	Upsilon: "Υ",
	Phi: "Φ",
	Psi: "Ψ",
	Omega: "Ω",
	// Big operators & calculus
	sum: "∑",
	prod: "∏",
	coprod: "∐",
	int: "∫",
	iint: "∬",
	iiint: "∭",
	oint: "∮",
	partial: "∂",
	nabla: "∇",
	infty: "∞",
	// Binary operators
	pm: "±",
	mp: "∓",
	times: "×",
	cdot: "·",
	div: "÷",
	ast: "∗",
	star: "⋆",
	circ: "∘",
	bullet: "•",
	oplus: "⊕",
	otimes: "⊗",
	odot: "⊙",
	// Relations
	leq: "≤",
	le: "≤",
	geq: "≥",
	ge: "≥",
	neq: "≠",
	ne: "≠",
	approx: "≈",
	equiv: "≡",
	cong: "≅",
	sim: "∼",
	simeq: "≃",
	propto: "∝",
	ll: "≪",
	gg: "≫",
	perp: "⊥",
	parallel: "∥",
	mid: "∣",
	// Sets & logic
	in: "∈",
	notin: "∉",
	ni: "∋",
	subset: "⊂",
	subseteq: "⊆",
	supset: "⊃",
	supseteq: "⊇",
	cup: "∪",
	cap: "∩",
	setminus: "∖",
	emptyset: "∅",
	varnothing: "∅",
	forall: "∀",
	exists: "∃",
	nexists: "∄",
	neg: "¬",
	lnot: "¬",
	land: "∧",
	wedge: "∧",
	lor: "∨",
	vee: "∨",
	top: "⊤",
	bot: "⊥",
	therefore: "∴",
	because: "∵",
	// Arrows
	to: "→",
	rightarrow: "→",
	leftarrow: "←",
	leftrightarrow: "↔",
	Rightarrow: "⇒",
	implies: "⇒",
	Leftarrow: "⇐",
	Leftrightarrow: "⇔",
	iff: "⇔",
	mapsto: "↦",
	uparrow: "↑",
	downarrow: "↓",
	// Misc & punctuation
	ldots: "…",
	dots: "…",
	cdots: "⋯",
	vdots: "⋮",
	ddots: "⋱",
	degree: "°",
	angle: "∠",
	triangle: "△",
	prime: "′",
	ell: "ℓ",
	hbar: "ℏ",
	Re: "ℜ",
	Im: "ℑ",
	aleph: "ℵ",
	quad: "  ",
	qquad: "    ",
	",": " ",
	";": " ",
	":": " ",
	"!": "",
};

/** Extract a balanced `{...}` group starting at `startIdx`, returning `[content, nextIdx]` or `null`. */
function readBraceGroup(src: string, startIdx: number): [string, number] | null {
	let i = startIdx;
	while (i < src.length && src[i] === " ") i++;
	if (src[i] !== "{") return null;
	let depth = 0;
	const contentStart = i + 1;
	for (; i < src.length; i++) {
		if (src[i] === "\\" && i + 1 < src.length) {
			i++;
			continue;
		}
		if (src[i] === "{") depth++;
		else if (src[i] === "}") {
			depth--;
			if (depth === 0) {
				return [src.slice(contentStart, i), i + 1];
			}
		}
	}
	return null;
}

function toScript(text: string, map: Record<string, string>): string | null {
	let out = "";
	for (const ch of text) {
		if (ch === " ") continue;
		const mapped = map[ch];
		if (!mapped) return null;
		out += mapped;
	}
	return out;
}

function isSimpleAtom(s: string): boolean {
	return /^[a-zA-Z0-9α-ωΑ-Ω]+$/.test(s.trim());
}

/**
 * Render a LaTeX math expression into readable Unicode text for terminal display.
 */
export function renderLatexUnicode(input: string): string {
	let s = input.trim();
	if (!s) return "";

	// Strip \left and \right sizing prefixes (keep their delimiter)
	s = s.replace(/\\(?:left|right|big|Big|bigg|Bigg)\s*([()[\]|.\\{}])/g, (_, delim: string) =>
		delim === "." ? "" : delim === "\\{" ? "{" : delim === "\\}" ? "}" : delim,
	);

	// Replace \mathbb{X}
	s = s.replace(/\\mathbb\s*\{([A-Za-z])\}/g, (_, ch: string) => BLACKBOARD[ch] ?? ch);

	// Unwrap text/font wrapper macros: \text{...}, \mathrm{...}, \mathbf{...}, \mathit{...}, \operatorname{...}
	const unwrapMacros = ["text", "textrm", "textbf", "textit", "mathrm", "mathbf", "mathit", "mathsf", "mathtt", "mathcal", "operatorname"];
	for (const macro of unwrapMacros) {
		const needle = `\\${macro}`;
		let idx = s.indexOf(needle);
		while (idx !== -1) {
			const afterMacro = idx + needle.length;
			const nextChar = s[afterMacro];
			if (nextChar && /[a-zA-Z]/.test(nextChar)) {
				idx = s.indexOf(needle, afterMacro);
				continue;
			}
			const group = readBraceGroup(s, afterMacro);
			if (!group) {
				idx = s.indexOf(needle, afterMacro);
				continue;
			}
			const [content, endIdx] = group;
			s = s.slice(0, idx) + content + s.slice(endIdx);
			idx = s.indexOf(needle, idx + content.length);
		}
	}

	// Replace \frac{a}{b} and \dfrac{a}{b} and \tfrac{a}{b}
	let fracMatch = /\\[dt]?frac(?![a-zA-Z])/.exec(s);
	while (fracMatch) {
		const start = fracMatch.index;
		const after = start + fracMatch[0].length;
		const numGroup = readBraceGroup(s, after);
		const denGroup = numGroup ? readBraceGroup(s, numGroup[1]) : null;
		if (!numGroup || !denGroup) break;
		const num = renderLatexUnicode(numGroup[0]);
		const den = renderLatexUnicode(denGroup[0]);
		const numStr = isSimpleAtom(num) ? num : `(${num})`;
		const denStr = isSimpleAtom(den) ? den : `(${den})`;
		const replacement = `${numStr}/${denStr}`;
		s = s.slice(0, start) + replacement + s.slice(denGroup[1]);
		fracMatch = /\\[dt]?frac(?![a-zA-Z])/.exec(s);
	}

	// Replace \sqrt[n]{x} and \sqrt{x}
	let sqrtMatch = /\\sqrt(?![a-zA-Z])/.exec(s);
	while (sqrtMatch) {
		const start = sqrtMatch.index;
		let pos = start + sqrtMatch[0].length;
		while (pos < s.length && s[pos] === " ") pos++;
		let rootPrefix = "";
		if (s[pos] === "[") {
			const closeBracket = s.indexOf("]", pos + 1);
			if (closeBracket !== -1) {
				const rootText = renderLatexUnicode(s.slice(pos + 1, closeBracket));
				rootPrefix = toScript(rootText, SUPERSCRIPTS) ?? `${rootText}`;
				pos = closeBracket + 1;
			}
		}
		const radGroup = readBraceGroup(s, pos);
		if (!radGroup) break;
		const inner = renderLatexUnicode(radGroup[0]);
		const replacement = isSimpleAtom(inner) && inner.length <= 2 ? `${rootPrefix}√${inner}` : `${rootPrefix}√(${inner})`;
		s = s.slice(0, start) + replacement + s.slice(radGroup[1]);
		sqrtMatch = /\\sqrt(?![a-zA-Z])/.exec(s);
	}

	// Replace known named symbols (\alpha, \sum, \leq, etc.) and spacing commands (\,, \;, \:)
	s = s.replace(/\\([a-zA-Z]+|[,;:!])/g, (full, name: string) => {
		if (Object.hasOwn(SYMBOLS, name)) {
			return SYMBOLS[name];
		}
		// Keep standard math function names without leading backslash (\sin, \cos, \log, \lim, \max, \min, \exp, \det)
		if (/^(?:sin|cos|tan|cot|sec|csc|arcsin|arccos|arctan|sinh|cosh|tanh|log|ln|lg|exp|lim|limsup|liminf|max|min|sup|inf|arg|det|dim|gcd|hom|ker|Pr|mod)$/.test(name)) {
			return name;
		}
		return full;
	});

	// Convert superscripts ^{...} and ^x, subscripts _{...} and _x
	let out = "";
	for (let i = 0; i < s.length; i++) {
		const ch = s[i];
		if (ch === "^" || ch === "_") {
			const isSup = ch === "^";
			const map = isSup ? SUPERSCRIPTS : SUBSCRIPTS;
			const group = readBraceGroup(s, i + 1);
			if (group) {
				const renderedInner = renderLatexUnicode(group[0]);
				const scripted = toScript(renderedInner, map);
				out += scripted ?? (renderedInner.length === 1 ? `${ch}${renderedInner}` : `${ch}(${renderedInner})`);
				i = group[1] - 1;
				continue;
			}
			const next = s[i + 1];
			if (next && next !== " ") {
				const scripted = map[next];
				out += scripted ?? `${ch}${next}`;
				i += 1;
				continue;
			}
		}
		out += ch;
	}

	// Clean up escaped braces / stray grouping braces and collapse redundant whitespace
	out = out
		.replace(/\\\{/g, "{")
		.replace(/\\\}/g, "}")
		.replace(/\\\\/g, "\n")
		.replace(/[ \t]{2,}/g, " ")
		.trim();

	return out;
}

/**
 * Heuristic guard for single-dollar inline math `$...$` so currency strings
 * like `$10 to $20` or `$5` are never misparsed as LaTeX.
 */
export function isLikelyInlineLatex(expr: string): boolean {
	const trimmed = expr.trim();
	if (!trimmed || trimmed.length > 200) return false;
	// Must not start or end with whitespace inside $...$
	if (/^\s|\s$/.test(expr)) return false;
	// Reject pure currency/numbers like `$100` or `$12.50`
	if (/^\d[\d,.]*$/.test(trimmed)) return false;
	// Accept if it contains LaTeX command, superscript/subscript, braces, or math operators
	if (/[\\^_{}=<>+\-*/|]/.test(trimmed)) return true;
	// Accept single variable like `$x$` or `$n$`
	if (/^[a-zA-Z]$/.test(trimmed)) return true;
	return false;
}
