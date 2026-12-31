# HTML block

## How to get to it

A model-written `html` leaf in an ordinary chat. Use the fake model's
`[tool ui {...}]` marker with one `html` element:

```text
[tool ui {"root":"demo","elements":{"demo":{"type":"html","props":{"title":"HTML block check","html":"<style>body{margin:16px}</style><p id=m>ready</p><button id=b onclick=\"document.getElementById('m').textContent='tapped';this.textContent='Tapped'\">Tap</button><div style=\"height:420px;border:1px solid\">tall</div>"}}}}]
```

## Journey and proof

Start `bun run try html-block` and open the printed URL. Send the message
above in an ordinary chat.

1. The block renders inside the chat: the paragraph says ready, the button
   says Tap, and the tall bordered box is visible.
2. Click Tap: the paragraph changes to tapped and the button changes to
   Tapped.
3. The frame grows past its default height so the whole tall box fits with
   no scrollbar or clipped edge.
4. Start a local listener on a non-loopback address: Firefox sends no
   WebRTC traffic to loopback. Send a block that points at the listener (for
   example with a prerender link or a WebRTC server) and check the listener
   gets nothing in Chromium and in Firefox.
5. Send a block with a web component and a `document.write` table:

   ```text
   [tool ui {"root":"wc","elements":{"wc":{"type":"html","props":{"title":"Web component check","html":"<div id=mount></div><script>class Demo extends HTMLElement{constructor(){super();this.attachShadow({mode:'open'}).innerHTML='<b>web component works</b>'}}customElements.define('x-demo',Demo);mount.append(document.createElement('x-demo'));document.write('<table><tr><td>write</td><td>table</td></tr></table>')</script>"}}}}]
   ```

   The web component shows **web component works** and the table shows
   **write** and **table**.

Open the same instance URL in Firefox and repeat steps 1 to 5. The block
still renders, works and fits its height there.

## Gotchas

- Chromium/WebView before 152 and browsers without `Connection-Allowlist`
  still allow prerender where they support it (design/app.md, Escape hatch).
- Declarative shadow roots do not work inside a block; a nested frame is
  removed (design/app.md, Escape hatch).
