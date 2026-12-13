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
export function withoutReasoningCipher(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map((v: unknown): unknown => withoutReasoningCipher(v));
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
		return out;
	}
	return value;
}
