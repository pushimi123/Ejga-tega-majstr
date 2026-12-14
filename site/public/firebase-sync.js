// Client-side Firebase Auth (Google) and Firestore cloud persistence & cross-instance sync.
import { initializeApp, getApps, getApp } from "https://www.gstatic.com/firebasejs/11.4.0/firebase-app.js";
import {
  getAuth,
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  signOut,
} from "https://www.gstatic.com/firebasejs/11.4.0/firebase-auth.js";
import {
  collection,
  doc,
  getDoc,
  getDocFromServer,
  getDocs,
  getFirestore,
  limit,
  onSnapshot,
  query,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
} from "https://www.gstatic.com/firebasejs/11.4.0/firebase-firestore.js";

export const OperationType = Object.freeze({
  CREATE: "create",
  UPDATE: "update",
  DELETE: "delete",
  LIST: "list",
  GET: "get",
  WRITE: "write",
});

let app = null;
let auth = null;
let db = null;
let googleProvider = null;
let currentUser = null;
let authReady = false;
let initPromise = null;
let syncInFlight = false;
let lastPushedSignature = "";
let lastKnownSyncSeq = 0;
let unsubPortfolio = null;
let onRemoteChange = null;
let onStatusChange = null;

const SOURCE_ID = (typeof location !== "undefined" ? location.host : "browser").slice(0, 64) || "browser";

function handleFirestoreError(error, operationType, path) {
  const errInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth?.currentUser?.uid,
      email: auth?.currentUser?.email,
      emailVerified: auth?.currentUser?.emailVerified,
      isAnonymous: auth?.currentUser?.isAnonymous,
      tenantId: auth?.currentUser?.tenantId,
      providerInfo:
        auth?.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error("Firestore Error: ", JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

async function testConnection() {
  try {
    await getDocFromServer(doc(db, "test", "connection"));
  } catch (error) {
    if (error instanceof Error && error.message.includes("the client is offline")) {
      console.error("Please check your Firebase configuration.");
    }
  }
}

const clamp = (val, min, max) => Math.min(max, Math.max(min, Number(val)));
const str = (val, max) => String(val ?? "").slice(0, max);

function buildPortfolioPayload(uid, user, summary, syncSeq, includeCreatedAt = false) {
  const payload = {
    ownerId: uid,
    cash: clamp(summary.cash ?? 0, 0, 1000000),
    realized: clamp(summary.realized ?? 0, -1000000, 1000000),
    equity: clamp(summary.equity ?? summary.cash ?? 0, 0, 1000000),
    startingBankroll: clamp(summary.starting_bankroll ?? 20, 1, 1000000),
    paused: Boolean(summary.paused),
    beta: clamp(summary.beta ?? 1, 0.05, 20),
    syncSeq: Math.max(0, Math.floor(Number(syncSeq) || 0)),
    lastSource: SOURCE_ID,
    updatedAt: serverTimestamp(),
  };
  if (user?.email) payload.email = str(user.email, 200);
  if (user?.displayName) payload.displayName = str(user.displayName, 128);
  if (includeCreatedAt) payload.createdAt = serverTimestamp();
  return payload;
}

function buildBetPayload(uid, b) {
  const payload = {
    ownerId: uid,
    betId: str(b.bet_id, 128),
    createdAtStr: str(b.created_at || new Date().toISOString(), 40),
    eventTicker: str(b.event_ticker, 128),
    marketTicker: str(b.market_ticker, 128),
    tour: str(b.tour || "ATP", 32),
    eventTitle: str(b.event_title || b.event_ticker, 200),
    player: str(b.player || "", 120),
    side: b.side === "no" ? "no" : "yes",
    strategy: str(b.strategy || "model", 32),
    price: clamp(b.price ?? 0.5, 0.0001, 0.9999),
    contracts: clamp(b.contracts ?? 1, 0.0001, 1000000),
    cost: clamp(b.cost ?? 0, 0, 1000000),
    fee: clamp(b.fee ?? 0, 0, 100000),
    status: b.status === "settled" || b.status === "sold" ? b.status : "open",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  if (b.arb_group) payload.arbGroup = str(b.arb_group, 128);
  if (b.model_prob !== null && b.model_prob !== undefined) {
    payload.modelProb = clamp(b.model_prob, 0, 1);
  }
  if (b.edge !== null && b.edge !== undefined) {
    payload.edge = clamp(b.edge, -1, 1);
  }
  if (b.payout !== null && b.payout !== undefined) {
    payload.payout = clamp(b.payout, 0, 1000000);
  }
  if (b.pnl !== null && b.pnl !== undefined) {
    payload.pnl = clamp(b.pnl, -1000000, 1000000);
  }
  if (b.settled_at) payload.settledAtStr = str(b.settled_at, 40);
  return payload;
}

function buildLedgerPayload(uid, entry) {
  const allowedKind = new Set(["deposit", "bet", "settle", "sell"]);
  return {
    ownerId: uid,
    entryId: str(entry.entry_id, 128),
    tsStr: str(entry.ts || new Date().toISOString(), 40),
    kind: allowedKind.has(entry.kind) ? entry.kind : "deposit",
    amount: clamp(entry.amount ?? 0, -1000000, 1000000),
    balance: clamp(entry.balance ?? 0, -1000000, 1000000),
    note: str(entry.note || "", 300),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
}

function buildSnapshotPayload(uid, snap) {
  return {
    ownerId: uid,
    snapId: str(snap.snap_id, 128),
    tsStr: str(snap.ts || new Date().toISOString(), 40),
    cash: clamp(snap.cash ?? 0, 0, 1000000),
    equity: clamp(snap.equity ?? 0, 0, 1000000),
    openExposure: clamp(snap.open_exposure ?? 0, 0, 1000000),
    realized: clamp(snap.realized ?? 0, -1000000, 1000000),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
}

function buildPredictionPayload(uid, pred) {
  const payload = {
    ownerId: uid,
    predId: str(pred.pred_id, 128),
    marketTicker: str(pred.market_ticker, 128),
    eventTicker: str(pred.event_ticker, 128),
    tour: str(pred.tour || "ATP", 32),
    eventTitle: str(pred.event_title || pred.event_ticker, 200),
    player: str(pred.player || "", 120),
    opponent: str(pred.opponent || "", 120),
    sideSkillDiff: clamp(pred.side_skill_diff ?? 0, -5000, 5000),
    modelProb: clamp(pred.model_prob ?? 0.5, 0, 1),
    marketPrice: clamp(pred.market_price ?? 50, 0, 100),
    outcome: pred.outcome ? 1 : 0,
    resolvedAtStr: str(pred.resolved_at || new Date().toISOString(), 40),
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  };
  if (pred.close_time) payload.closeTime = str(pred.close_time, 40);
  if (pred.match_time) payload.matchTime = str(pred.match_time, 40);
  if (pred.updated_at) payload.updatedAtStr = str(pred.updated_at, 40);
  return payload;
}

async function fetchCloudSubcollection(uid, subName) {
  const colPath = `users/${uid}/${subName}`;
  try {
    const q = query(collection(db, "users", uid, subName), where("ownerId", "==", uid), limit(400));
    const snap = await getDocs(q);
    const out = new Map();
    for (const d of snap.docs) {
      out.set(d.id, d.data());
    }
    return out;
  } catch (error) {
    handleFirestoreError(error, OperationType.LIST, colPath);
  }
}

async function commitBatches(ops) {
  for (let i = 0; i < ops.length; i += 350) {
    const chunk = ops.slice(i, i + 350);
    const batch = writeBatch(db);
    for (const op of chunk) {
      if (op.type === "set") batch.set(op.ref, op.data);
      else if (op.type === "update") batch.update(op.ref, op.data);
    }
    try {
      await batch.commit();
    } catch (error) {
      handleFirestoreError(error, OperationType.WRITE, chunk[0]?.path || "users");
    }
  }
}

function stateSignature(localData) {
  const s = localData?.summary || {};
  const lastSnapTs = localData?.snapshots?.length ? localData.snapshots[localData.snapshots.length - 1].ts : "";
  return `${s.bet_count}|${s.settled_count}|${s.cash}|${s.paused}|${lastSnapTs}|${s.pred_count}`;
}

export async function syncWithCloud(options = {}) {
  if (!authReady || !currentUser || !db || syncInFlight) return null;
  if (!currentUser.emailVerified) return null;
  syncInFlight = true;
  const uid = currentUser.uid;
  try {
    onStatusChange?.({ signedIn: true, syncing: true, user: currentUser });
    const userRef = doc(db, "users", uid);
    let userSnap;
    try {
      userSnap = await getDoc(userRef);
    } catch (error) {
      handleFirestoreError(error, OperationType.GET, `users/${uid}`);
    }

    let localRes = await fetch("/api/sync/export", { cache: "no-store" });
    if (!localRes.ok) throw new Error(`export HTTP ${localRes.status}`);
    let localData = await localRes.json();

    let cloudBets = new Map();
    let cloudLedger = new Map();
    let cloudSnaps = new Map();
    let cloudPreds = new Map();
    const profileExists = userSnap.exists();
    const profileData = profileExists ? userSnap.data() : null;

    if (profileExists) {
      [cloudBets, cloudLedger, cloudSnaps, cloudPreds] = await Promise.all([
        fetchCloudSubcollection(uid, "bets"),
        fetchCloudSubcollection(uid, "ledger"),
        fetchCloudSubcollection(uid, "snapshots"),
        fetchCloudSubcollection(uid, "predictions"),
      ]);

      // Step A: Restore any cloud bets/ledger/snapshots/predictions missing or stale locally.
      const localBetMap = new Map((localData.bets || []).map((b) => [b.bet_id, b]));
      const localLedgerIds = new Set((localData.ledger || []).map((l) => l.entry_id));
      const localSnapIds = new Set((localData.snapshots || []).map((s) => s.snap_id));
      const localPredIds = new Set((localData.predictions || []).map((p) => p.pred_id));

      const missingBets = [];
      for (const [id, cb] of cloudBets) {
        const lb = localBetMap.get(id);
        if (!lb || (lb.status === "open" && (cb.status === "settled" || cb.status === "sold"))) {
          missingBets.push(cb);
        }
      }
      const missingLedger = [];
      for (const [id, cl] of cloudLedger) {
        if (!localLedgerIds.has(id)) missingLedger.push(cl);
      }
      const missingSnaps = [];
      for (const [id, cs] of cloudSnaps) {
        if (!localSnapIds.has(id)) missingSnaps.push(cs);
      }
      const missingPreds = [];
      for (const [id, cp] of cloudPreds) {
        if (!localPredIds.has(id)) missingPreds.push(cp);
      }

      if (missingBets.length || missingLedger.length || missingSnaps.length || missingPreds.length) {
        const restoreRes = await fetch("/api/sync/restore", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            bets: missingBets,
            ledger: missingLedger,
            snapshots: missingSnaps,
            predictions: missingPreds,
            profile: profileData,
            applyPaused: (localData.bets || []).length === 0 || Boolean(options.fromRemoteUpdate),
          }),
        });
        if (restoreRes.ok) {
          const restored = await restoreRes.json();
          if (restored.bets_added || restored.bets_updated || restored.snapshots_added || restored.preds_added) {
            onRemoteChange?.();
          }
          localRes = await fetch("/api/sync/export", { cache: "no-store" });
          if (localRes.ok) localData = await localRes.json();
        }
      }
    }

    // Step B: Ensure root portfolio document exists first (Master Gate).
    const prevSeq = profileData ? Number(profileData.syncSeq) || 0 : 0;
    const ops = [];

    for (const b of localData.bets || []) {
      const cb = cloudBets.get(b.bet_id);
      if (!cb) {
        ops.push({
          type: "set",
          path: `users/${uid}/bets/${b.bet_id}`,
          ref: doc(db, "users", uid, "bets", b.bet_id),
          data: buildBetPayload(uid, b),
        });
      } else if (cb.status === "open" && (b.status === "settled" || b.status === "sold")) {
        ops.push({
          type: "update",
          path: `users/${uid}/bets/${b.bet_id}`,
          ref: doc(db, "users", uid, "bets", b.bet_id),
          data: {
            status: b.status,
            payout: clamp(b.payout ?? 0, 0, 1000000),
            pnl: clamp(b.pnl ?? 0, -1000000, 1000000),
            settledAtStr: str(b.settled_at || new Date().toISOString(), 40),
            updatedAt: serverTimestamp(),
          },
        });
      }
    }

    for (const entry of localData.ledger || []) {
      if (!cloudLedger.has(entry.entry_id)) {
        ops.push({
          type: "set",
          path: `users/${uid}/ledger/${entry.entry_id}`,
          ref: doc(db, "users", uid, "ledger", entry.entry_id),
          data: buildLedgerPayload(uid, entry),
        });
      }
    }

    for (const snap of localData.snapshots || []) {
      if (!cloudSnaps.has(snap.snap_id)) {
        ops.push({
          type: "set",
          path: `users/${uid}/snapshots/${snap.snap_id}`,
          ref: doc(db, "users", uid, "snapshots", snap.snap_id),
          data: buildSnapshotPayload(uid, snap),
        });
      }
    }

    for (const pred of localData.predictions || []) {
      if (!cloudPreds.has(pred.pred_id)) {
        ops.push({
          type: "set",
          path: `users/${uid}/predictions/${pred.pred_id}`,
          ref: doc(db, "users", uid, "predictions", pred.pred_id),
          data: buildPredictionPayload(uid, pred),
        });
      }
    }

    const sig = stateSignature(localData);
    if (!profileExists) {
      const nextSeq = 1;
      try {
        await setDoc(userRef, buildPortfolioPayload(uid, currentUser, localData.summary, nextSeq, true));
        lastKnownSyncSeq = nextSeq;
      } catch (error) {
        handleFirestoreError(error, OperationType.CREATE, `users/${uid}`);
      }
    }

    if (ops.length) {
      await commitBatches(ops);
    }

    if (profileExists && (ops.length > 0 || sig !== lastPushedSignature)) {
      const nextSeq = prevSeq + 1;
      try {
        await updateDoc(userRef, buildPortfolioPayload(uid, currentUser, localData.summary, nextSeq, false));
        lastKnownSyncSeq = nextSeq;
      } catch (error) {
        handleFirestoreError(error, OperationType.UPDATE, `users/${uid}`);
      }
    }

    lastPushedSignature = sig;
    onStatusChange?.({ signedIn: true, syncing: false, synced: true, user: currentUser });
    return localData;
  } finally {
    syncInFlight = false;
  }
}

function attachPortfolioListener(uid) {
  if (unsubPortfolio) {
    unsubPortfolio();
    unsubPortfolio = null;
  }
  const path = `users/${uid}`;
  unsubPortfolio = onSnapshot(
    doc(db, "users", uid),
    (snap) => {
      if (!snap.exists()) return;
      const data = snap.data();
      const seq = Number(data.syncSeq) || 0;
      if (seq > lastKnownSyncSeq && data.lastSource !== SOURCE_ID) {
        lastKnownSyncSeq = seq;
        syncWithCloud({ fromRemoteUpdate: true }).catch((err) => console.warn("Cloud pull failed:", err.message));
      }
    },
    (error) => {
      handleFirestoreError(error, OperationType.GET, path);
    }
  );
}

export async function initFirebaseSync({ onRemoteUpdate, onAuthStatus } = {}) {
  onRemoteChange = onRemoteUpdate || null;
  onStatusChange = onAuthStatus || null;
  if (initPromise) return initPromise;

  initPromise = (async () => {
    const res = await fetch("/firebase-applet-config.json", { cache: "no-store" });
    if (!res.ok) throw new Error(`Firebase config HTTP ${res.status}`);
    const firebaseConfig = await res.json();
    app = getApps().length ? getApp() : initializeApp(firebaseConfig);
    db = getFirestore(app, firebaseConfig.firestoreDatabaseId);
    auth = getAuth(app);
    googleProvider = new GoogleAuthProvider();
    if (typeof window !== "undefined") {
      testConnection();
    }

    onAuthStateChanged(auth, (user) => {
      authReady = true;
      currentUser = user;
      if (unsubPortfolio) {
        unsubPortfolio();
        unsubPortfolio = null;
      }
      lastPushedSignature = "";
      lastKnownSyncSeq = 0;
      if (user) {
        attachPortfolioListener(user.uid);
        onStatusChange?.({ signedIn: true, syncing: true, user });
        syncWithCloud().catch((err) => {
          console.error(err);
          onStatusChange?.({ signedIn: true, syncing: false, error: err.message, user });
        });
      } else {
        onStatusChange?.({ signedIn: false, syncing: false, user: null });
      }
    });
  })();

  return initPromise;
}

export async function signInCloud() {
  if (!auth || !googleProvider) await initFirebaseSync();
  return signInWithPopup(auth, googleProvider);
}

export async function signOutCloud() {
  if (!auth) return;
  if (unsubPortfolio) {
    unsubPortfolio();
    unsubPortfolio = null;
  }
  return signOut(auth);
}

export function notifyStateRendered(state) {
  if (!authReady || !currentUser || syncInFlight) return;
  const b = state?.bankroll || {};
  const curve = state?.equity_curve || [];
  const lastSnapTs = curve.length ? curve[curve.length - 1].ts : "";
  const sig = `${b.total_bets}|${b.settled_bets}|${b.cash}|${state.paused}|${lastSnapTs}|${
    state?.learning?.samples || 0
  }`;
  if (sig !== lastPushedSignature) {
    syncWithCloud().catch((err) => console.warn("Incremental cloud sync skipped:", err.message));
  }
}

export function isCloudSignedIn() {
  return Boolean(authReady && currentUser);
}
