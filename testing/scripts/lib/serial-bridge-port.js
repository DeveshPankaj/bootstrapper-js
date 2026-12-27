// Init script for browser tests on a real board: navigator.serial with one port, relayed by the
// test script to testing/scripts/lib/serial-bridge.py (pyserial), which owns the real port.
// Playwright can't drive Chrome's Web Serial chooser, so this stands in for it.
//   - The test exposes window.__serialBridge(msg) → Promise (rejects with the bridge's error),
//     and pushes what the board sends with window.__bridgeSerial.push(base64), plus
//     window.__bridgeSerial.lost() / .back() when the port vanishes and returns.
//   - getInfo() reports Espressif's USB-Serial/JTAG (303a:1001), the ESP32-C3's own USB port;
//     override with window.__bridgeSerial.info before choosing.
// Used by testing/scripts/test-esp-workbench-hw.mjs.
(() => {
  if (window.top !== window) return; // execString apps use the desktop's navigator
  const b64e = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
  const b64d = (s) => { const t = atob(s), u = new Uint8Array(t.length); for (let i = 0; i < t.length; i++) u[i] = t.charCodeAt(i); return u; };
  const call = (msg) => window.__serialBridge(msg);
  const lostError = () => new DOMException('The device has been lost.', 'NetworkError');

  class BridgePort extends EventTarget {
    constructor() { super(); this.isOpen = false; this._readable = null; this._writable = null; this.ctrl = null; this.pending = []; this.lostNow = false; }
    getInfo() { return { ...bs.info }; }
    async open({ baudRate }) {
      if (this.lostNow) throw lostError();
      if (this.isOpen) throw new DOMException('The port is already open.', 'InvalidStateError');
      await call({ op: 'open', baud: baudRate });
      this.isOpen = true; this.baud = baudRate;
    }
    get readable() {
      if (!this.isOpen || this.lostNow) return null;
      if (!this._readable) {
        this._readable = new ReadableStream({
          start: (c) => { this.ctrl = c; for (const b of this.pending.splice(0)) c.enqueue(b); },
          cancel: () => { this.ctrl = null; this._readable = null; },
        });
      }
      return this._readable;
    }
    get writable() {
      if (!this.isOpen || this.lostNow) return null;
      if (!this._writable) this._writable = new WritableStream({ write: async (chunk) => { const u = new Uint8Array(chunk); await call({ op: 'write', b64: b64e(u) }); bs.tx += u.length; } });
      return this._writable;
    }
    async setSignals(s) {
      if (!this.isOpen) throw new DOMException('The port is closed.', 'InvalidStateError');
      const m = { op: 'signals' };
      if (s.dataTerminalReady !== undefined) m.dtr = !!s.dataTerminalReady;
      if (s.requestToSend !== undefined) m.rts = !!s.requestToSend;
      await call(m);
    }
    async getSignals() { return { dataCarrierDetect: false, clearToSend: false, ringIndicator: false, dataSetReady: false }; }
    async close() {
      if (!this.isOpen) return;
      try { if (this.ctrl) this.ctrl.close(); } catch (_) { /* cancelled */ }
      this.ctrl = null; this._readable = null; this._writable = null; this.isOpen = false; this.pending = [];
      await call({ op: 'close' }).catch(() => {});
    }
    push(bytes) {
      bs.rx += bytes.length;
      if (!this.isOpen) { bs.dropped += bytes.length; return; }
      if (this.ctrl) { try { this.ctrl.enqueue(bytes); return; } catch (_) { /* closing */ } }
      this.pending.push(bytes);
    }
    lose() {
      this.lostNow = true;
      try { if (this.ctrl) this.ctrl.error(lostError()); } catch (_) { /* gone */ }
      this.ctrl = null; this._readable = null; this._writable = null;
    }
  }

  const port = new BridgePort();
  const listeners = { connect: new Set(), disconnect: new Set() };
  const fire = (type) => { const e = { type, target: port, port }; for (const f of listeners[type]) f(e); };
  const bs = {
    info: { usbVendorId: 0x303a, usbProductId: 0x1001 },
    port,
    log: [],
    rx: 0, // bytes the bridge delivered
    tx: 0, // bytes written through it
    dropped: 0, // delivered while the port was closed
    push(b64) { port.push(b64d(b64)); },
    lost() { bs.log.push('lost'); port.lose(); port.isOpen = false; fire('disconnect'); },
    back() { bs.log.push('back'); port.lostNow = false; fire('connect'); },
  };
  window.__bridgeSerial = bs;
  const serial = {
    async requestPort() { return port; },
    async getPorts() { return port.lostNow ? [] : [port]; },
    addEventListener(type, f) { if (listeners[type]) listeners[type].add(f); },
    removeEventListener(type, f) { if (listeners[type]) listeners[type].delete(f); },
  };
  try { Object.defineProperty(Navigator.prototype, 'serial', { configurable: true, get: () => serial }); } catch (_) { Object.defineProperty(navigator, 'serial', { configurable: true, value: serial }); }
})();
