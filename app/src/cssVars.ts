import type { CSSProperties } from "react";

export function cssVars(vars: Record<`--${string}`, string | number>): CSSProperties {
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- every key is a CSS custom property by the template-literal key type; React's CSSProperties does not model custom properties
	return vars as CSSProperties;
}
