import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import { buildSync } from "esbuild";

const script = buildSync({
  stdin: {
    contents: `import { watchCapturedTabFullscreen } from "./src/background/capturedTabFullscreen.ts";
      watchCapturedTabFullscreen(); watchCapturedTabFullscreen();`,
    resolveDir: fileURLToPath(new URL("..", import.meta.url))
  }, bundle: true, format: "iife", write: false
}).outputFiles[0].text;

function event() {
  const listeners = [];
  return {
    addListener(handler) { listeners.push(handler); },
    emit(value) { for (const handler of listeners) handler(value); },
    clear() { listeners.length = 0; }
  };
}

function browser(initialState = "maximized") {
  const changes = [];
  const session = {};
  const onStatusChanged = event();
  const onActivated = event();
  const onRemoved = event();
  let state = initialState;
  let failNextUpdate = false;
  const chrome = {
    tabCapture: { onStatusChanged },
    tabs: {
      onActivated, onRemoved,
      get: async (id) => ({ id, windowId: 18, active: id !== 8, url: id === 9 ? "https://example.test" : "https://www.youtube.com/watch?v=abc" })
    },
    windows: {
      get: async () => ({ state }),
      update: async (windowId, options) => {
        if (failNextUpdate) { failNextUpdate = false; throw new Error("Window update failed"); }
        changes.push([windowId, options.state]);
        state = options.state;
        return { state };
      }
    },
    storage: { session: {
      get: async () => ({ ...session }),
      set: async (items) => { Object.assign(session, items); },
      remove: async (key) => { delete session[key]; }
    } }
  };
  const restart = () => {
    onStatusChanged.clear();
    onActivated.clear();
    onRemoved.clear();
    vm.runInNewContext(script, { chrome, URL, console: { debug() {} } });
  };
  restart();
  return {
    changes, restart,
    capture: (fullscreen, { tabId = 7, status = "active" } = {}) => onStatusChanged.emit({ tabId, status, fullscreen }),
    activate: (tabId, windowId) => onActivated.emit({ tabId, windowId }),
    remove: (tabId) => onRemoved.emit(tabId),
    failNext: () => { failNextUpdate = true; }
  };
}

test("captured video fullscreen reaches the browser window and restores its prior mode after every exit", async () => {
  const app = browser();
  app.capture(true);
  app.capture(true);
  app.capture(false);
  app.capture(true);
  app.capture(false, { status: "stopped" });
  await setImmediate();
  assert.deepEqual(app.changes, [[18, "fullscreen"], [18, "maximized"], [18, "fullscreen"], [18, "maximized"]]);
});

test("a fullscreen window opened outside the capture and inactive or unsupported tabs keep their window mode", async () => {
  const fullscreen = browser("fullscreen");
  fullscreen.capture(true);
  fullscreen.capture(false);
  const normal = browser("normal");
  normal.capture(true, { tabId: 8 });
  normal.capture(true, { tabId: 9 });
  normal.capture(true, { status: "pending" });
  await setImmediate();
  assert.deepEqual(fullscreen.changes, []);
  assert.deepEqual(normal.changes, []);
});

test("tab switching or closure restores a captured video's window even after a service worker restart", async () => {
  const app = browser("normal");
  app.capture(true);
  await setImmediate();
  app.restart();
  app.activate(8, 20);
  await setImmediate();
  assert.deepEqual(app.changes, [[18, "fullscreen"]]);
  app.activate(8, 18);
  app.capture(true);
  app.remove(7);
  await setImmediate();
  assert.deepEqual(app.changes, [[18, "fullscreen"], [18, "normal"], [18, "fullscreen"], [18, "normal"]]);
});

test("a failed window update leaves the next fullscreen request usable", async () => {
  const app = browser();
  app.failNext();
  app.capture(true);
  app.capture(true);
  app.capture(false);
  await setImmediate();
  assert.deepEqual(app.changes, [[18, "fullscreen"], [18, "maximized"]]);
});
