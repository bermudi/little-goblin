import { isObject } from "../narrow.ts";

const PROVIDER_FIELDS = ["providerMetadata", "callProviderMetadata", "resultProviderMetadata"] as const;

function withoutFields<T extends object>(item: T): T {
	if (!PROVIDER_FIELDS.some((field) => field in item)) return item;
	const shown: T & Partial<Record<(typeof PROVIDER_FIELDS)[number], unknown>> = { ...item };
	for (const field of PROVIDER_FIELDS) delete shown[field];
	return shown;
}

export function withoutProviderData<T extends object>(item: T): T {
	const shown = withoutFields(item);
	if (!("citations" in shown) || !Array.isArray(shown.citations)) return shown;
	const citations: unknown[] = shown.citations;
	return {
		...shown,
		citations: citations.map((citation) =>
			isObject(citation) && isObject(citation.source)
				? { ...citation, source: withoutFields(citation.source) }
				: citation,
		),
	};
}

export function metadataWithoutProviderData(metadata: object): object {
	if (!("unlanded" in metadata) || !isObject(metadata.unlanded)) return metadata;
	if (!Array.isArray(metadata.unlanded.reply)) return metadata;
	const reply: unknown[] = metadata.unlanded.reply;
	return {
		...metadata,
		unlanded: {
			...metadata.unlanded,
			reply: reply.map((part) => (isObject(part) ? withoutProviderData(part) : part)),
		},
	};
}
