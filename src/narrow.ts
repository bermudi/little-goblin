export function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null;
}

export function errorMessage(err: unknown): string {
	if (err instanceof Error) return err.message;
	try {
		return String(err);
	} catch {
		return "unknown error";
	}
}

export function typedKeys<T extends object>(value: T): (keyof T & string)[] {
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Object.keys returns the own string keys of a value typed T
	return Object.keys(value) as (keyof T & string)[];
}

export function typedEntries<K extends string, V>(value: Partial<Record<K, V>>): [K, V][] {
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- Object.entries returns the own string-keyed entries of a Record<K, V>
	return Object.entries(value) as [K, V][];
}

export function typedFromEntries<K extends string, V>(entries: Iterable<readonly [K, V]>): Record<K, V> {
	// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- every key comes from the K-typed entries
	return Object.fromEntries(entries) as Record<K, V>;
}
