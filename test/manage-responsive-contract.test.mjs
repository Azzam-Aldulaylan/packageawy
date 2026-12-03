import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import assert from 'node:assert/strict';

const component = readFileSync(
  join(process.cwd(), 'webview/src/components/ManageDependencyModal.tsx'),
  'utf8'
);
const css = readFileSync(join(process.cwd(), 'webview/src/styles.css'), 'utf8');
const responsiveCss = css.slice(css.indexOf('/* -------------------------------------- Manage dependency responsive pass */'));

test('Manage dependency uses a dedicated narrow overlay without changing other modal shells', () => {
  assert.match(component, /className="modal-overlay modal-overlay--manage"/);
  assert.match(responsiveCss, /@media \(max-width: 38rem\)/);
  assert.match(responsiveCss, /\.modal-overlay--manage\s*\{[^}]*padding:\s*0/s);
  assert.match(
    responsiveCss,
    /\.modal-overlay--manage \.manage-modal\s*\{[^}]*height:\s*100dvh[^}]*max-height:\s*100dvh[^}]*border-radius:\s*0/s
  );
});

test('all five Manage tabs keep the shared wide rail and collapse below it', () => {
  for (const selector of ['overview-panel', 'vuln-tab', 'usage-tab', 'upgrade-tab', 'removal-tab']) {
    assert.match(css, new RegExp(`@media \\(min-width: 64rem\\)[\\s\\S]*?\\.${selector}\\s*\\{`));
  }
  assert.match(responsiveCss, /@media \(max-width: 63\.99rem\)/);
  assert.match(responsiveCss, /\.overview-panel__summary,[\s\S]*\.removal-tab__details\s*\{[^}]*width:\s*100%/);
});

test('Manage tabs expose complete relationships and keyboard navigation', () => {
  assert.match(component, /id=\{`manage-tab-\$\{id\}`\}/);
  assert.match(component, /aria-controls="manage-panel"/);
  assert.match(component, /tabIndex=\{active \? 0 : -1\}/);
  assert.match(component, /id="manage-panel"/);
  assert.match(component, /aria-labelledby=\{`manage-tab-\$\{activeTab\}`\}/);
  for (const key of ['ArrowLeft', 'ArrowRight', 'Home', 'End']) assert.match(component, new RegExp(`'${key}'`));
  assert.match(component, /focus\(\{ preventScroll: true \}\)/);
  assert.doesNotMatch(component, /scrollIntoView/);
});

test('Manage navigation never shrinks or scrolls with long tab content', () => {
  const tabs = css.match(/^\.manage-tabs\s*\{([^}]+)\}/m)?.[1] ?? '';
  assert.match(tabs, /display:\s*grid/);
  assert.match(tabs, /grid-template-columns:\s*repeat\(5, minmax\(0, 1fr\)\)/);
  assert.match(tabs, /grid-auto-rows:\s*1fr/);
  assert.match(tabs, /flex:\s*0 0 auto/);
  assert.doesNotMatch(tabs, /overflow/);
  assert.match(responsiveCss, /grid-template-columns:\s*repeat\(3, minmax\(0, 1fr\)\)/);
  assert.match(responsiveCss, /grid-template-columns:\s*repeat\(2, minmax\(0, 1fr\)\)/);
  assert.match(css, /\.manage-modal__body\s*\{[^}]*scrollbar-gutter:\s*stable/s);
});

test('initial focus falls back to the selected tab when Close is disabled', () => {
  assert.match(component, /!closeButton\.disabled/);
  assert.match(component, /querySelector<HTMLButtonElement>\('\[role="tab"\]\[aria-selected="true"\]'\)/);
  assert.match(component, /else dialogRef\.current\?\.focus\(\)/);
});

test('narrow content wraps while horizontal scrolling stays intentionally local', () => {
  assert.match(responsiveCss, /\.manage-action-card__versions,[\s\S]*\.verification-steps__item\s*\{[^}]*flex-wrap:\s*wrap/s);
  assert.match(responsiveCss, /\.security-outcome\s*\{[^}]*flex-direction:\s*column/s);
  assert.match(responsiveCss, /@media \(max-width: 26rem\)/);
  // Scoped buttons may add local emphasis without changing global variants.
  assert.doesNotMatch(responsiveCss, /^\.button--(?:primary|caution|danger|secondary|subtle)\s*\{/m);
});

test('Manage body notes stay at the bottom after content in both scrolling modes', () => {
  const body = css.match(/^\.manage-modal__body\s*\{([^}]+)\}/m)?.[1] ?? '';
  assert.match(body, /display:\s*flex/);
  assert.match(body, /flex-direction:\s*column/);
  const content = css.match(/^\.manage-modal__content\s*\{([^}]+)\}/m)?.[1] ?? '';
  assert.match(content, /display:\s*flow-root/);
  assert.match(content, /flex:\s*0 0 auto/);
  assert.match(component, /<div className="manage-modal__content">\s*<DependencyChangeStatus \/>\s*\{content\}\s*<\/div>/);
  const note = css.match(/^\.manage-modal__body > \.manage-modal__footer-notes\s*\{([^}]+)\}/m)?.[1] ?? '';
  assert.match(note, /flex:\s*0 0 auto/);
  assert.match(note, /margin-top:\s*auto/);
  assert.match(note, /padding-top:\s*0\.75rem/);
  assert.doesNotMatch(note, /position:|flex:\s*1/);
  assert.match(component, /\{content\}\s*<\/div>\s*\{showUpgradeIdleNote[\s\S]*?<div className="manage-modal__footer-notes">[\s\S]*?\{footerNote\}[\s\S]*?<DialogFooter/);
  assert.doesNotMatch(css, /^\.manage-modal__body > \.manage-modal__footer-note\s*\{/m);
  const constrained = responsiveCss.slice(responsiveCss.lastIndexOf('@media (max-height: 24rem) {'));
  assert.match(constrained, /\.manage-modal__scroll\s*\{[^}]*display:\s*flex[^}]*flex-direction:\s*column[^}]*overflow-y:\s*auto/s);
  assert.match(constrained, /\.manage-modal__scroll \.manage-modal__body\s*\{[^}]*flex:\s*1 0 auto[^}]*overflow:\s*visible/s);
});

test('Manage idle and safety notes use matching decorative icon sizes without changing wording', () => {
  assert.match(component, /<IconInfo className="manage-modal__footer-note-icon" aria-hidden="true" \/>\s*Checks registry and security information and may run npm or pnpm in a temporary folder\. Your project files are unchanged\./);
  assert.match(component, /<IconShield className="manage-modal__footer-note-icon" aria-hidden="true" \/>\s*\{footerNote\}/);
  const icon = css.match(/^\.manage-modal__footer-note-icon\s*\{([^}]+)\}/m)?.[1] ?? '';
  assert.match(icon, /flex-shrink:\s*0/);
  assert.match(icon, /width:\s*0\.95em/);
  assert.match(icon, /height:\s*0\.95em/);
});
