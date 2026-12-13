const fs = require('node:fs');
const path = require('node:path');

const names = ['outside-pkg', '@outside/pkg'];

function lockText(manager, manifests, version) {
  if (manager === 'npm') {
    const packages = {};
    for (const [dir, manifest] of manifests) packages[dir] = manifest;
    for (const name of names) packages[`node_modules/${name}`] = { version };
    return `${JSON.stringify({ name: 'outside-root', lockfileVersion: 3, packages }, null, 2)}\n`;
  }
  let text = "lockfileVersion: '9.0'\nsettings:\n  autoInstallPeers: true\nimporters:\n";
  for (const [dir, manifest] of manifests) {
    text += `  '${dir || '.'}':\n`;
    if (!manifest.dependencies) { text += '    dependencies: {}\n'; continue; }
    text += '    dependencies:\n';
    for (const name of names) text += `      '${name}':\n        specifier: '${manifest.dependencies[name]}'\n        version: '${version}'\n`;
  }
  text += 'packages:\n';
  for (const name of names) text += `  '${name}@${version}': {}\n`;
  text += 'snapshots:\n';
  for (const name of names) text += `  '${name}@${version}': {}\n`;
  return text;
}

// Invoked by the fixture toolchain through the real resolver and task adapter.
async function managerMain(manager) {
  const args = process.argv.slice(2);
  if (args.includes('--version')) { console.log(manager === 'npm' ? '10.0.0' : '9.0.0'); return; }
  if (args[0] === 'root') { console.log(process.env.PACKAGEAWY_STUB_MODULES); return; }
  if (args[0] !== 'install') throw new Error(`Unexpected fixture command: ${args.join(' ')}`);
  const fixture = JSON.parse(fs.readFileSync(process.env.PACKAGEAWY_OUTSIDE_FIXTURE, 'utf8'));
  const cwd = fs.realpathSync(process.cwd());
  const live = cwd === fs.realpathSync(fixture.project) || cwd === fs.realpathSync(fixture.workspace);
  if (live && fs.existsSync(fixture.gate)) {
    fs.writeFileSync(fixture.entered, 'install running');
    const deadline = Date.now() + 90_000;
    while (!fs.existsSync(fixture.release)) {
      if (Date.now() >= deadline) throw new Error('Fixture install release timed out');
      await new Promise(resolve => setTimeout(resolve, 25));
    }
  }
  const root = live ? fixture.workspace : process.cwd();
  const manifests = [];
  function visit(dir) {
    const manifest = path.join(dir, 'package.json');
    if (fs.existsSync(manifest)) manifests.push([path.relative(root, dir).split(path.sep).join('/'), JSON.parse(fs.readFileSync(manifest))]);
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && entry.name !== 'node_modules' && !entry.name.startsWith('.')) visit(path.join(dir, entry.name));
    }
  }
  visit(root);
  const member = manifests.find(([, manifest]) => manifest.dependencies?.['outside-pkg']);
  const version = member?.[1].dependencies['outside-pkg'].replace(/^[^0-9]*/, '') ?? '1.0.0';
  fs.writeFileSync(path.join(root, manager === 'npm' ? 'package-lock.json' : 'pnpm-lock.yaml'), lockText(manager, manifests, version));
}

module.exports = { names, lockText, managerMain };
