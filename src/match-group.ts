export function matchGroup(match: readonly string[], index: number): string {
	// oxlint-disable-next-line typescript/no-non-null-assertion -- the caller matched the regex and checked the result is not null; this group always takes part in that match
	return match[index]!;
}
