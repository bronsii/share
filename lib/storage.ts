import "server-only";

import { randomBytes } from "node:crypto";
import { createReadStream, createWriteStream, type Dirent } from "node:fs";
import { chmod, mkdir, readFile, readdir, rename, rm, stat, statfs, truncate, writeFile } from "node:fs/promises";
import { pipeline } from "node:stream/promises";
import path from "node:path";
import { GCM_TAG_SIZE } from "@/lib/e2e-crypto";
import { sanitizeFileName } from "@/lib/file-name.mjs";
import { cleanupTransfersAtRoot, EXPIRED_TRANSFER_RETENTION_MS, INCOMPLETE_UPLOAD_MAX_IDLE_MS } from "@/lib/storage-cleanup.mjs";
import { readStorageSummary } from "@/lib/operations-storage.mjs";
import { readCleanupSummary } from "@/lib/operations-state.mjs";
import { ACCESS_LOCATION_KEY_PATTERN, type AccessLocationKey } from "@/lib/access-location-key";

export type TransferFile = {
  id: string;
  name: string;
  storedName: string;
  size: number;
  type: string;
  plaintextSize?: number;
  downloads?: number;
};

export type TransferManifest = {
  id: string;
  folderName: string;
  createdAt: string;
  expiresAt: string;
  message: string;
  files: TransferFile[];
  encryption?: { version: 1; metadata: string; chunkSize: number };
  termsAcceptance?: { version: string; language: "de" | "en"; acceptedAt: string };
  views?: number;
  downloads?: number;
  /** Deliberately coarse country/subdivision counters for the admin tooltip. */
  downloadLocations?: Partial<Record<AccessLocationKey, number>>;
  /** Latest accepted download start per coarse location, rounded down to one minute. */
  downloadLocationLastAt?: Partial<Record<AccessLocationKey, string>>;
  /** True once another location could not be retained within the bounded manifest. */
  downloadLocationsLimited?: boolean;
  managementTokenHash?: string;
};

export type UploadSession = TransferManifest & {
  storageReservationId?: string;
  security?: { ownerKey: string };
};

export type AdminTransfer = {
  folderName: string;
  id: string | null;
  createdAt: string;
  expiresAt: string | null;
  status: "active" | "expired" | "incomplete";
  files: Array<{ id: string | null; name: string; size: number; downloadCount: number }>;
  totalSize: number;
  viewCount: number;
  downloadCount: number;
  downloadLocations: Record<AccessLocationKey, number>;
  downloadLocationLastAt: Record<AccessLocationKey, string>;
  downloadLocationsLimited: boolean;
};

const SHARED_ROOT = process.env.SHARED_ROOT ?? path.join(process.cwd(), "shared");
const FOLDER_PATTERN = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3}$/;
const TRANSFER_ID_PATTERN = /^(\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}-\d{3})--((?:[a-f0-9]{20}|[a-f0-9]{32}))$/;
const FILE_ID_PATTERN = /^(?:[a-f0-9]{20}|[a-f0-9]{32})$/;
const STORAGE_RESERVE_BYTES = 5 * 1024 ** 3;
const STORAGE_RESERVATION_PATTERN = /^[a-f0-9]{32}$/;
const STORAGE_RESERVATION_MAX_IDLE_MS = INCOMPLETE_UPLOAD_MAX_IDLE_MS;
const MAX_DOWNLOAD_LOCATION_BUCKETS = 128;

const globalStorageState = globalThis as typeof globalThis & {
  shareManifestQueues?: Map<string, Promise<void>>;
  shareStorageCapacityQueue?: Promise<void>;
  shareUploadFileQueues?: Map<string, Promise<void>>;
  shareUploadFinalizationQueues?: Map<string, Promise<void>>;
  shareStorageReservationQueues?: Map<string, Promise<void>>;
};
globalStorageState.shareStorageCapacityQueue ??= Promise.resolve();
globalStorageState.shareManifestQueues ??= new Map();
globalStorageState.shareUploadFileQueues ??= new Map();
globalStorageState.shareUploadFinalizationQueues ??= new Map();
globalStorageState.shareStorageReservationQueues ??= new Map();

type StorageReservation = {
  id: string;
  remainingBytes: number;
  updatedAt: string;
};

export class InsufficientStorageError extends Error {}
export class UploadOffsetConflictError extends Error {}
export class UploadIncompleteError extends Error {}
export class UploadFileRemovedError extends Error {}
export class UploadLastFileError extends Error {}

function isMissingPathError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && (error as NodeJS.ErrnoException).code === "ENOENT";
}

function transferFolder(folderName: string) {
  if (!FOLDER_PATTERN.test(folderName)) throw new Error("Ungültiger Übertragungsordner.");
  return path.join(/* turbopackIgnore: true */ SHARED_ROOT, folderName);
}

function manifestPath(folderName: string) {
  return path.join(transferFolder(folderName), "manifest.json");
}

function uploadSessionPath(folderName: string) {
  return path.join(transferFolder(folderName), "upload.json");
}

function storageReservationRoot() {
  return path.join(SHARED_ROOT, ".reservations");
}

function storageReservationPath(id: string) {
  if (!STORAGE_RESERVATION_PATTERN.test(id)) throw new Error("Ungültige Speicherreservierung.");
  return path.join(storageReservationRoot(), `${id}.json`);
}

async function withStorageCapacityLock<T>(operation: () => Promise<T>) {
  const previous = globalStorageState.shareStorageCapacityQueue ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.catch(() => undefined).then(() => current);
  globalStorageState.shareStorageCapacityQueue = queued;
  await previous.catch(() => undefined);
  try {
    return await operation();
  } finally {
    release();
    if (globalStorageState.shareStorageCapacityQueue === queued) {
      globalStorageState.shareStorageCapacityQueue = Promise.resolve();
    }
  }
}

async function withKeyedStorageLock<T>(
  queues: Map<string, Promise<void>>,
  key: string,
  operation: () => Promise<T>,
) {
  const previous = queues.get(key) ?? Promise.resolve();
  let release!: () => void;
  const current = new Promise<void>((resolve) => {
    release = resolve;
  });
  const queued = previous.catch(() => undefined).then(() => current);
  queues.set(key, queued);
  await previous.catch(() => undefined);
  try {
    return await operation();
  } finally {
    release();
    if (queues.get(key) === queued) queues.delete(key);
  }
}

export function createFolderName(date = new Date()) {
  const parts = new Intl.DateTimeFormat("de-DE", {
    timeZone: "Europe/Berlin",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23",
  }).formatToParts(date);
  const value = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "00";
  return `${value("year")}-${value("month")}-${value("day")}_${value("hour")}-${value("minute")}-${value("second")}-${String(date.getMilliseconds()).padStart(3, "0")}`;
}

export function createOpaqueId() {
  return randomBytes(16).toString("hex");
}

export function createTransferId(folderName: string) {
  return `${folderName}--${createOpaqueId()}`;
}

export async function getTransfer(id: string): Promise<TransferManifest | null> {
  const idMatch = TRANSFER_ID_PATTERN.exec(id);
  if (!idMatch) return null;
  try {
    const manifest = JSON.parse(await readFile(manifestPath(idMatch[1]), "utf8")) as TransferManifest;
    return manifest.id === id ? manifest : null;
  } catch {
    return null;
  }
}

export async function getUploadSession(id: string): Promise<UploadSession | null> {
  const idMatch = TRANSFER_ID_PATTERN.exec(id);
  if (!idMatch) return null;
  try {
    const session = JSON.parse(await readFile(uploadSessionPath(idMatch[1]), "utf8")) as UploadSession;
    return session.id === id ? session : null;
  } catch {
    return null;
  }
}

export async function writeUploadSession(session: UploadSession) {
  await writeFile(uploadSessionPath(session.folderName), JSON.stringify(session, null, 2), { encoding: "utf8", flag: "wx", mode: 0o600 });
}

async function replaceUploadSession(session: UploadSession) {
  const finalPath = uploadSessionPath(session.folderName);
  const temporaryPath = `${finalPath}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, JSON.stringify(session, null, 2), { encoding: "utf8", flag: "wx", mode: 0o600 });
    await rename(temporaryPath, finalPath);
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}

export async function getUploadFile(transferId: string, fileId: string) {
  if (!FILE_ID_PATTERN.test(fileId)) return null;
  const session = await getUploadSession(transferId);
  if (!session) return null;
  const file = session.files.find((item) => item.id === fileId);
  if (!file) return null;
  const filePath = storedFilePath(session.folderName, file.storedName);
  let uploaded = 0;
  try {
    uploaded = await withKeyedStorageLock(globalStorageState.shareUploadFileQueues!, filePath, async () => {
      const storedSize = (await stat(filePath)).size;
      const safeSize = safeEncryptedUploadSize(session, file, storedSize);
      if (safeSize !== storedSize) await truncate(filePath, safeSize);
      return safeSize;
    });
  } catch (error) {
    if (!isMissingPathError(error)) throw error;
    // Die Datei wird mit dem ersten Abschnitt angelegt.
  }
  return { session, file, path: filePath, uploaded };
}

export async function getUploadProgress(session: UploadSession, waitForWrites = false) {
  return Promise.all(session.files.map(async (file) => {
    try {
      const filePath = storedFilePath(session.folderName, file.storedName);
      const readProgress = async () => safeEncryptedUploadSize(session, file, (await stat(/* turbopackIgnore: true */ filePath)).size);
      const uploaded = waitForWrites
        ? await withKeyedStorageLock(globalStorageState.shareUploadFileQueues!, filePath, readProgress)
        : await readProgress();
      return { id: file.id, uploaded };
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
      return { id: file.id, uploaded: 0 };
    }
  }));
}

function safeEncryptedUploadSize(session: UploadSession, file: TransferFile, uploaded: number) {
  if (!session.encryption || !file.plaintextSize || uploaded === file.size) return uploaded;
  const cipherChunkSize = session.encryption.chunkSize + GCM_TAG_SIZE;
  return Math.floor(uploaded / cipherChunkSize) * cipherChunkSize;
}

async function readStorageReservations() {
  const reservationRoot = storageReservationRoot();
  await mkdir(reservationRoot, { recursive: true, mode: 0o700 });
  await chmod(reservationRoot, 0o700).catch(() => undefined);
  const entries = await readdir(reservationRoot, { withFileTypes: true });
  const activeIds = new Set<string>();
  let reservedBytes = 0;
  const now = Date.now();

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) continue;
    const id = entry.name.slice(0, -5);
    if (!STORAGE_RESERVATION_PATTERN.test(id)) continue;
    const reservationFile = storageReservationPath(id);
    try {
      const reservation = JSON.parse(await readFile(reservationFile, "utf8")) as StorageReservation;
      const updatedAt = new Date(reservation.updatedAt).getTime();
      if (reservation.id !== id
        || !Number.isSafeInteger(reservation.remainingBytes)
        || reservation.remainingBytes < 0
        || !Number.isFinite(updatedAt)) {
        await rm(reservationFile, { force: true });
        continue;
      }
      if (now - updatedAt >= STORAGE_RESERVATION_MAX_IDLE_MS) {
        await rm(reservationFile, { force: true });
        continue;
      }
      activeIds.add(id);
      reservedBytes += reservation.remainingBytes;
    } catch {
      await rm(reservationFile, { force: true }).catch(() => undefined);
    }
  }

  return { activeIds, reservedBytes };
}

async function legacyUploadReservationBytes(activeReservationIds: Set<string>) {
  const entries = await readdir(/* turbopackIgnore: true */ SHARED_ROOT, { withFileTypes: true });
  let reservedBytes = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !FOLDER_PATTERN.test(entry.name)) continue;
    try {
      const session = JSON.parse(await readFile(uploadSessionPath(entry.name), "utf8")) as UploadSession;
      if (session.storageReservationId && activeReservationIds.has(session.storageReservationId)) continue;
      const progress = await getUploadProgress(session);
      reservedBytes += session.files.reduce((sum, file, index) => {
        const remaining = Math.max(0, Number(file.size) - Number(progress[index]?.uploaded || 0));
        return sum + (Number.isSafeInteger(remaining) ? remaining : 0);
      }, 0);
    } catch {
      // Der Ordner ist vollständig oder wurde während der Prüfung entfernt.
    }
  }
  return reservedBytes;
}

async function updateStorageReservation(reservation: StorageReservation) {
  const finalPath = storageReservationPath(reservation.id);
  const temporaryPath = `${finalPath}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporaryPath, JSON.stringify(reservation), { encoding: "utf8", flag: "wx", mode: 0o600 });
    await rename(temporaryPath, finalPath);
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}

export async function appendUploadChunk(
  targetPath: string,
  temporaryPath: string,
  expectedOffset: number,
  length: number,
  uploadIdentity: { transferId: string; fileId: string },
) {
  return withKeyedStorageLock(globalStorageState.shareUploadFileQueues!, targetPath, async () => {
    const activeSession = await getUploadSession(uploadIdentity.transferId);
    const activeFile = activeSession?.files.find((file) => file.id === uploadIdentity.fileId);
    if (!activeSession || !activeFile || storedFilePath(activeSession.folderName, activeFile.storedName) !== targetPath) {
      throw new UploadFileRemovedError("Die Datei wurde aus dem Upload entfernt.");
    }
    let currentSize = 0;
    try {
      currentSize = (await stat(targetPath)).size;
    } catch (error) {
      if (!isMissingPathError(error)) throw error;
    }
    if (currentSize !== expectedOffset) throw new UploadOffsetConflictError("Upload-Position wurde zwischenzeitlich geändert.");

    const fileSystem = await statfs(SHARED_ROOT);
    const availableBytes = fileSystem.bavail * fileSystem.bsize;
    if (!Number.isSafeInteger(availableBytes) || availableBytes < length + STORAGE_RESERVE_BYTES) {
      throw new InsufficientStorageError("Auf der VPS ist nicht genug freier Speicher für diesen Dateiabschnitt.");
    }

    try {
      await pipeline(
        createReadStream(temporaryPath),
        createWriteStream(targetPath, { flags: "a", mode: 0o600 }),
      );
      const uploaded = (await stat(targetPath)).size;
      if (uploaded !== expectedOffset + length) throw new Error("Dateiabschnitt wurde nicht vollständig angehängt.");
      return uploaded;
    } catch (error) {
      await truncate(targetPath, expectedOffset).catch(() => undefined);
      throw error;
    }
  });
}

export async function reserveStorageCapacity(requiredBytes: number) {
  if (!Number.isSafeInteger(requiredBytes) || requiredBytes <= 0) {
    throw new Error("Ungültige Uploadgröße.");
  }

  return withStorageCapacityLock(async () => {
    await mkdir(SHARED_ROOT, { recursive: true });
    const reservations = await readStorageReservations();
    const legacyReservedBytes = await legacyUploadReservationBytes(reservations.activeIds);
    const fileSystem = await statfs(SHARED_ROOT);
    const availableBytes = fileSystem.bavail * fileSystem.bsize;
    const requiredTotal = requiredBytes + reservations.reservedBytes + legacyReservedBytes + STORAGE_RESERVE_BYTES;
    if (!Number.isSafeInteger(requiredTotal) || availableBytes < requiredTotal) {
      throw new InsufficientStorageError("Auf der VPS ist nicht genug freier Speicher für diese Übertragung.");
    }

    const reservation: StorageReservation = {
      id: crypto.randomUUID().replaceAll("-", ""),
      remainingBytes: requiredBytes,
      updatedAt: new Date().toISOString(),
    };
    await writeFile(storageReservationPath(reservation.id), JSON.stringify(reservation), {
      encoding: "utf8",
      flag: "wx",
      mode: 0o600,
    });
    return reservation.id;
  });
}

export async function consumeStorageReservation(id: string | undefined, consumedBytes: number) {
  if (!id || !STORAGE_RESERVATION_PATTERN.test(id) || !Number.isSafeInteger(consumedBytes) || consumedBytes <= 0) return;
  await withKeyedStorageLock(globalStorageState.shareStorageReservationQueues!, id, async () => {
    try {
      const reservation = JSON.parse(await readFile(storageReservationPath(id), "utf8")) as StorageReservation;
      reservation.remainingBytes = Math.max(0, reservation.remainingBytes - consumedBytes);
      reservation.updatedAt = new Date().toISOString();
      if (reservation.remainingBytes === 0) {
        await rm(storageReservationPath(id), { force: true });
      } else {
        await updateStorageReservation(reservation);
      }
    } catch {
      // Eine fehlende Reservierung wird über die Upload-Sitzung weiterhin berücksichtigt.
    }
  });
}

export async function releaseStorageReservation(id: string | undefined) {
  if (!id || !STORAGE_RESERVATION_PATTERN.test(id)) return;
  await withKeyedStorageLock(globalStorageState.shareStorageReservationQueues!, id, async () => {
    await rm(storageReservationPath(id), { force: true });
  });
}

export async function removeUploadFile(transferId: string, fileId: string, encryptedMetadata: string) {
  if (!FILE_ID_PATTERN.test(fileId)) return null;
  return withKeyedStorageLock(globalStorageState.shareUploadFinalizationQueues!, transferId, async () => {
    const session = await getUploadSession(transferId);
    if (!session) return null;
    const file = session.files.find((item) => item.id === fileId);
    if (!file) return { session, progress: await getUploadProgress(session, true) };
    if (session.files.length <= 1) throw new UploadLastFileError("Die letzte Datei kann nur zusammen mit dem Upload gelöscht werden.");
    if (!session.encryption) throw new Error("Die Upload-Metadaten können nicht aktualisiert werden.");

    const filePath = storedFilePath(session.folderName, file.storedName);
    let uploaded = 0;
    const nextSession = await withKeyedStorageLock(globalStorageState.shareUploadFileQueues!, filePath, async () => {
      const currentSession = await getUploadSession(transferId);
      const currentFile = currentSession?.files.find((item) => item.id === fileId);
      if (!currentSession || !currentFile) return currentSession;
      try {
        uploaded = safeEncryptedUploadSize(currentSession, currentFile, (await stat(filePath)).size);
      } catch (error) {
        if (!isMissingPathError(error)) throw error;
      }
      const updatedSession: UploadSession = {
        ...currentSession,
        files: currentSession.files.filter((item) => item.id !== fileId),
        encryption: { ...currentSession.encryption!, metadata: encryptedMetadata },
      };
      await replaceUploadSession(updatedSession);
      await rm(filePath, { force: true }).catch((error) => console.error("Removed upload file could not be deleted", error));
      return updatedSession;
    });
    if (!nextSession) return null;
    await consumeStorageReservation(session.storageReservationId, Math.max(0, file.size - uploaded));
    return { session: nextSession, progress: await getUploadProgress(nextSession, true) };
  });
}

export async function finishUploadSession(session: UploadSession) {
  await withKeyedStorageLock(globalStorageState.shareUploadFinalizationQueues!, session.id, async () => {
    const storageReservationId = session.storageReservationId;
    if (await getTransfer(session.id)) {
      await rm(uploadSessionPath(session.folderName), { force: true });
      await releaseStorageReservation(storageReservationId);
      return;
    }

    const progress = await getUploadProgress(session, true);
    if (progress.some((item, index) => item.uploaded !== session.files[index].size)) {
      throw new UploadIncompleteError("Der Upload ist noch nicht vollst\u00e4ndig.");
    }
    const manifest: TransferManifest & Pick<UploadSession, "storageReservationId" | "security"> = { ...session };
    delete manifest.storageReservationId;
    delete manifest.security;
    await writeTransferManifest(manifest);
    await rm(uploadSessionPath(session.folderName), { force: true });
    await releaseStorageReservation(storageReservationId);
  });
}

export async function prepareTransferFolder(folderName: string) {
  await mkdir(SHARED_ROOT, { recursive: true, mode: 0o700 });
  await chmod(SHARED_ROOT, 0o700).catch(() => undefined);
  const folder = transferFolder(folderName);
  await mkdir(folder, { recursive: false, mode: 0o700 });
  return folder;
}

function storedFilePath(folderName: string, storedName: string) {
  if (sanitizeFileName(storedName) !== storedName) throw new Error("Ungültiger Dateiname.");
  return path.join(/* turbopackIgnore: true */ transferFolder(folderName), storedName);
}

async function writeTransferManifest(manifest: TransferManifest) {
  const finalManifestPath = manifestPath(manifest.folderName);
  const temporaryManifestPath = `${finalManifestPath}.${crypto.randomUUID()}.tmp`;
  try {
    await writeFile(temporaryManifestPath, JSON.stringify(manifest, null, 2), { encoding: "utf8", flag: "wx", mode: 0o600 });
    await rename(temporaryManifestPath, finalManifestPath);
  } finally {
    await rm(temporaryManifestPath, { force: true }).catch(() => undefined);
  }
}

function normalizedDownloadLocations(value: unknown): Record<AccessLocationKey, number> {
  const locations: Record<AccessLocationKey, number> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return locations;
  for (const [key, count] of Object.entries(value)) {
    if (Object.keys(locations).length >= MAX_DOWNLOAD_LOCATION_BUCKETS) break;
    if (ACCESS_LOCATION_KEY_PATTERN.test(key)
      && typeof count === "number" && Number.isSafeInteger(count) && count >= 0) {
      locations[key] = count;
    }
  }
  return locations;
}

function normalizedDownloadLocationLastAt(
  value: unknown,
  locations: Record<AccessLocationKey, number>,
): Record<AccessLocationKey, string> {
  const timestamps: Record<AccessLocationKey, string> = {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return timestamps;
  for (const [key, timestamp] of Object.entries(value)) {
    if (Object.keys(timestamps).length >= MAX_DOWNLOAD_LOCATION_BUCKETS) break;
    if (!Object.hasOwn(locations, key) || typeof timestamp !== "string" || timestamp.length > 40) continue;
    const parsedTimestamp = Date.parse(timestamp);
    if (Number.isFinite(parsedTimestamp)) timestamps[key] = new Date(parsedTimestamp).toISOString();
  }
  return timestamps;
}

function currentMinuteTimestamp() {
  const now = Date.now();
  return new Date(now - (now % 60_000)).toISOString();
}

export async function incrementTransferStat(
  id: string,
  statName: "views" | "downloads",
  downloadedFileIds: readonly string[] = [],
  location?: AccessLocationKey | null,
) {
  const idMatch = TRANSFER_ID_PATTERN.exec(id);
  if (!idMatch) return false;
  const folderName = idMatch[1];
  return withKeyedStorageLock(globalStorageState.shareManifestQueues!, folderName, async () => {
    try {
      const finalManifestPath = manifestPath(folderName);
      const manifest = JSON.parse(await readFile(finalManifestPath, "utf8")) as TransferManifest;
      if (manifest.id !== id || transferIsExpired(manifest)) return false;
      manifest[statName] = Math.max(0, Number(manifest[statName]) || 0) + 1;
      if (statName === "downloads" && downloadedFileIds.length > 0) {
        const downloadedFiles = new Set(downloadedFileIds);
        manifest.files = manifest.files.map((file) => downloadedFiles.has(file.id)
          ? { ...file, downloads: Math.max(0, Number(file.downloads) || 0) + 1 }
          : file);
      }
      if (statName === "downloads" && location && ACCESS_LOCATION_KEY_PATTERN.test(location)) {
        const locations = normalizedDownloadLocations(manifest.downloadLocations);
        if (Object.hasOwn(locations, location) || Object.keys(locations).length < MAX_DOWNLOAD_LOCATION_BUCKETS) {
          const current = locations[location] ?? 0;
          locations[location] = current < Number.MAX_SAFE_INTEGER ? current + 1 : Number.MAX_SAFE_INTEGER;
          const timestamps = normalizedDownloadLocationLastAt(manifest.downloadLocationLastAt, locations);
          timestamps[location] = currentMinuteTimestamp();
          manifest.downloadLocations = locations;
          manifest.downloadLocationLastAt = timestamps;
        } else {
          manifest.downloadLocationsLimited = true;
        }
      }
      const temporaryManifestPath = `${finalManifestPath}.${crypto.randomUUID()}.tmp`;
      try {
        await writeFile(temporaryManifestPath, JSON.stringify(manifest, null, 2), {
          encoding: "utf8",
          flag: "wx",
          mode: 0o600,
        });
        await rename(temporaryManifestPath, finalManifestPath);
      } finally {
        await rm(temporaryManifestPath, { force: true }).catch(() => undefined);
      }
      return true;
    } catch {
      return false;
    }
  });
}

export async function extendTransferForAdmin(folderName: string, expectedExpiresAt: string) {
  const finalManifestPath = manifestPath(folderName);
  return withKeyedStorageLock(globalStorageState.shareManifestQueues!, folderName, async () => {
    let manifest: TransferManifest;
    try {
      manifest = JSON.parse(await readFile(finalManifestPath, "utf8")) as TransferManifest;
    } catch (error) {
      if (isMissingPathError(error)) return { status: 404 as const };
      throw error;
    }
    const expiresAt = Date.parse(manifest.expiresAt);
    const now = Date.now();
    if (!Number.isFinite(expiresAt) || expiresAt + EXPIRED_TRANSFER_RETENTION_MS <= now) {
      return { status: 410 as const };
    }
    if (manifest.expiresAt !== expectedExpiresAt) return { status: 409 as const };
    manifest.expiresAt = new Date(Math.max(now, expiresAt) + 3 * 24 * 60 * 60 * 1000).toISOString();
    const temporaryPath = `${finalManifestPath}.${crypto.randomUUID()}.tmp`;
    try {
      await writeFile(temporaryPath, JSON.stringify(manifest, null, 2), { encoding: "utf8", flag: "wx", mode: 0o600 });
      await rename(temporaryPath, finalManifestPath);
    } finally {
      await rm(temporaryPath, { force: true }).catch(() => undefined);
    }
    return { status: 200 as const, expiresAt: manifest.expiresAt };
  });
}

export async function removeTransferFolder(folderName: string) {
  let storageReservationId: string | undefined;
  try {
    const session = JSON.parse(await readFile(uploadSessionPath(folderName), "utf8")) as UploadSession;
    storageReservationId = session.storageReservationId;
  } catch {
    // Vollständige Übertragungen haben keine Upload-Sitzung mehr.
  }
  await rm(transferFolder(folderName), { recursive: true, force: true });
  await releaseStorageReservation(storageReservationId);
}

async function adminTransferFromEntry(entry: Dirent): Promise<AdminTransfer | null> {
  const folderName = entry.name;
  const folder = transferFolder(folderName);
  try {
    let metadata: TransferManifest | UploadSession | null = null;
    let complete = false;

    try {
      metadata = JSON.parse(await readFile(manifestPath(folderName), "utf8")) as TransferManifest;
      complete = true;
    } catch {
      try {
        metadata = JSON.parse(await readFile(uploadSessionPath(folderName), "utf8")) as UploadSession;
      } catch {
        metadata = null;
      }
    }

    const folderStat = await stat(/* turbopackIgnore: true */ folder);
    if (metadata) {
      const files = await Promise.all(metadata.files.map(async (file) => {
        try {
          return {
            id: file.id,
            name: file.name,
            size: (await stat(/* turbopackIgnore: true */ storedFilePath(folderName, file.storedName))).size,
            downloadCount: complete ? Math.max(0, Number(file.downloads) || 0) : 0,
          };
        } catch {
          return {
            id: file.id,
            name: file.name,
            size: 0,
            downloadCount: complete ? Math.max(0, Number(file.downloads) || 0) : 0,
          };
        }
      }));
      const expired = complete && transferIsExpired(metadata);
      const downloadLocations = complete ? normalizedDownloadLocations(metadata.downloadLocations) : {};
      return {
        folderName,
        id: complete ? metadata.id : null,
        createdAt: metadata.createdAt || folderStat.birthtime.toISOString(),
        expiresAt: metadata.expiresAt || null,
        status: complete ? (expired ? "expired" : "active") : "incomplete",
        files,
        totalSize: files.reduce((sum, file) => sum + file.size, 0),
        viewCount: complete ? Math.max(0, Number(metadata.views) || 0) : 0,
        downloadCount: complete ? Math.max(0, Number(metadata.downloads) || 0) : 0,
        downloadLocations,
        downloadLocationLastAt: complete
          ? normalizedDownloadLocationLastAt(metadata.downloadLocationLastAt, downloadLocations)
          : {},
        downloadLocationsLimited: complete && metadata.downloadLocationsLimited === true,
      };
    }

    const rawEntries = await readdir(/* turbopackIgnore: true */ folder, { withFileTypes: true });
    const files = await Promise.all(rawEntries
      .filter((file) => file.isFile() && !file.name.endsWith(".json") && !file.name.endsWith(".tmp"))
      .map(async (file) => ({
        id: null,
        name: file.name,
        size: (await stat(/* turbopackIgnore: true */ path.join(/* turbopackIgnore: true */ folder, file.name))).size,
        downloadCount: 0,
      })));
    return {
      folderName,
      id: null,
      createdAt: folderStat.birthtime.toISOString(),
      expiresAt: null,
      status: "incomplete",
      files,
      totalSize: files.reduce((sum, file) => sum + file.size, 0),
      viewCount: 0,
      downloadCount: 0,
      downloadLocations: {},
      downloadLocationLastAt: {},
      downloadLocationsLimited: false,
    };
  } catch (error) {
    if (isMissingPathError(error)) return null;
    throw error;
  }
}

export async function listTransfersForAdmin(): Promise<AdminTransfer[]> {
  await mkdir(SHARED_ROOT, { recursive: true });
  const entries = await readdir(/* turbopackIgnore: true */ SHARED_ROOT, { withFileTypes: true });
  const transfers = await Promise.all(entries
    .filter((entry) => entry.isDirectory() && FOLDER_PATTERN.test(entry.name))
    .map(adminTransferFromEntry));

  return transfers
    .filter((transfer): transfer is AdminTransfer => transfer !== null)
    .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
}

export async function getOperationsForAdmin() {
  const [storage, cleanup] = await Promise.all([
    readStorageSummary({ sharedRoot: SHARED_ROOT, reserveBytes: STORAGE_RESERVE_BYTES }).catch(() => null),
    readCleanupSummary({ sharedRoot: SHARED_ROOT }),
  ]);
  return { checkedAt: new Date().toISOString(), storage, cleanup };
}

export async function countIncompleteUploadSessions(ownerKey?: string) {
  await mkdir(SHARED_ROOT, { recursive: true, mode: 0o700 });
  const entries = await readdir(/* turbopackIgnore: true */ SHARED_ROOT, { withFileTypes: true });
  let count = 0;
  for (const entry of entries) {
    if (!entry.isDirectory() || !FOLDER_PATTERN.test(entry.name)) continue;
    try {
      const session = JSON.parse(await readFile(uploadSessionPath(entry.name), "utf8")) as UploadSession;
      if (!ownerKey || session.security?.ownerKey === ownerKey) count += 1;
    } catch {
      // Vollständige oder gleichzeitig entfernte Übertragungen zählen nicht.
    }
  }
  return count;
}

export async function getStoredFile(manifest: TransferManifest, fileId: string) {
  if (!FILE_ID_PATTERN.test(fileId)) return null;
  const file = manifest.files.find((item) => item.id === fileId);
  if (!file) return null;
  const filePath = storedFilePath(manifest.folderName, file.storedName);
  try {
    const fileStat = await stat(/* turbopackIgnore: true */ filePath);
    return { path: filePath, size: fileStat.size };
  } catch {
    return null;
  }
}

export function transferIsExpired(manifest: TransferManifest) {
  return new Date(manifest.expiresAt).getTime() <= Date.now();
}

export async function deleteTransfer(manifest: TransferManifest) {
  await rm(transferFolder(manifest.folderName), { recursive: true, force: true });
}

export async function cleanupExpiredTransfers() {
  await cleanupTransfersAtRoot({ sharedRoot: SHARED_ROOT });
}
