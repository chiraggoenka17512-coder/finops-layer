export class WsClient {
  constructor(baseUrl, wsPath, apiClient = null) {
    const wsBase = baseUrl.replace(/^http:/i, "ws:").replace(/^https:/i, "wss:").replace(/\/+$/, "");
    this.url = `${wsBase}${wsPath.startsWith("/") ? "" : "/"}${wsPath}`;
    const cookieHeader = apiClient ? apiClient.cookieHeader() : "";
    this.queue = [];
    this.waiters = [];
    this.opened = false;
    this.closed = false;
    this.errors = [];
    this.closeInfo = null;

    const options = cookieHeader ? { headers: { Cookie: cookieHeader } } : undefined;
    this.ws = new WebSocket(this.url, options);

    this.ws.addEventListener("open", () => {
      this.opened = true;
      this._notifyWaiters();
    });

    this.ws.addEventListener("message", (evt) => {
      const raw = typeof evt.data === "string" ? evt.data : String(evt.data);
      let json = null;
      try {
        json = JSON.parse(raw);
      } catch {
        json = null;
      }
      this.queue.push({ raw, json });
      this._notifyWaiters();
    });

    this.ws.addEventListener("error", (evt) => {
      this.errors.push(evt?.message || "WebSocket error");
      this._notifyWaiters();
    });

    this.ws.addEventListener("close", (evt) => {
      this.closed = true;
      this.closeInfo = { code: evt.code, reason: evt.reason };
      this._notifyWaiters();
    });
  }

  _notifyWaiters() {
    const pending = this.waiters.splice(0, this.waiters.length);
    for (const wake of pending) wake();
  }

  async waitForOpen(timeoutMs = 5000) {
    if (this.opened) return;
    if (this.closed || this.errors.length > 0) {
      throw new Error(
        `WebSocket failed before open (${this.url}): errors=${JSON.stringify(this.errors)}, close=${JSON.stringify(this.closeInfo)}`
      );
    }
    const deadline = Date.now() + timeoutMs;
    while (!this.opened) {
      if (this.closed || this.errors.length > 0) {
        throw new Error(
          `WebSocket closed/errored before open (${this.url}): errors=${JSON.stringify(this.errors)}, close=${JSON.stringify(this.closeInfo)}`
        );
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(`WebSocket open timed out after ${timeoutMs}ms (${this.url})`);
      }
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, Math.min(remaining, 250));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  async expectRejected(timeoutMs = 5000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (this.opened) {
        this.close();
        throw new Error(`Expected WebSocket rejection on ${this.url}, but connection opened`);
      }
      if (this.closed || this.errors.length > 0) {
        return true;
      }
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 100);
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
    if (this.opened) {
      this.close();
      throw new Error(`Expected WebSocket rejection on ${this.url}, but connection opened`);
    }
    throw new Error(`Timed out waiting for WebSocket rejection on ${this.url}`);
  }

  sendJson(obj) {
    this.ws.send(JSON.stringify(obj));
  }

  sendRaw(str) {
    this.ws.send(str);
  }

  async waitForMessage(predicate, timeoutMs = 15000, label = "WS message") {
    const deadline = Date.now() + timeoutMs;
    let cursor = 0;

    while (true) {
      while (cursor < this.queue.length) {
        const msg = this.queue[cursor++];
        if (predicate(msg)) return msg;
      }
      if (this.closed) {
        throw new Error(
          `${label}: WebSocket closed before matching message (${JSON.stringify(this.closeInfo)}); received=${JSON.stringify(this.queue.map((m) => m.raw).slice(0, 5))}`
        );
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new Error(
          `${label} timed out after ${timeoutMs}ms on ${this.url}; received ${this.queue.length} frames: ${JSON.stringify(this.queue.map((m) => m.raw).slice(0, 5))}`
        );
      }
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, Math.min(remaining, 250));
        this.waiters.push(() => {
          clearTimeout(timer);
          resolve();
        });
      });
    }
  }

  close() {
    try {
      if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) {
        this.ws.close(1000, "E2E teardown");
      }
    } catch {
      // ignore close errors during teardown
    }
  }
}
