// Only drive a fresh WebView2 profile on the disposable Windows VM.
const { chromium } = require('playwright-core');
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');

const fixture = `[General]
dns-server = system
[Proxy Group]
DemoExit = select,DIRECT,REJECT
[Rule]
DOMAIN,media.example.invalid,DemoExit
DOMAIN,ads.example.invalid,REJECT
FINAL,DIRECT`;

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

async function run() {
  assert.equal(process.env.RUNNER_ENVIRONMENT, 'github-hosted');
  fs.mkdirSync('smoke-shots', { recursive: true });
  let browser;
  for (let i = 0; i < 60 && !browser; ++i) {
    await sleep(500);
    browser = await chromium.connectOverCDP('http://127.0.0.1:19295', { timeout: 3000 }).catch(error => {
      if (i === 59) console.error(error.message.split('\n')[0]);
      return null;
    });
  }
  assert(browser, 'Unable to attach to WebView2');
  const context = browser.contexts()[0];
  const page = context.pages()[0] || await context.waitForEvent('page');
  const errors = [];
  page.on('pageerror', e => errors.push(e.name));
  page.on('crash', () => errors.push('crash'));
  const click = name => page.getByRole('button', { name, exact: true }).click();
  const shot = async name => {
    await page.screenshot({ path: 'smoke-shots/' + name + '.png', animations: 'disabled' });
    console.log('Rendered', name);
  };
  try {
    await page.getByRole('button', { name: /^导入配置/ }).first().click();
    await click('粘贴文本');
    await page.locator('textarea').fill(fixture);
    await click('识别并导入');
    const confirm = page.getByText('导入并开始编辑', { exact: true });
    const routes = page.getByRole('tab', { name: '分流' });
    await confirm.or(routes).first().waitFor();
    if (await confirm.isVisible()) await confirm.click();
    await routes.click();
    await page.getByText('media.example.invalid', { exact: false }).first().waitFor();
    await shot('01-routes');
    await page.getByRole('tab', { name: '拓扑' }).click();
    await page.locator('.react-flow__node').filter({ hasText: 'DemoExit' }).first().waitFor();
    await page.locator('.react-flow__edge').first().waitFor();
    await shot('02-topology');
    await click('命令面板');
    await page.getByRole('combobox').fill('Agent 接入');
    await page.getByRole('option', { name: 'Agent 接入' }).click();
    const access = page.getByRole('switch', { name: '允许 Agent 访问当前项目' });
    await access.check();
    await page.getByText(/运行中 · /).waitFor();
    await checkMcp();
    await access.uncheck();
    await page.getByRole('dialog', { name: 'Agent 接入' }).getByLabel('关闭').click();
    await click('导出');
    await page.getByLabel('关闭导出对话框').waitFor();
    await shot('03-export');
    assert.deepEqual(errors, []);
  } finally {
    await browser.close();
  }
}
run().catch(error => { console.error(error); process.exitCode = 1; });
