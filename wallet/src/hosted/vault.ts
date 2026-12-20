import init, { transition } from "../../signer/target/browser/fibernuts_signer.js";
import { check, hex, randomId, sha256, SignerError, utf8, type HostedProfile, type PublicIdentity } from "./profile";

interface Cursor {
  head: string | null;
  pending: string | null;
  checkedAt: number | null;
}

interface Device {
  id: string;
  context: string;
  wallet?: HostedProfile["wallet"];
  seal: CryptoKey;
  signer: CryptoKey;
  publicKey: string;
}

interface RecordHeader extends Cursor {
  revision: number;
  tag: string;
}

interface Stored extends RecordHeader {
  device: Device;
  iv: Uint8Array<ArrayBuffer>;
  ciphertext: ArrayBuffer;
}

const digest = (value: unknown) => typeof value === "string" && /^[0-9a-f]{64}$/.test(value);

function aad(d: Device, h: RecordHeader) {
  // JSON arrays encode absent fields and non-finite numbers as null, a valid initial cursor.
  check(Number.isSafeInteger(h.revision) && h.revision > 0 && digest(h.tag) &&
    (h.head === null || digest(h.head)) && (h.pending === null || (digest(h.pending) && h.pending !== h.head)) &&
    (h.checkedAt === null || (h.pending === null && Number.isSafeInteger(h.checkedAt) && h.checkedAt > 0)),
    "SignerConflict");
  return utf8.encode(JSON.stringify([
    "fiber-signer-v1", d.id, d.context, d.publicKey, h.revision, h.tag, h.head, h.pending, h.checkedAt,
  ]));
}

async function verifyDevice({ seal, signer, publicKey }: Device) {
  check(seal instanceof CryptoKey && !seal.extractable && seal.algorithm.name === "AES-GCM" &&
    (seal.algorithm as AesKeyAlgorithm).length === 256 && seal.usages.includes("encrypt") && seal.usages.includes("decrypt") &&
    signer instanceof CryptoKey && !signer.extractable && signer.type === "private" &&
    signer.algorithm.name === "ECDSA" && (signer.algorithm as EcKeyAlgorithm).namedCurve === "P-256" &&
    signer.usages.includes("sign") && typeof publicKey === "string" && /^04[0-9a-f]{128}$/.test(publicKey), "SignerConflict");
  // IDB clones CryptoKeys separately from the authenticated public identity.
  const bytes = Uint8Array.from(publicKey.match(/../g)!, pair => parseInt(pair, 16));
  const expected = await crypto.subtle.importKey("raw", bytes, signer.algorithm, false, ["verify"]);
  const challenge = crypto.getRandomValues(new Uint8Array(32));
  const algorithm = { name: "ECDSA", hash: "SHA-256" };
  const signature = await crypto.subtle.sign(algorithm, signer, challenge);
  check(await crypto.subtle.verify(algorithm, expected, signature, challenge), "SignerConflict");
}

function database(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open("fibernuts.hosted-signer", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("profiles");
    request.onerror = request.onblocked = () => reject(new SignerError("StorageFailure"));
    request.onsuccess = () => resolve(request.result);
  });
}

// Use both Web Locks and a durable CAS. Never wait for Web Crypto inside a live IDB transaction.
function access(db: IDBDatabase, key: string, change?: { previous?: Stored; next: Stored }) {
  return new Promise<Stored | undefined>((resolve, reject) => {
    const tx = db.transaction("profiles", change ? "readwrite" : "readonly", { durability: "strict" });
    const profiles = tx.objectStore("profiles");
    // Tabs with different operator settings hold different Web Locks. Enforce
    // the private wallet's single device in the transaction that creates it.
    const occupied = change && !change.previous ? profiles.count() : undefined;
    const request = profiles.get(key);
    let conflict = false;
    request.onsuccess = () => {
      if (!change) return;
      const old = request.result as Stored | undefined;
      if (occupied?.result || old?.revision !== change.previous?.revision || old?.tag !== change.previous?.tag ||
          (old === undefined) !== (change.previous === undefined)) {
        conflict = true;
        tx.abort();
        return;
      }
      profiles.put(change.next, key);
    };
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(new SignerError(conflict ? "SignerConflict" : "StorageFailure"));
  });
}

function acquire(context: string): Promise<() => void> {
  return new Promise((resolve, reject) => {
    void navigator.locks.request("fibernuts-signer:" + context, { ifAvailable: true }, async lock => {
      if (!lock) return reject(new SignerError("Busy"));
      await new Promise<void>(release => resolve(release));
    }).catch(() => reject(new SignerError("StorageFailure")));
  });
}

async function newDevice(context: string): Promise<Device> {
  const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
  return {
    id: randomId(), context,
    seal: await crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]),
    signer: pair.privateKey,
    publicKey: hex(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey))),
  };
}

export class Vault {
  private constructor(
    readonly device: Device, private readonly node: string, private readonly db: IDBDatabase,
    private readonly release: () => void, private current?: Stored, private staged = false,
  ) {}

  // This hint can select a wallet lock only. Rebuild the complete profile
  // from local pins and verify its context before opening the sealed record.
  static async savedWallet() {
    const db = await database();
    try {
      const records = await new Promise<Stored[]>((resolve, reject) => {
        const request = db.transaction("profiles").objectStore("profiles").getAll(undefined, 2);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(new SignerError("StorageFailure"));
      });
      if (!records.length) return null;
      check(records.length === 1 && records[0]?.device?.wallet, "SignerConflict");
      return records[0].device.wallet;
    } finally { db.close(); }
  }

  // The private wallet has one approved device. A changed profile or an
  // ambiguous store must never send a returning user through new enrollment.
  static async profileId(profile: HostedProfile): Promise<string | null> {
    return (await this.matchProfile([profile]))?.id ?? null;
  }

  static async matchProfile(profiles: HostedProfile[]) {
    check(window.isSecureContext && navigator.locks && window.indexedDB && crypto.subtle, "StorageFailure");
    const contexts = await Promise.all(profiles.map(p => sha256(JSON.stringify(p))));
    const db = await database();
    try {
      const keys = await new Promise<IDBValidKey[]>((resolve, reject) => {
        const request = db.transaction("profiles").objectStore("profiles").getAllKeys(undefined, 2);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(new SignerError("StorageFailure"));
      });
      if (!keys.length) return null;
      const context = keys[0];
      check(keys.length === 1 && typeof context === "string" && contexts.includes(context), "SignerConflict");
      const stored = await access(db, context);
      check(stored && digest(stored.device?.id), "SignerConflict");
      return { id: stored.device.id, profile: profiles[contexts.indexOf(context)] };
    } finally { db.close(); }
  }

  static async open(profile: HostedProfile, existing?: string, stage = false) {
    let release: (() => void) | undefined;
    let db: IDBDatabase | undefined;
    try {
      check(window.isSecureContext && navigator.locks && indexedDB && crypto.subtle, "StorageFailure");
      const context = await sha256(JSON.stringify(profile));
      release = await acquire(context);
      await init();
      db = await database();
      const current = await access(db, context);
      if (existing !== undefined) {
        check(current && digest(existing) && current.device?.id === existing && current.device.context === context, "SignerConflict");
        await verifyDevice(current.device);
      } else {
        check(current === undefined, "SignerConflict");
      }
      check(!stage || !current, "SignerConflict");
      const device = current?.device ?? { ...await newDevice(context), wallet: profile.wallet };
      const vault = new Vault(device, profile.node, db, release, current, stage);
      const identity = current
        ? await vault.step<PublicIdentity>({ type: "inspect" })
        : await vault.step<PublicIdentity>({ type: "create" }, { head: null, pending: null, checkedAt: null });
      check(!identity.checkpoint || (profile.funding && identity.checkpoint.profile === "0x" + device.id &&
        identity.checkpoint.tenant === identity.tenant), "SignerConflict");
      return { vault, identity };
    } catch (error) {
      db?.close();
      release?.();
      throw error instanceof SignerError ? error : new SignerError("StorageFailure");
    }
  }

  close() {
    this.db.close();
    this.release();
  }

  get provisional() { return this.staged; }

  async persist() {
    if (!this.staged) return;
    check(this.current?.revision === 1, "SignerConflict");
    await access(this.db, this.device.context, { next: this.current });
    this.staged = false;
  }

  get cursor(): Cursor {
    const { head, pending, checkedAt } = this.current!;
    return { head, pending, checkedAt };
  }

  async step<T>(command: { type: string; [key: string]: unknown }, update?: Partial<Cursor>): Promise<T> {
    const old = this.current;
    const device = this.device;
    const fault = new SignerError("StorageFailure");
    let plain: Uint8Array | undefined;
    let result: Awaited<ReturnType<typeof transition>> | undefined;
    try {
      if (old) {
        const latest = this.staged ? old : await access(this.db, device.context);
        check(latest && latest.tag === old.tag && latest.revision === old.revision &&
          latest.device?.id === device.id && latest.device.context === device.context &&
          latest.device.publicKey === device.publicKey && latest.iv instanceof Uint8Array && latest.iv.length === 12 &&
          latest.ciphertext instanceof ArrayBuffer, "SignerConflict");
        plain = new Uint8Array(await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: latest.iv, additionalData: aad(device, latest) }, device.seal, latest.ciphertext,
        ));
      }
      result = await transition(plain ?? new Uint8Array(), device.context, this.node,
        JSON.stringify(command), BigInt(Date.now()));
      const reply = JSON.parse(result.take_reply()) as T;
      if (update) {
        const header: RecordHeader = {
          head: old?.head ?? null, pending: old?.pending ?? null, checkedAt: old?.checkedAt ?? null, ...update,
          revision: (old?.revision ?? 0) + 1, tag: randomId(),
        };
        check(Number.isSafeInteger(header.revision), "SignerConflict");
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const nextState = result.take_state();
        let ciphertext: ArrayBuffer;
        try {
          ciphertext = await crypto.subtle.encrypt(
            { name: "AES-GCM", iv, additionalData: aad(device, header) }, device.seal, nextState as Uint8Array<ArrayBuffer>,
          );
        } finally {
          nextState.fill(0);
        }
        const next: Stored = { ...header, device, iv, ciphertext };
        if (this.staged) check(!old && command.type === "create", "SignerConflict");
        else await access(this.db, device.context, { previous: old, next });
        this.current = next;
      } else {
        check(["inspect", "access", "channels", "prove_device"].includes(command.type), "SignerConflict");
      }
      return reply;
    } catch (error) {
      if (error instanceof SignerError) throw error;
      if (error === "Credential expired") throw new SignerError("AuthExpired");
      if (error === "Invalid signer request") throw new SignerError("UnknownData");
      if (error === "Signer state conflict") throw new SignerError("SignerConflict");
      if (error === "Insufficient capacity") throw new SignerError("InsufficientCapacity");
      if (error === "Insufficient RUSD") throw new SignerError("InsufficientRUSD");
      if (error === "Funding inputs changed") throw new SignerError("ChainConflict");
      if (error === "Channel evidence incomplete") throw new SignerError("RecoveryRequired");
      if (error === "Protection unavailable") throw new SignerError("ProtectionUnavailable");
      throw fault;
    } finally {
      plain?.fill(0);
      result?.free();
    }
  }
}
