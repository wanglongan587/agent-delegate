#!/usr/bin/env node
// Ad-hoc CDP probe for the real Tauri WebView2 window (debugging / measurement helper).
// Usage: node scripts/desktop-e2e/probe.mjs --port 9333 "<js expression>"
const args = process.argv.slice(2);
const portIdx = args.indexOf('--port');
const port = portIdx >= 0 ? args[portIdx + 1] : '9333';
const expr = args.filter((a, i) => a !== '--port' && (portIdx < 0 || i !== portIdx + 1)).join(' ');

const list = await (await fetch(`http://127.0.0.1:${port}/json/list`)).json();
const page = list.find((t) => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise((res) => ws.addEventListener('open', res, { once: true }));
const result = await new Promise((resolve, reject) => {
  ws.addEventListener('message', (ev) => {
    const msg = JSON.parse(ev.data);
    if (msg.id === 1) {
      if (msg.result?.exceptionDetails) reject(new Error(JSON.stringify(msg.result.exceptionDetails)));
      else resolve(msg.result?.result?.value);
    }
  });
  ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
});
console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
ws.close();
