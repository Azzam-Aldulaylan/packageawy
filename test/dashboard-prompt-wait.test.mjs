import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import ts from 'typescript';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { appHarness } from './helpers/app-harness.mjs';
import { requestClock } from './helpers/request-clock.mjs';
import { fakeClock } from './helpers/exact-watch-swap-fixtures.mjs';
import { panel, until, deferred } from './helpers/dashboard-startup.mjs';
import { waitForUser, requestHistory } from '../out/host/requestContext.js';
import { RpcPlatform } from '../out/host/platform/rpc/rpcPlatform.js';
import { RpcWebviewChannel } from '../out/host/platform/rpc/rpcWebviewChannel.js';
import { fakeClient, init } from './helpers/rpc-client.mjs';

// Run the actual VS Code method with only the editor API replaced.
const source = await readFile('src/host/platform/vscode/vsCodePlatform.ts', 'utf8');
const parsed = ts.createSourceFile('platform.ts', source, ts.ScriptTarget.Latest, true);
const declaration = parsed.statements.find(node => ts.isClassDeclaration(node) && node.name?.text === 'VsCodePlatform');
const method = declaration.members.find(node => node.name?.getText(parsed) === 'showQuickPick');
const code = ts.transpileModule(method.getText(parsed).replace('async showQuickPick', 'async function showQuickPick'),
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

for (const host of ['vscode', 'jetbrains']) for (const duration of [30_000, 240_000, 540_000]) {
  test(`${host} refresh waits for a project choice for ${duration / 1000} seconds across hide and show`, async t => {
    const clock = requestClock(), picker = deferred(), opened = deferred(), queued = [], logs = [];
    t.after(() => picker.resolve());
    let receive, allowPick = false;
    const drain = () => { while (receive && queued.length) receive(queued.shift()); };
    const view = appHarness(t, { ...clock.options, postMessage(message) { queued.push(message); queueMicrotask(drain); } });
    const nativePick = async confirm => { if (!allowPick) return undefined; confirm(); opened.resolve(); await picker.promise; return 0; };
    const client = fakeClient({ 'window/showQuickPick': params => nativePick(() => client.emit('window/promptOpened', { promptId: params.promptId })) });
    const platform = new RpcPlatform(client, init());
    const pick = host === 'jetbrains'
      ? platform.showQuickPick.bind(platform)
      : vm.runInNewContext(`${code}\nshowQuickPick`, { waitForUser, toVsCodeToken: () => ({ dispose() {} }),
        vscode: { window: { createQuickPick() {
          let active, accept, hide;
          return { onDidChangeActive(fn) { active = fn; return { dispose() {} }; },
            onDidAccept(fn) { accept = fn; return { dispose() {} }; }, onDidHide(fn) { hide = fn; return { dispose() {} }; },
            show() { nativePick(active).then(index => { this.selectedItems = [this.items[index]]; if (index === undefined) hide(); else accept(); }); },
            dispose() {} };
        } } } });
    const s = await panel(t, { early: false, target: null, projects: ['a', 'b'], clock: fakeClock(),
      configurePlatform(platform) { platform.showQuickPick = pick; platform.log = line => logs.push(line); },
      onMessage: message => view.event(message) });
    for (const name of ['a', 'b']) await writeFile(join(s.root, name, 'package.json'), JSON.stringify({ name }));
    s.gate.resolve(); receive = s.receive;
    if (host === 'jetbrains') {
      const channel = new RpcWebviewChannel({ sendNotification() {} });
      channel.onDidReceiveMessage(s.receive);
      receive = message => channel.receive(message);
    }
    drain();
    await until(() => s.posted.some(m => m.status === 'fatal-error'));
    t.mock.timers.enable({ apis: ['setInterval', 'Date'], now: Date.now() });
    allowPick = true;
    view.elements().find(e => e.props?.tone === 'error').props.action.onClick(); view.render();
    await opened.promise;
    const request = view.sent.findLast(m => m.type === 'refresh');
    assert.ok(request);
    assert.equal(requestHistory.facts(request.request.id, 'read-only', 'blocked').waitingForUser, true);
    // Prompt entry already sent liveness. Advance both clocks with no real sleep.
    const visibility = value => host === 'jetbrains' ? view.event({ type: 'packageawy-visibility', visible: value }) :
      view.visibility(value ? 'visible' : 'hidden');
    visibility(false);
    const advance = ms => { for (let elapsed = 0; elapsed < ms; elapsed += 1000) {
      t.mock.timers.tick(1000); clock.advance(1000); view.render();
    } };
    advance(duration / 2);
    visibility(true); view.render();
    await until(() => s.posted.some(m => m.status === 'operation-status' && m.operationId === request.request.id));
    const status = s.posted.findLast(m => m.status === 'operation-status' && m.operationId === request.request.id);
    assert.equal(status.outcome, 'running'); assert.equal(status.waitingForUser, true);
    assert.equal(view.find('ReadRequestNotice'), undefined);
    advance(duration / 2);
    assert.equal(view.find('ReadRequestNotice'), undefined);
    picker.resolve();
    await until(() => view.find('Dashboard'));
    await until(() => requestHistory.facts(request.request.id, 'read-only', 'blocked').outcome === 'answered');
    advance(45_000);
    assert.equal(view.find('ReadRequestNotice'), undefined);
    assert.ok(s.snapshots().some(m => m.delivery?.context?.id === request.request.id));
    assert.ok(logs.some(line => line.includes('wait-enter reason=picker')));
    assert.ok(logs.some(line => line.includes('wait-leave reason=picker')));
    assert.equal(view.sent.filter(m => m.type === 'refresh').length, 1);
    assert.equal(view.sent.some(m => m.type.startsWith('cancel-')), false);
  });
}
