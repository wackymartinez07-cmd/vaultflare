type Event<Args extends unknown[]> = {
  addListener(listener: (...args: Args) => void): void;
  removeListener(listener: (...args: Args) => void): void;
};
export type Tab = {
  id?: number;
  windowId: number;
  url?: string;
  pendingUrl?: string;
  active: boolean;
  incognito: boolean;
  status?: string;
};
export type Sender = {
  id?: string;
  url?: string;
  frameId?: number;
  tab?: Tab;
  documentId?: string;
  documentLifecycle?: string;
};
export type Port = {
  name: string;
  sender?: Sender;
  onMessage: Event<[unknown]>;
  onDisconnect: Event<[]>;
  postMessage(message: unknown): void;
  disconnect(): void;
};
type ContentScript = {
  id: string;
  matches: string[];
  js: string[];
  allFrames: false;
  runAt: 'document_idle';
  persistAcrossSessions: false;
};
type Browser = {
  runtime: {
    id: string;
    getURL(path: string): string;
    connect(options: { name: string }): Port;
    onConnect: Event<[Port]>;
    getContexts?: (filter: {
      contextTypes: ['OFFSCREEN_DOCUMENT'];
      documentUrls: string[];
    }) => Promise<{ documentId: string }[]>;
  };
  tabs: {
    create(details: { url: string; active: boolean }): Promise<Tab>;
    get(id: number): Promise<Tab>;
    query(query: { active: boolean; lastFocusedWindow: boolean }): Promise<Tab[]>;
    remove(id: number): Promise<void>;
    onUpdated: Event<[number, Partial<Tab>, Tab]>;
    onRemoved: Event<[number]>;
    onActivated: Event<[{ tabId: number; windowId: number }]>;
  };
  windows: {
    getCurrent(): Promise<{ id: number; focused: boolean }>;
    get(id: number): Promise<{ id: number; focused: boolean }>;
    create(options: {
      url: string;
      type: 'popup';
      focused: true;
      width: number;
      height: number;
    }): Promise<{ id?: number }>;
    update(id: number, options: { focused: true }): Promise<unknown>;
    onFocusChanged: Event<[number]>;
  };
  permissions: {
    contains(value: { origins: string[] }): Promise<boolean>;
    request(value: { origins: string[] }): Promise<boolean>;
    remove(value: { origins: string[] }): Promise<boolean>;
    onRemoved: Event<[{ origins?: string[] }]>;
  };
  storage: {
    local: {
      get(key: string): Promise<Record<string, unknown>>;
      set(values: Record<string, unknown>): Promise<void>;
    };
  };
  scripting: {
    executeScript(details: {
      target: { tabId: number; frameIds: [0] } | { tabId: number; documentIds: [string] };
      files: string[];
    }): Promise<{ frameId: number; documentId?: string }[]>;
    registerContentScripts(scripts: ContentScript[]): Promise<void>;
    unregisterContentScripts(filter: { ids: string[] }): Promise<void>;
    getRegisteredContentScripts(): Promise<ContentScript[]>;
  };
  offscreen?: {
    createDocument(options: {
      url: string;
      reasons: ['WORKERS'];
      justification: string;
    }): Promise<void>;
    closeDocument(): Promise<void>;
  };
};
const globals = globalThis as typeof globalThis & { chrome: Browser; browser?: Browser };
export const browser = globals.browser ?? globals.chrome;
export const extensionOrigin = () => browser.runtime.getURL('').slice(0, -1);
export const hostGrant = (pattern: string) => ({ origins: [pattern] });
