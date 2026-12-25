// Studio browser lane — managed headless browser pages for capture sources.
// One browser process per engine; pages are opened/closed per recording.
// Reuses the skydive CDP substrate — no new protocol code.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { CdpClient, locateBrowser, pickLoopbackPort, sleep } from '../skydive/cdp.js';

export class StudioBrowserManager {
  constructor({ browserPath = null } = {}) {
    this.browserPath = browserPath || locateBrowser();
    this.proc = null;
    this.debugPort = null;
    this.profileDir = null;
    this.pages = new Set();
  }

  available() {
    return Boolean(this.browserPath);
  }

  async #ensureBrowser() {
    if (this.proc && this.debugPort) return;
    if (!this.browserPath) throw new Error('no Chromium-family browser found — browser capture sources need Edge or Chrome');
    this.debugPort = await pickLoopbackPort();
    this.profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'uas-studio-browser-'));
    this.proc = spawn(this.browserPath, [
      '--headless=new', `--remote-debugging-port=${this.debugPort}`, '--disable-gpu',
      '--no-first-run', '--no-default-browser-check', '--disable-background-networking',
      '--mute-audio', '--autoplay-policy=no-user-gesture-required',
      `--user-data-dir=${this.profileDir}`, 'about:blank',
    ], { stdio: 'ignore' });
    this.proc.on('exit', () => { this.proc = null; });
    let up = false;
    for (let i = 0; i < 50 && !up; i++) {
      try { await fetch(`http://127.0.0.1:${this.debugPort}/json/version`); up = true; } catch { await sleep(200); }
    }
    if (!up) throw new Error('studio browser did not open its debugging port');
  }

  /**
   * Open a capture page at url with exact viewport dimensions.
   * Returns { cdp, close } — the caller owns screencast lifecycle.
   */
  async openPage(url, { width = 1280, height = 720 } = {}) {
    await this.#ensureBrowser();
    const target = await (await fetch(`http://127.0.0.1:${this.debugPort}/json/new?${encodeURIComponent(url)}`, { method: 'PUT' })).json();
    if (!target?.webSocketDebuggerUrl) throw new Error('studio browser did not create a capture target');
    const cdp = new CdpClient(target.webSocketDebuggerUrl, { timeoutMs: 12000 });
    await cdp.ready();
    await cdp.send('Page.enable', {}, { timeoutMs: 8000 });
    await cdp.send('Runtime.enable', {}, { timeoutMs: 8000 });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, { timeoutMs: 8000 }).catch(() => {});
    // Wait for a real load state before screencast starts — blank-page recordings are dishonest output.
    for (let i = 0; i < 30; i++) {
      const ready = await cdp.send('Runtime.evaluate', { expression: 'document.readyState', returnByValue: true }, { timeoutMs: 4000 })
        .then((r) => r.result?.value).catch(() => null);
      if (ready === 'complete' || ready === 'interactive') break;
      await sleep(200);
    }
    const manager = this;
    const page = {
      cdp,
      targetId: target.id,
      async close() {
        manager.pages.delete(page);
        try { cdp.close(); } catch { /* ignore */ }
        try { await fetch(`http://127.0.0.1:${manager.debugPort}/json/close/${target.id}`); } catch { /* ignore */ }
      },
    };
    this.pages.add(page);
    return page;
  }

  async shutdown() {
    for (const page of [...this.pages]) await page.close().catch(() => {});
    if (this.proc) {
      try { this.proc.kill(); } catch { /* ignore */ }
      this.proc = null;
    }
    if (this.profileDir) {
      // Windows file locks release asynchronously after browser death — best-effort hygiene only.
      for (let i = 0; i < 5; i++) {
        try { fs.rmSync(this.profileDir, { recursive: true, force: true }); break; } catch { await sleep(400); }
      }
      this.profileDir = null;
    }
  }
}
