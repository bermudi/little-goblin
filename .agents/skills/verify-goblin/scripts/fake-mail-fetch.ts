const address = process.env.GOBLIN_VERIFY_MAIL_ORIGIN;
if (
	process.env.GOBLIN_VERIFY_INSTANCE === undefined ||
	address === undefined ||
	!/^http:\/\/127\.0\.0\.1:\d+$/.test(address)
) throw new Error("the mail fixture requires an isolated verify-goblin instance");

const original = globalThis.fetch;
globalThis.fetch = Object.assign(async function fetch(
	input: Parameters<typeof original>[0],
	init?: Parameters<typeof original>[1],
): Promise<Response> {
	const url = new URL(input instanceof Request ? input.url : String(input));
	if (url.href === "https://oauth2.googleapis.com/token" ||
		url.href === "https://gmailmcp.googleapis.com/mcp/v1") {
		return original(new Request(`${address}${url.pathname}`, new Request(input, init)));
	}
	if (url.hostname.endsWith(".googleapis.com"))
		throw new Error("a Google API is not available in the mail fixture");
	return original(input, init);
}, { preconnect: original.preconnect });
