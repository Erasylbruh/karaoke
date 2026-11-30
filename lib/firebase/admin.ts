/**
 * Firebase Admin SDK singleton (server-only).
 *
 * Credentials resolution order:
 * 1. Emulator mode (`FIRESTORE_EMULATOR_HOST` or `FIREBASE_AUTH_EMULATOR_HOST`) -> projectId only.
 * 2. `FIREBASE_SERVICE_ACCOUNT_JSON` -> full service account JSON string.
 * 3. `FIREBASE_CLIENT_EMAIL` + `FIREBASE_PRIVATE_KEY` (replacing escaped `\n`).
 */
import { cert, getApp, getApps, initializeApp, type App, type ServiceAccount } from 'firebase-admin/app';
import { getAuth, type Auth } from 'firebase-admin/auth';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';

const DEFAULT_PROJECT_ID = process.env.NEXT_PUBLIC_FIREBASE_PROJECT_ID || 'karaoke-craft';

interface ParsedServiceAccount {
  projectId: string;
  clientEmail: string;
  privateKey: string;
}

function parseServiceAccount(): ParsedServiceAccount | null {
  const rawJson = process.env.FIREBASE_SERVICE_ACCOUNT_JSON?.trim();
  if (rawJson) {
    const parsed = JSON.parse(rawJson) as {
      project_id?: string;
      projectId?: string;
      client_email?: string;
      clientEmail?: string;
      private_key?: string;
      privateKey?: string;
    };
    const clientEmail = (parsed.client_email || parsed.clientEmail || '').trim();
    const privateKey = (parsed.private_key || parsed.privateKey || '').replace(/\\n/g, '\n');
    const projectId = (parsed.project_id || parsed.projectId || DEFAULT_PROJECT_ID).trim();
    if (!clientEmail || !privateKey) {
      throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON is missing client_email or private_key');
    }
    return { projectId, clientEmail, privateKey };
  }

  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL?.trim();
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n');
  if (clientEmail && privateKey) {
    return { projectId: DEFAULT_PROJECT_ID, clientEmail, privateKey };
  }
  return null;
}

export function isEmulatorEnvironment(): boolean {
  return !!(process.env.FIRESTORE_EMULATOR_HOST || process.env.FIREBASE_AUTH_EMULATOR_HOST);
}

export function hasAdminConfig(): boolean {
  if (isEmulatorEnvironment()) return true;
  try {
    return parseServiceAccount() !== null;
  } catch {
    return false;
  }
}

const globalForAdmin = globalThis as typeof globalThis & {
  __karaokeAdminApp?: App;
  __karaokeAdminAuth?: Auth;
  __karaokeAdminDb?: Firestore;
};

export function getAdminApp(): App {
  if (globalForAdmin.__karaokeAdminApp) return globalForAdmin.__karaokeAdminApp;
  if (getApps().length > 0) {
    const existing = getApp();
    globalForAdmin.__karaokeAdminApp = existing;
    return existing;
  }

  const creds = parseServiceAccount();
  let app: App;
  if (creds) {
    const sa: ServiceAccount = {
      projectId: creds.projectId,
      clientEmail: creds.clientEmail,
      privateKey: creds.privateKey,
    };
    app = initializeApp({
      credential: cert(sa),
      projectId: creds.projectId,
    });
  } else if (isEmulatorEnvironment()) {
    app = initializeApp({ projectId: DEFAULT_PROJECT_ID });
  } else {
    throw new Error(
      'Firebase Admin SDK не настроен: задайте FIREBASE_SERVICE_ACCOUNT_JSON или FIREBASE_CLIENT_EMAIL + FIREBASE_PRIVATE_KEY.'
    );
  }

  globalForAdmin.__karaokeAdminApp = app;
  return app;
}

export function getAdminAuth(): Auth {
  if (!globalForAdmin.__karaokeAdminAuth) {
    globalForAdmin.__karaokeAdminAuth = getAuth(getAdminApp());
  }
  return globalForAdmin.__karaokeAdminAuth;
}

export function getAdminDb(): Firestore {
  if (!globalForAdmin.__karaokeAdminDb) {
    const db = getFirestore(getAdminApp());
    try {
      db.settings({ ignoreUndefinedProperties: true });
    } catch {
      /* ignore if already initialized */
    }
    globalForAdmin.__karaokeAdminDb = db;
  }
  return globalForAdmin.__karaokeAdminDb;
}
