// `react-dom` and `react-dom/client` for every bundle but the kernel (see react-shim.js).
// The kernel registers both modules' exports together as the 'ReactDOM' service.
const ReactDOM = typeof window !== 'undefined' && window.platform && window.platform.getService('ReactDOM');
if (!ReactDOM) throw new Error('ReactDOM comes from the kernel: load this bundle through src/remote.ts');
module.exports = ReactDOM;
