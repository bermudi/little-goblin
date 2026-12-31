import { FRAME_PATH, FRAME_POLICY } from "../frame-policy.ts";

export { FRAME_PATH };

const HTML = `<!doctype html><meta charset="utf-8"><style>:root{color-scheme:light dark}</style><script>addEventListener("message",function(e){if(e.source!==parent||typeof e.data?.goblinDocument!=="string")return;document.open();document.write(e.data.goblinDocument);document.close()});parent.postMessage({goblinFrame:"ready"},"*")</script>`;

export function framePage(): Response {
	return new Response(HTML, {
		headers: {
			"content-type": "text/html; charset=utf-8",
			"content-security-policy": `${FRAME_POLICY}; sandbox allow-scripts`,
			"connection-allowlist": "(response-origin)",
			"x-dns-prefetch-control": "off",
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
		},
	});
}
