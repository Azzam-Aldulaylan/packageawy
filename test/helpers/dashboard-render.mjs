import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { build } from 'esbuild';
import { JSDOM } from 'jsdom';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';

const bundle = await build({ stdin: { contents: "export { App } from './webview/src/App.tsx';", resolveDir: fileURLToPath(new URL('../..', import.meta.url)) },
  bundle: true, write: false, platform: 'node', format: 'cjs', jsx: 'automatic', packages: 'external' });
const module = { exports: {} };
const previousApi = Object.getOwnPropertyDescriptor(globalThis, 'acquireVsCodeApi');
Object.defineProperty(globalThis, 'acquireVsCodeApi', { configurable: true, value: () => ({ postMessage() {} }) });
try {
  vm.runInThisContext(`(function(module, exports, require) { ${bundle.outputFiles[0].text}\n})`)(
    module, module.exports, createRequire(import.meta.url));
} finally {
  if (previousApi) Object.defineProperty(globalThis, 'acquireVsCodeApi', previousApi);
  else delete globalThis.acquireVsCodeApi;
}

export function dashboardRender(t) {
  const dom = new JSDOM('<!doctype html><div id="root"></div>');
  const saved = new Map();
  for (const [key, value] of Object.entries({ window: dom.window, document: dom.window.document,
    HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, IS_REACT_ACT_ENVIRONMENT: true,
    requestAnimationFrame: () => 1, cancelAnimationFrame() {} })) {
    saved.set(key, Object.getOwnPropertyDescriptor(globalThis, key));
    Object.defineProperty(globalThis, key, { value, writable: true, configurable: true });
  }
  const root = createRoot(dom.window.document.querySelector('#root'));
  act(() => root.render(createElement(module.exports.App)));
  t.after(() => {
    act(() => root.unmount()); dom.window.close();
    for (const [key, descriptor] of saved) {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor); else delete globalThis[key];
    }
  });
  return {
    replay(messages) { act(() => { for (const message of messages)
      dom.window.dispatchEvent(new dom.window.MessageEvent('message', { data: message })); }); },
    openUpgradeReview() {
      for (const label of ['Manage', 'Upgrade review']) {
        const button = [...dom.window.document.querySelectorAll('button')].find(node => node.textContent.trim() === label);
        assert.ok(button, `Expected ${label} button`);
        act(() => button.click());
      }
    },
    upgradesDisabled() {
      const buttons = () => [...dom.window.document.querySelectorAll('button')];
      if (!buttons().some(button => button.textContent.trim() === 'Review upgrade')) {
        const manage = buttons().find(button => button.textContent.trim() === 'Manage');
        assert.ok(manage, 'The dashboard must render a dependency');
        act(() => manage.click());
      }
      const button = buttons().find(button => button.textContent.trim() === 'Review upgrade');
      assert.ok(button, 'The dashboard must render its upgrade action');
      return button.disabled;
    },
    controlsDisabled() {
      const buttons = [...dom.window.document.querySelectorAll('button')]
        .filter(button => ['Smart Cleanup', 'Manage dependencies'].includes(button.textContent.trim()));
      assert.equal(buttons.length, 2);
      return buttons.every(button => button.disabled);
    },
    text: () => dom.window.document.body.textContent,
    dialogText: () => dom.window.document.querySelector('[role="dialog"]')?.textContent,
  };
}
