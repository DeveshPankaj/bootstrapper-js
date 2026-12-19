// `react` for every bundle but the kernel (webpack.config.js aliases it here). The kernel
// (src/remote.ts) registers its one copy as the 'React' service before it loads any bundle,
// so the shell, the compiled apps and the vfs apps all share one React (or Preact).
const React = typeof window !== 'undefined' && window.platform && window.platform.getService('React');
if (!React) throw new Error('React comes from the kernel: load this bundle through src/remote.ts');
module.exports = React;
