import init, { transition } from "../../signer/target/browser/fibernuts_signer.js";
import { check, hex, randomId, sha256, SignerError, utf8, type HostedProfile } from "./profile";

interface Cursor {
  head: string | null;
  pending: string | null;
  checkedAt: number | null;
}

interface Device {
  id: string;
  context: string;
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

function aad(d: Device, h: RecordHeader) {
  return utf8.encode(JSON.stringify([
    "fiber-signer-v1", d.id, d.context, d.publicKey, h.revision, h.tag, h.head, h.pending, h.checkedAt,
  ]));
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
    const request = profiles.get(key);
    let conflict = false;
    request.onsuccess = () => {
      if (!change) return;
      const old = request.result as Stored | undefined;
      if (old?.revision !== change.previous?.revision || old?.tag !== change.previous?.tag ||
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
    private readonly release: () => void, private current?: Stored,
  ) {}

  static async open(profile: HostedProfile, existing?: string): Promise<Vault> {
    check(window.isSecureContext && navigator.locks && indexedDB && crypto.subtle, "StorageFailure");
    const context = await sha256(JSON.stringify(profile));
    const release = await acquire(context);
    let db: IDBDatabase | undefined;
    try {
      await init();
      db = await database();
      const current = await access(db, context);
      if (existing !== undefined) {
        check(current && current.device.id === existing && current.device.context === context, "SignerConflict");
        check(!current.device.seal.extractable && !current.device.signer.extractable, "SignerConflict");
      } else {
        check(!current, "SignerConflict");
      }
      const device = current?.device ?? await newDevice(context);
      const vault = new Vault(device, profile.node, db, release, current);
      if (!current) await vault.step({ type: "create" }, { head: null, pending: null, checkedAt: null });
      return vault;
    } catch (error) {
      db?.close();
      release();
      throw error instanceof SignerError ? error : new SignerError("StorageFailure");
    }
  }

  close() {
    this.db.close();
    this.release();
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
        const latest = await access(this.db, device.context);
        check(latest && latest.tag === old.tag && latest.revision === old.revision, "SignerConflict");
        plain = new Uint8Array(await crypto.subtle.decrypt(
          { name: "AES-GCM", iv: latest.iv, additionalData: aad(device, latest) }, device.seal, latest.ciphertext,
        ));
      }
      result = await transition(plain ?? new Uint8Array(), device.context, this.node,
        JSON.stringify(command), BigInt(Date.now()));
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
        await access(this.db, device.context, { previous: old, next });
        this.current = next;
      } else {
        check(["inspect", "access", "channels"].includes(command.type), "SignerConflict");
      }
      return JSON.parse(result.take_reply()) as T;
    } catch (error) {
      if (error instanceof SignerError) throw error;
      if (error === "Credential expired") throw new SignerError("AuthExpired");
      if (error === "Invalid signer request") throw new SignerError("UnknownData");
      if (error === "Signer state conflict") throw new SignerError("SignerConflict");
      throw fault;
    } finally {
      plain?.fill(0);
      result?.free();
    }
  }
}
