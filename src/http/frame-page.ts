import { FRAME_PATH, FRAME_POLICY, FRAME_TAB_PATH } from "../frame-policy.ts";

export { FRAME_PATH, FRAME_TAB_PATH };

const HTML = `<!doctype html><meta charset="utf-8"><style>:root{color-scheme:light dark}</style><script>addEventListener("message",function(e){if(e.source!==parent||typeof e.data?.goblinDocument!=="string")return;document.open();document.write(e.data.goblinDocument);document.close()});parent.postMessage({goblinFrame:"ready"},"*")</script>`;

const TAB_HTML = `<!doctype html><meta charset="utf-8"><style>html,body{margin:0;height:100%;background:#fff}iframe{display:block;border:0;width:100%;height:100%}</style><body><script>(function(){var text=null,ready=false,f=null;function unavailable(){text=null;document.body.textContent="This page is no longer available. Open it again from Goblin."}function send(){if(text===null||!f||!f.contentWindow)return;f.contentWindow.postMessage({goblinDocument:text},"*")}addEventListener("message",function(e){if(!f||e.source!==f.contentWindow)return;if(!e.data||e.data.goblinFrame!=="ready")return;ready=true;send()});var src=location.hash.slice(1);if(!src.startsWith("blob:"+location.origin+"/")){unavailable();return}f=document.createElement("iframe");f.setAttribute("sandbox","allow-scripts");f.setAttribute("src","${FRAME_PATH}");document.body.appendChild(f);fetch(src).then(function(r){if(!r.ok)throw new Error("fetch failed");return r.json()}).then(function(j){if(!j||typeof j.title!=="string"||typeof j.document!=="string")throw new Error("bad document");document.title=j.title;text=j.document;if(ready)send()}).catch(unavailable)})()</script>`;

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

export function frameTabPage(): Response {
	return new Response(TAB_HTML, {
		headers: {
			"content-type": "text/html; charset=utf-8",
			"content-security-policy":
				"default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src blob:; frame-src 'self'; base-uri 'none'; frame-ancestors 'none'",
			"cache-control": "no-store",
			"x-content-type-options": "nosniff",
		},
	});
}
