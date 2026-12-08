import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import ts from 'typescript';
import { appHarness } from './helpers/app-harness.mjs';
import { requestClock } from './helpers/request-clock.mjs';

// Execute the adapter's actual function with fake VS Code events and transport.
test('VS Code reports initial and changed panel visibility independently of editor focus', async () => {
  const source = await readFile('src/host/platform/vscode/dashboardWebview.ts', 'utf8');
  const parsed = ts.createSourceFile('adapter.ts', source, ts.ScriptTarget.Latest, true);
  const fn = parsed.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'createChannel');
  const code = ts.transpileModule(fn.getText(parsed).replace('export ', ''), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  let change, receive, disposed;
  const posted = [], incoming = [], subscriptions = [];
  const panel = { visible: false,
    webview: { postMessage: message => { posted.push(message); return Promise.resolve(true); }, onDidReceiveMessage: handler => { receive = handler; } },
    onDidChangeViewState(handler, _this, list) { change = handler; assert.equal(list, subscriptions); },
    onDidDispose: handler => { disposed = handler; }, reveal() {},
  };
  const channel = vm.runInNewContext(`${code}\ncreateChannel`, {})(panel, { subscriptions });
  channel.onDidReceiveMessage(message => incoming.push(message)); channel.onDidDispose(() => {});
  receive({ type: 'ready' }); assert.equal(incoming.length, 1); assert.equal(posted.at(-1).visible, false);
  panel.visible = true; change({ webviewPanel: panel }); assert.equal(posted.at(-1).visible, true);
  panel.visible = false; change({ webviewPanel: panel }); assert.equal(posted.at(-1).visible, false);
  assert.equal(posted.every(message => message.type === 'packageawy-visibility'), true); assert.ok(disposed);
});

test('JetBrains forwards Swing showing changes and resends visibility at page load and ready', async t => {
  const source = await readFile('jetbrains/src/main/kotlin/io/github/azzamaldulaylan/packageawy/webview/WebviewPanel.kt', 'utf8');
  assert.match(source, /component\.addHierarchyListener[\s\S]*HierarchyEvent\.SHOWING_CHANGED[\s\S]*postVisibility\(\)/);
  assert.match(source, /addProperty\("visible", component\.isShowing\)/);
  assert.match(source, /postVisibility\(\)\s+onLoaded\(\)/);
  assert.match(source, /"ready"\) postVisibility\(\)/);
  const html = await readFile('jetbrains/src/main/kotlin/io/github/azzamaldulaylan/packageawy/webview/WebviewHtml.kt', 'utf8');
  const receiver = html.match(/window\.__packageawyReceive = function \(message\) \{[\s\S]*?\n  \};/)?.[0]; assert.ok(receiver);
  const clock = requestClock(), view = appHarness(t, clock.options);
  const window = { dispatchEvent(event) { view.event(event.data, { origin: event.origin, source: event.source }); } };
  vm.runInNewContext(receiver, { window, MessageEvent });
  window.__packageawyReceive({ type: 'packageawy-visibility', visible: false });
  clock.advance(120_000); view.render(); assert.equal(view.find('ReadRequestNotice'), undefined);
  window.__packageawyReceive({ type: 'packageawy-visibility', visible: true });
  await Promise.resolve();
  assert.equal(view.sent.filter(message => message.type === 'query-operation-status').length, 1);
  clock.advance(15_000); view.render(); assert.ok(view.find('ReadRequestNotice'));
  assert.equal(view.sent.some(message => message.type === 'unhandled-host-message'), false);
});
