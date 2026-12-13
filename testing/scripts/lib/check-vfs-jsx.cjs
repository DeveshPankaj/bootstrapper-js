// Compile-checks vfs app sources the way the kernel's execString does (Babel standalone,
// env + react + typescript presets). Usage: node testing/scripts/lib/check-vfs-jsx.cjs <file>...
const fs = require('fs');
const path = require('path');
const Babel = require(path.join(__dirname, '../../../src/shared/babel.js'));
let failed = 0;
for (const file of process.argv.slice(2)) {
  try {
    Babel.transform(fs.readFileSync(file, 'utf8'), { presets: ['env', 'react', 'typescript'], filename: 'x.tsx' });
    console.log(`ok    ${file}`);
  } catch (e) {
    failed++;
    console.log(`FAIL  ${file}\n${e.message}`);
  }
}
process.exit(failed ? 1 : 0);
