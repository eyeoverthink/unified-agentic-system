// Computer Use Agent (CUA) clean-room action protocol + loopback virtual desktop state.
// Supports: click, double_click, move, type, key, scroll, screenshot,
// clipboard_get, clipboard_set, list_capture_sources, capture_screen.
import { newId, nowIso, sha256 } from '../core/util.js';

// Valid 1x1 PNG framebuffer placeholder for deterministic offline verification
const VIRTUAL_PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

export const CUA_ACTIONS = Object.freeze([
  'click',
  'double_click',
  'move',
  'type',
  'key',
  'scroll',
  'screenshot',
  'clipboard_get',
  'clipboard_set',
]);

export class ComputerUse {
  constructor({ driver = 'loopback', ledger = null, bus = null } = {}) {
    this.driver = driver;
    this.ledger = ledger;
    this.bus = bus;
    this.state = {
      width: 1920,
      height: 1080,
      cursor: { x: 0, y: 0 },
      clipboard: '',
      typedText: '',
      scrollOffset: { dx: 0, dy: 0 },
      lastKey: null,
      activeSource: 'screen:0',
    };
    this.sources = [
      { id: 'screen:0', name: 'Primary Display', kind: 'screen', width: 1920, height: 1080 },
      { id: 'window:uas', name: 'Unified Agentic System', kind: 'window', width: 1280, height: 800 },
    ];
    this.actionLog = [];
  }

  listCaptureSources() {
    return [...this.sources];
  }

  captureScreen({ sourceId = 'screen:0' } = {}) {
    const src = this.sources.find((s) => s.id === sourceId) || this.sources[0];
    this.state.activeSource = src.id;
    const buf = Buffer.from(VIRTUAL_PNG_B64, 'base64');
    return {
      id: newId('cap'),
      driver: this.driver,
      sourceId: src.id,
      width: src.width,
      height: src.height,
      mimeType: 'image/png',
      dataBase64: VIRTUAL_PNG_B64,
      sha256: sha256(buf),
      ts: nowIso(),
    };
  }

  act(action = {}) {
    const kind = String(action.action || action.type || '').toLowerCase();
    if (!CUA_ACTIONS.includes(kind)) {
      throw new Error(`Unsupported CUA action "${kind}". Supported: ${CUA_ACTIONS.join(', ')}`);
    }

    let result = { ok: true, action: kind, driver: this.driver };
    switch (kind) {
      case 'move':
      case 'click':
      case 'double_click': {
        const x = Math.max(0, Math.min(this.state.width, Number(action.x ?? this.state.cursor.x)));
        const y = Math.max(0, Math.min(this.state.height, Number(action.y ?? this.state.cursor.y)));
        this.state.cursor = { x, y };
        result.cursor = { ...this.state.cursor };
        result.button = action.button || 'left';
        break;
      }
      case 'type': {
        const text = String(action.text ?? '');
        this.state.typedText += text;
        result.typedLength = text.length;
        break;
      }
      case 'key': {
        this.state.lastKey = String(action.key || action.keys || '');
        result.key = this.state.lastKey;
        break;
      }
      case 'scroll': {
        const dx = Number(action.dx ?? 0);
        const dy = Number(action.dy ?? 0);
        this.state.scrollOffset = {
          dx: this.state.scrollOffset.dx + dx,
          dy: this.state.scrollOffset.dy + dy,
        };
        result.scrollOffset = { ...this.state.scrollOffset };
        break;
      }
      case 'screenshot': {
        result.capture = this.captureScreen({ sourceId: action.sourceId || this.state.activeSource });
        break;
      }
      case 'clipboard_get': {
        result.clipboard = this.state.clipboard;
        break;
      }
      case 'clipboard_set': {
        this.state.clipboard = String(action.text ?? '');
        result.clipboardLength = this.state.clipboard.length;
        break;
      }
    }

    const entry = { id: newId('cua'), ...result, ts: nowIso() };
    this.actionLog.push(entry);
    if (this.actionLog.length > 500) this.actionLog.shift();
    this.ledger?.append('cua.act', { action: kind, driver: this.driver }, 'cua');
    this.bus?.publish('cua.action', entry);
    return { ...result, state: structuredClone(this.state) };
  }
}
