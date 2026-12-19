const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
async function checkMcp() {
  const { port, token } = JSON.parse(fs.readFileSync(path.join(process.env.APPDATA, 'com.rocketstudio.app', 'mcp.json')));
  let id = 0;
  async function rpc(method, params) {
    const response = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST', signal: AbortSignal.timeout(15000),
      headers: { Authorization: 'Bearer ' + token, Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }),
    });
    assert(response.ok, method + ' HTTP ' + response.status);
    const { result } = await response.json();
    assert(result && !result.isError, method + ' ' + (params.name || ''));
    return result;
  }
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } });
  async function tool(name, args = {}) {
    const result = await rpc('tools/call', { name, arguments: args });
    return JSON.parse(result.content[0].text);
  }
  await tool('get_overview');
  for (const [host, expected] of [['media', /DemoExit/], ['ads', /REJECT|拦截/]]) {
    const result = await tool('explain', { query: host + '.example.invalid', downloadMissing: false });
    assert(result.matched);
    assert.match(result.exit, expected);
    console.log('MCP routing OK', host);
  }
  const { text } = await tool('export_config', { target: 'mihomo' });
  assert.match(text, /DOMAIN,media\.example\.invalid,DemoExit/);
  assert.match(text, /DOMAIN,ads\.example\.invalid,REJECT/);
  fs.writeFileSync(path.join(process.env.RUNNER_TEMP, 'smoke.yaml'), text);
}

assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
checkMcp().catch(error => { console.error(error); process.exitCode = 1; });
