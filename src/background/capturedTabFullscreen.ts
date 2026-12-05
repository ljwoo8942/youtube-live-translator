import { getVideoPage } from "../shared/videoSites";

const WINDOW_STATE_KEY = "capturedTabFullscreenWindow";

type ManagedWindow = {
  tabId: number;
  windowId: number;
  previousState: "normal" | "maximized";
};

let watching = false;
let transitions = Promise.resolve();

function enqueueTransition(transition: () => Promise<void>): void {
  transitions = transitions.then(transition).catch((error) => {
    console.debug("Could not update the captured tab's fullscreen window", error);
  });
}

async function managedWindow(): Promise<ManagedWindow | undefined> {
  const stored = await chrome.storage.session.get<Record<string, ManagedWindow | undefined>>(WINDOW_STATE_KEY);
  return stored[WINDOW_STATE_KEY];
}

async function restoreWindow(managed: ManagedWindow): Promise<void> {
  const window = await chrome.windows.get(managed.windowId).catch(() => undefined);
  if (window?.state === "fullscreen") {
    await chrome.windows.update(managed.windowId, { state: managed.previousState });
  }
  await chrome.storage.session.remove(WINDOW_STATE_KEY);
}

async function handleCaptureStatus(info: chrome.tabCapture.CaptureInfo): Promise<void> {
  const managed = await managedWindow();
  if (info.status !== "active" || !info.fullscreen) {
    if (managed?.tabId === info.tabId) await restoreWindow(managed);
    return;
  }
  if (managed?.tabId === info.tabId) return;

  const tab = await chrome.tabs.get(info.tabId);
  if (!tab.active || tab.windowId === undefined || !getVideoPage(tab.url)?.videoId) return;
  if (managed) await restoreWindow(managed);

  // Chrome can fullscreen a captured video inside the tab while leaving its window unchanged.
  const window = await chrome.windows.get(tab.windowId);
  if (window.state !== "normal" && window.state !== "maximized") return;

  const entry: ManagedWindow = { tabId: info.tabId, windowId: tab.windowId, previousState: window.state };
  await chrome.storage.session.set({ [WINDOW_STATE_KEY]: entry });
  try {
    await chrome.windows.update(entry.windowId, { state: "fullscreen" });
  } catch (error) {
    await restoreWindow(entry);
    throw error;
  }
}

export function watchCapturedTabFullscreen(): void {
  if (watching || !chrome.tabCapture?.onStatusChanged) return;
  watching = true;
  chrome.tabCapture.onStatusChanged.addListener((info) => enqueueTransition(() => handleCaptureStatus(info)));
  chrome.tabs.onActivated.addListener(({ tabId, windowId }) => enqueueTransition(async () => {
    const managed = await managedWindow();
    if (managed?.windowId === windowId && managed.tabId !== tabId) await restoreWindow(managed);
  }));
  chrome.tabs.onRemoved.addListener((tabId) => enqueueTransition(async () => {
    const managed = await managedWindow();
    if (managed?.tabId === tabId) await restoreWindow(managed);
  }));
}
