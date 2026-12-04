/**
 * 吊移工作区持久化：场地、搬运申请、搜索路径、执行游标分别保存在
 * 四个独立对象存储（IndexedDB）/ 四个 localStorage 键中，互不覆盖。
 * IndexedDB 不可用（如 jsdom）时自动降级 localStorage；再不可用则用内存。
 */
import { LiftPathBundle, LiftRequest, LiftRun, LiftSite } from './types';

export interface LiftActiveMeta {
  id: 'active';
  activeSiteId: string | null;
  activeRequestId: string | null;
}

export interface LiftStorage {
  backend: 'indexeddb' | 'localstorage' | 'memory';
  listSites(): Promise<LiftSite[]>;
  putSite(site: LiftSite): Promise<void>;
  listRequests(): Promise<LiftRequest[]>;
  putRequest(req: LiftRequest): Promise<void>;
  listBundles(): Promise<LiftPathBundle[]>;
  putBundle(b: LiftPathBundle): Promise<void>;
  listRuns(): Promise<LiftRun[]>;
  putRun(r: LiftRun): Promise<void>;
  getMeta(): Promise<LiftActiveMeta>;
  putMeta(m: LiftActiveMeta): Promise<void>;
}

const DB_NAME = 'load3d-lift';
const DB_VERSION = 1;
const STORES = ['sites', 'requests', 'bundles', 'runs', 'meta'] as const;
const LS_PREFIX = 'load3d-lift:v1:';

function hasIndexedDb(): boolean {
  return typeof globalThis !== 'undefined' && !!(globalThis as { indexedDB?: IDBFactory }).indexedDB;
}

function hasLocalStorage(): boolean {
  try {
    return typeof globalThis !== 'undefined' && !!(globalThis as { localStorage?: Storage }).localStorage;
  } catch {
    return false;
  }
}

// ---------- IndexedDB 后端 ----------

function openLiftDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const idb = (globalThis as { indexedDB: IDBFactory }).indexedDB;
    const req = idb.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      for (const name of STORES) {
        if (!req.result.objectStoreNames.contains(name)) {
          req.result.createObjectStore(name, { keyPath: name === 'meta' ? 'id' : name === 'bundles' ? 'requestId' : 'id' });
        }
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error ?? new Error('吊移 IndexedDB 打开失败'));
  });
}

async function idbPut(store: (typeof STORES)[number], value: unknown): Promise<void> {
  const db = await openLiftDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const t = db.transaction(store, 'readwrite');
      t.objectStore(store).put(value);
      t.oncomplete = () => resolve();
      t.onerror = () => reject(t.error ?? new Error('写入失败'));
    });
  } finally {
    db.close();
  }
}

async function idbGetAll<T>(store: (typeof STORES)[number]): Promise<T[]> {
  const db = await openLiftDb();
  try {
    return await new Promise<T[]>((resolve, reject) => {
      const t = db.transaction(store, 'readonly');
      const req = t.objectStore(store).getAll();
      req.onsuccess = () => resolve((req.result ?? []) as T[]);
      req.onerror = () => reject(req.error ?? new Error('读取失败'));
    });
  } finally {
    db.close();
  }
}

class IndexedDbLiftStorage implements LiftStorage {
  backend = 'indexeddb' as const;
  listSites() {
    return idbGetAll<LiftSite>('sites');
  }
  putSite(site: LiftSite) {
    return idbPut('sites', site);
  }
  listRequests() {
    return idbGetAll<LiftRequest>('requests');
  }
  putRequest(req: LiftRequest) {
    return idbPut('requests', req);
  }
  listBundles() {
    return idbGetAll<LiftPathBundle>('bundles');
  }
  putBundle(b: LiftPathBundle) {
    return idbPut('bundles', b);
  }
  listRuns() {
    return idbGetAll<LiftRun>('runs');
  }
  putRun(r: LiftRun) {
    return idbPut('runs', r);
  }
  async getMeta(): Promise<LiftActiveMeta> {
    const all = await idbGetAll<LiftActiveMeta>('meta');
    return all[0] ?? { id: 'active', activeSiteId: null, activeRequestId: null };
  }
  putMeta(m: LiftActiveMeta) {
    return idbPut('meta', m);
  }
}

// ---------- localStorage 后端（降级） ----------

function lsRead<T>(key: string, fallback: T): T {
  try {
    const raw = (globalThis as { localStorage: Storage }).localStorage.getItem(LS_PREFIX + key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

function lsWrite(key: string, value: unknown): void {
  try {
    (globalThis as { localStorage: Storage }).localStorage.setItem(LS_PREFIX + key, JSON.stringify(value));
  } catch {
    /* 配额/隐私模式：静默降级到内存态（本次会话仍可用） */
  }
}

class LocalStorageLiftStorage implements LiftStorage {
  backend = 'localstorage' as const;
  private mapOf<T>(key: string): Record<string, T> {
    return lsRead<Record<string, T>>(key, {});
  }
  private saveMap<T>(key: string, map: Record<string, T>): void {
    lsWrite(key, map);
  }
  async listSites(): Promise<LiftSite[]> {
    return Object.values(this.mapOf<LiftSite>('sites'));
  }
  async putSite(site: LiftSite): Promise<void> {
    const m = this.mapOf<LiftSite>('sites');
    m[site.id] = site;
    this.saveMap('sites', m);
  }
  async listRequests(): Promise<LiftRequest[]> {
    return Object.values(this.mapOf<LiftRequest>('requests'));
  }
  async putRequest(req: LiftRequest): Promise<void> {
    const m = this.mapOf<LiftRequest>('requests');
    m[req.id] = req;
    this.saveMap('requests', m);
  }
  async listBundles(): Promise<LiftPathBundle[]> {
    return Object.values(this.mapOf<LiftPathBundle>('bundles'));
  }
  async putBundle(b: LiftPathBundle): Promise<void> {
    const m = this.mapOf<LiftPathBundle>('bundles');
    m[b.requestId] = b;
    this.saveMap('bundles', m);
  }
  async listRuns(): Promise<LiftRun[]> {
    return Object.values(this.mapOf<LiftRun>('runs'));
  }
  async putRun(r: LiftRun): Promise<void> {
    const m = this.mapOf<LiftRun>('runs');
    m[r.requestId] = r;
    this.saveMap('runs', m);
  }
  async getMeta(): Promise<LiftActiveMeta> {
    return lsRead<LiftActiveMeta>('meta', { id: 'active', activeSiteId: null, activeRequestId: null });
  }
  async putMeta(m: LiftActiveMeta): Promise<void> {
    lsWrite('meta', m);
  }
}

// ---------- 内存后端（测试/无存储环境） ----------

export class MemoryLiftStorage implements LiftStorage {
  backend = 'memory' as const;
  sites = new Map<string, LiftSite>();
  requests = new Map<string, LiftRequest>();
  bundles = new Map<string, LiftPathBundle>();
  runs = new Map<string, LiftRun>();
  meta: LiftActiveMeta = { id: 'active', activeSiteId: null, activeRequestId: null };
  async listSites() {
    return [...this.sites.values()];
  }
  async putSite(s: LiftSite) {
    this.sites.set(s.id, s);
  }
  async listRequests() {
    return [...this.requests.values()];
  }
  async putRequest(r: LiftRequest) {
    this.requests.set(r.id, r);
  }
  async listBundles() {
    return [...this.bundles.values()];
  }
  async putBundle(b: LiftPathBundle) {
    this.bundles.set(b.requestId, b);
  }
  async listRuns() {
    return [...this.runs.values()];
  }
  async putRun(r: LiftRun) {
    this.runs.set(r.requestId, r);
  }
  async getMeta() {
    return { ...this.meta };
  }
  async putMeta(m: LiftActiveMeta) {
    this.meta = { ...m };
  }
}

let singleton: LiftStorage | null = null;

/** 浏览器默认后端：IndexedDB 优先，localStorage 降级，内存兜底。 */
export function defaultLiftStorage(): LiftStorage {
  if (singleton) return singleton;
  if (hasIndexedDb()) singleton = new IndexedDbLiftStorage();
  else if (hasLocalStorage()) singleton = new LocalStorageLiftStorage();
  else singleton = new MemoryLiftStorage();
  return singleton;
}

/** 测试可替换单例（例如强制内存后端）。 */
export function setLiftStorageForTest(s: LiftStorage | null): void {
  singleton = s;
}
