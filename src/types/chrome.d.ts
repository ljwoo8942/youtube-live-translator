declare namespace chrome {
  namespace runtime {
    type MessageSender = {
      tab?: tabs.Tab;
      id?: string;
      url?: string;
    };

    type ExtensionContext = {
      contextTypes?: string[];
      documentUrls?: string[];
    };

    type Port = {
      postMessage(message: unknown): void;
      disconnect(): void;
      onMessage: {
        addListener(callback: (message: unknown) => void): void;
        removeListener(callback: (message: unknown) => void): void;
      };
      onDisconnect: {
        addListener(callback: () => void): void;
        removeListener(callback: () => void): void;
      };
    };

    const id: string;
    const lastError: { message?: string } | undefined;

    function getURL(path: string): string;
    function openOptionsPage(): Promise<void>;
    function sendMessage<T = unknown>(message: unknown): Promise<T>;
    function connectNative(application: string): Port;
    function getContexts(filter: ExtensionContext): Promise<unknown[]>;

    const onMessage: {
      addListener(
        callback: (
          message: unknown,
          sender: MessageSender,
          sendResponse: (response?: unknown) => void
        ) => boolean | void
      ): void;
    };
  }

  namespace storage {
    type AccessLevel = "TRUSTED_CONTEXTS" | "TRUSTED_AND_UNTRUSTED_CONTEXTS";

    type StorageArea = {
      get<T = Record<string, unknown>>(keys?: string | string[] | Record<string, unknown> | null): Promise<T>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string | string[]): Promise<void>;
      setAccessLevel(details: { accessLevel: AccessLevel }): Promise<void>;
    };

    const local: StorageArea;
    const session: StorageArea;

    const onChanged: {
      addListener(
        callback: (changes: Record<string, { oldValue?: unknown; newValue?: unknown }>, areaName: string) => void
      ): void;
    };
  }

  namespace tabs {
    const onRemoved: {
      addListener(callback: (tabId: number, removeInfo: { windowId: number; isWindowClosing: boolean }) => void): void;
    };
    type OnActivatedInfo = {
      tabId: number;
      windowId: number;
    };

    type OnUpdatedInfo = {
      url?: string;
      status?: string;
    };

    type Tab = {
      id?: number;
      url?: string;
      title?: string;
      active?: boolean;
      windowId?: number;
    };

    function query(queryInfo: Record<string, unknown>): Promise<Tab[]>;
    function get(tabId: number): Promise<Tab>;
    function create(createProperties: { url?: string; active?: boolean }): Promise<Tab>;
    function sendMessage<T = unknown>(tabId: number, message: unknown): Promise<T>;
    function reload(tabId: number): Promise<void>;

    const onActivated: {
      addListener(callback: (activeInfo: OnActivatedInfo) => void): void;
    };

    const onUpdated: {
      addListener(callback: (tabId: number, changeInfo: OnUpdatedInfo, tab: Tab) => void): void;
    };
  }

  namespace action {
    function enable(tabId?: number): Promise<void>;
    function disable(tabId?: number): Promise<void>;
    function setTitle(details: { tabId?: number; title: string }): Promise<void>;
  }

  namespace windows {
    type WindowState = "normal" | "minimized" | "maximized" | "fullscreen" | "locked-fullscreen";
    type Window = { state?: WindowState };

    function get(windowId: number): Promise<Window>;
    function update(windowId: number, updateInfo: { state: WindowState }): Promise<Window>;
  }

  namespace permissions {
    type Permissions = {
      permissions?: string[];
      origins?: string[];
    };

    function contains(permissions: Permissions): Promise<boolean>;
    function request(permissions: Permissions): Promise<boolean>;
  }

  namespace tabCapture {
    type CaptureInfo = {
      tabId: number;
      status: "pending" | "active" | "stopped" | "error";
      fullscreen?: boolean;
    };

    function getMediaStreamId(options?: Record<string, unknown>): Promise<string>;
    function getCapturedTabs(callback: (result: CaptureInfo[]) => void): void;
    const onStatusChanged: {
      addListener(callback: (info: CaptureInfo) => void): void;
    };
  }

  namespace offscreen {
    function createDocument(parameters: { url: string; reasons: string[]; justification: string }): Promise<void>;
    function closeDocument(): Promise<void>;
  }
}
