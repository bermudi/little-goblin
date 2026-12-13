import { isObject } from "../../narrow.ts";
// The one owner of the codex replay-state shape: provider ciphertext
// lives under a `codex` key as reasoningEncryptedContent (part
// providerMetadata, tool callProviderMetadata/resultProviderMetadata,
// prompt providerOptions — same shape on both sides of the SDK
// boundary). Anything that must measure or bound serialized bulk without
// counting opaque state strips through here so the exclusion stays one
// rule everywhere.

// Deep, non-mutating walk: every object under a `codex` key loses its
// reasoningEncryptedContent member; all other values pass through
// structurally identical. Safe on the parsed-JSON shapes the callers
// hold (messages, parts, journaled checkpoints).
export function withoutReasoningCipher<T>(value: T): T {
	if (Array.isArray(value)) {
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- walk rebuilds every element with the same shape T promises
		return value.map((v: unknown): unknown => withoutReasoningCipher(v)) as T;
	}
	if (isObject(value)) {
		const out: Record<string, unknown> = {};
		for (const [key, v] of Object.entries(value)) {
			if (key === "codex" && isObject(v)) {
				const codex = { ...v };
				delete codex.reasoningEncryptedContent;
				for (const ck of Object.keys(codex)) {
					codex[ck] = withoutReasoningCipher(codex[ck]);
				}
				out[key] = codex;
				continue;
			}
			out[key] = withoutReasoningCipher(v);
		}
		// oxlint-disable-next-line typescript/no-unsafe-type-assertion -- walk rebuilds every member with the same shape T promises
		return out as T;
	}
	return value;
}
