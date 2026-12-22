const PROVIDER_FIELDS = ["providerMetadata", "callProviderMetadata", "resultProviderMetadata"] as const;

export function withoutProviderData<T extends object>(item: T): T {
	if (!PROVIDER_FIELDS.some((field) => field in item)) return item;
	const shown: T & Partial<Record<(typeof PROVIDER_FIELDS)[number], unknown>> = { ...item };
	for (const field of PROVIDER_FIELDS) delete shown[field];
	return shown;
}
