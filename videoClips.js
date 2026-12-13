// ============================================================
// VIDEO CLIPS - "צור סרטון" button
// ============================================================
//
// Connects Postly to the video engine (postly-video on Render).
//
//   POST /video-clips        start a video (Pro / Business / owner only)
//   GET  /video-clips/:id    status of one video (owner of the video only)
//   GET  /video-clips        the user's 10 latest videos
//
// Rules (roadmap v55 + decisions of 24.11):
//   - Only plan "pro" / "business" (or role "owner") can make a video.
//   - 5 seconds = 7 credits, 8 seconds = 11 credits. Owner pays 0.
//   - Credits are RESERVED when the video starts (so the same credits can't
//     start two videos) and RETURNED once if the video fails.
//     Net result = the existing rule: failure costs nothing.
//   - Mandatory consent "the product is shown correctly", and when people
//     stay in the photo (people=keep) also "I have consent from the people".
//     The consent is stored with every video job (who, when, what).
//   - Max 2 videos in preparation per user at the same time.
//   - The SERVER follows the engine until the end - even if the app was
//     closed - saves the video to Firebase Storage (videos/), or refunds.
//     After a restart it picks up the jobs that were still in preparation.
//   - Storage: bucket lifecycle deletes videos/ after 7 days. The app gets a
//     signed link that is valid for 1 hour, only for the owner of the video.
//
// Reliability (v2, after review 25.11):
//   - Every call to the engine has a time limit (no stuck request).
//   - Any temporary error (engine or Firestore) inside the watcher is
//     retried on the next round - the watcher never stops by itself
//     before the job is ready / failed / timed out.
//   - A sweep every 5 minutes picks up any job in preparation that has no
//     active watcher (safety net), and the same runs at server start.
//
// No lost paid video (v3, needs engine 6z2):
//   - Every video gets a fixed request id (= our job id), saved BEFORE the
//     engine is called and sent to the engine as request_id. Engine 6z2
//     never starts two videos for the same request id.
//   - Credits are refunded ONLY after the engine answered clearly that it has
//     no video for this request (404 on the request id lookup) or that the
//     video failed. Any other start problem (500, timeout, no network, server
//     restart before the engine id was saved) -> we ask the engine by request
//     id; if it has the video we keep following it.
//   - No answer from the engine is not proof: we keep trying. Only after
//     NO_ANSWER_REFUND_MS (24 h) with no answer at all, the credits are
//     refunded and the job is marked manualCheck for the owner.
//   - Engine 6z1 has no request id lookup: then the video routes answer 503
//     (feature off). Checked before EVERY start (no cache), and the start
//     answer itself must echo our request_id; if it does not, the engine is
//     treated as old and the feature turns off for the next starts.
//   - (v4) Credits are never refunded while the engine says "processing".
//     After PROCESSING_ALERT_MS (1 h) the job is only marked manualCheck.
//   - (v5) Every time a job becomes manualCheck the owner gets ONE email
//     (notifyAdmin = sendAdminNotification from index.js): video id, user,
//     engine id, credits and the reason. The flag is set in a transaction
//     only if it was not set before, so there is exactly one email per video,
//     even with many watcher rounds or several server processes.
//   - (v6, 26.11) When the engine says the fal balance/quota is used up
//     (error_code "provider_quota", engine 6z4), the job is refunded as usual
//     and THEN the owner gets an email - at most one per hour (counted in this
//     server's memory: a restart can send one more). The email can never
//     block or undo the refund. The user still sees the same neutral message.
//   - (v6) POST /video-clips/test-admin-email (owner only): sends one test
//     email through the same notifyAdmin, to check that emails leave Render.
//   - (v4) "ready", "failed + refund" and "engine id found" are written in
//     transactions that first check the job is still "processing", so two
//     server processes can never both refund and deliver the same video.
//
// If VIDEO_ENGINE_URL / VIDEO_ENGINE_API_KEY are missing, the routes answer
// 503 and nothing else in the server is affected.
//
// v7 (10.12, plan formats-connect-plan v11): two formats, 9:16 and 16:9.
//   - aspect "9:16" (default, or no field) works EXACTLY as v6: the same engine
//     route (/api/v1/clips), the same request body, no new reads or writes
//     except the stored "aspect" / measured size on the job.
//   - aspect "16:9" goes to the engine route /api/v1/clips-tracked (engine
//     6z15d), which reports a per-request provider record (provider_requests).
//     Any other aspect (also "1:1") -> 400 BAD_ASPECT before any charge.
//   - Env switch VIDEO_LANDSCAPE: empty / "on" = 16:9 offered, anything else = off.
//   - GET /video-clips/formats tells the app which formats to show.
//   - The delivered file is measured (MP4 header, Node Buffer only). If a 16:9
//     video came out in another shape: one refund, the video stays with the
//     user, 16:9 is blocked for everyone (videoSettings/landscape) until the
//     owner unblocks it, and the owner gets an email.
//   - At most LANDSCAPE_SLOTS (1) 16:9 job at the engine at any time, for all
//     users together (landscapeSlots/slot-N, taken inside the charge
//     transaction). A slot is released only after the job was delivered or
//     refunded here AND the engine's provider record is final, reliable and has
//     no request that may still run at a provider. Anything else: the slot stays
//     taken until the owner checks (one email).
//   - v7b (review 10.12): only a missing "aspect" field means 9:16; an empty or any other value -> 400.
//     Before a slot is released the engine answer must be about THIS job (engine id + request_id) and
//     say "ready" / "failed" the same way the job ended here; "processing" waits, anything else holds.
//
// v8 (13.12, plan effects-user-choice v2): the user's choice "add special effects" (engine 6z16d).
//   - Field "effects" not sent, or "false" = EXACTLY v7b: the same engine body (no "effects" field), the same
//     job document (no new field).
//   - "true" = the engine gets effects=1; the job stores effectsRequested: true. When the video is ready, the
//     effects that went into the DELIVERED clip (engine field "effects") are stored as effectsApplied; an
//     engine answer without a valid list -> effectsApplied: null (unknown).
//   - Any other value ("1", "", "yes", ...) -> 400 BAD_EFFECTS, before any charge, document or engine call.
//   - Credits, plans, formats, the 16:9 slot, refunds, emails and Storage do not change.
// ============================================================

export const VIDEO_CREDITS = { 5: 7, 8: 11 };
export const VIDEO_PLANS = ["pro", "business"];
export const MAX_ACTIVE_VIDEOS_PER_USER = 2;
export const SIGNED_URL_MS = 60 * 60 * 1000;
export const ENGINE_TIMEOUT_MS = { start: 60000, status: 20000, video: 120000 };
export const SWEEP_MS = 5 * 60 * 1000;
export const START_GRACE_MS = 2 * 60 * 1000;          // wait before asking about an unclear start
export const PROCESSING_ALERT_MS = 60 * 60 * 1000;     // engine says "processing" this long -> manualCheck (no refund)
export const NO_ANSWER_REFUND_MS = 24 * 60 * 60 * 1000; // no answer at all from the engine
export const QUOTA_EMAIL_EVERY_MS = 60 * 60 * 1000;    // v6: at most one "fal balance used up" email per hour

// v7: formats
export const CLIP_ASPECTS = ["9:16", "16:9"];
export const LANDSCAPE_SLOTS = 1;                         // N: 16:9 jobs at the engine at the same time (all users)
export const FORMAT_FAIL_STREAK_MAX = 3;                  // after 3 FORMAT_FAIL in a row the slot stays taken
export const LEDGER_FINAL_WAIT_MS = 10 * 60 * 1000;       // wait this long for a final provider record
export const LEDGER_SENDING_WAIT_MS = 5 * 60 * 1000;      // wait this long for "sending" (ask_once) to close
export const ASPECT_TOLERANCE = 0.005;                    // 0.5 %: 4:3 is NOT 16:9
// The engine's exact message when it cannot prepare the photo for the format (engine pipeline.py, 6z12+).
// Raised BEFORE any video request is sent to a provider.
export const FORMAT_FAIL_MESSAGE = "הסרטון לא נוצר: לא הצלחנו להכין את התמונה לפורמט שנבחר. אפשר לנסות פורמט אנכי";
export const FORMAT_REFUND_NOTE = "הסרטון לא נוצר בפורמט האופקי שביקשת. הוא נשאר אצלך, והקרדיטים הוחזרו לחשבון שלך";
export const LANDSCAPE_UNAVAILABLE_MSG = "הפורמט האופקי לא זמין כרגע. אפשר ליצור סרטון אנכי";
export const LANDSCAPE_BUSY_MSG = "כרגע יש עומס בסרטונים אופקיים. נסה שוב בעוד כמה דקות, או צור סרטון אנכי";

const JOBS = "videoJobs";
const SETTINGS = "videoSettings";
const SLOTS = "landscapeSlots";

// ---------- v7: measure the delivered MP4 (Node Buffer only, never throws) ----------
// Reads width / height of the video track from its "tkhd" box (track whose "hdlr" is "vide").
// A 90 / 270 degree rotation matrix swaps width and height. Returns null when it cannot be read.
export function measureMp4(buf) {
  try {
    if (!Buffer.isBuffer(buf) || buf.length < 16) return null;
    const boxes = (start, end) => {
      const out = [];
      let i = start;
      while (i + 8 <= end) {
        let size = buf.readUInt32BE(i);
        const type = buf.toString("latin1", i + 4, i + 8);
        let head = 8;
        if (size === 1) {
          if (i + 16 > end) break;
          const big = buf.readBigUInt64BE(i + 8);
          if (big > BigInt(end - i)) break;
          size = Number(big);
          head = 16;
        } else if (size === 0) {
          size = end - i;
        }
        if (size < head || i + size > end) break;
        out.push({ type, start: i + head, end: i + size });
        i += size;
      }
      return out;
    };
    const moov = boxes(0, buf.length).find((b) => b.type === "moov");
    if (!moov) return null;
    for (const trak of boxes(moov.start, moov.end).filter((b) => b.type === "trak")) {
      const kids = boxes(trak.start, trak.end);
      const mdia = kids.find((b) => b.type === "mdia");
      const tkhd = kids.find((b) => b.type === "tkhd");
      if (!mdia || !tkhd) continue;
      const hdlr = boxes(mdia.start, mdia.end).find((b) => b.type === "hdlr");
      if (!hdlr || hdlr.end - hdlr.start < 12) continue;
      if (buf.toString("latin1", hdlr.start + 8, hdlr.start + 12) !== "vide") continue;
      if (tkhd.end - tkhd.start < 84) return null;
      let w = buf.readUInt32BE(tkhd.end - 8) / 65536;
      let h = buf.readUInt32BE(tkhd.end - 4) / 65536;
      const m = tkhd.end - 44;                          // 3x3 matrix (36 bytes) before width / height
      const a = buf.readInt32BE(m), b = buf.readInt32BE(m + 4), c = buf.readInt32BE(m + 12), d = buf.readInt32BE(m + 16);
      if (a === 0 && d === 0 && b !== 0 && c !== 0) [w, h] = [h, w];  // rotated 90 / 270
      if (!(w > 0 && h > 0) || !Number.isFinite(w) || !Number.isFinite(h)) return null;
      return { width: Math.round(w), height: Math.round(h) };
    }
    return null;
  } catch {
    return null;
  }
}

// "16:9" | "9:16" | "1:1" | "other" | "unknown" - by the real ratio, within ASPECT_TOLERANCE.
export function classifyAspect(size) {
  if (!size || !(size.width > 0) || !(size.height > 0)) return "unknown";
  const r = size.width / size.height;
  const near = (target) => Math.abs(r / target - 1) <= ASPECT_TOLERANCE;
  if (near(16 / 9)) return "16:9";
  if (near(9 / 16)) return "9:16";
  if (near(1)) return "1:1";
  return "other";
}

// v8: what went into the delivered clip, from the engine view (6z16d). Only an array of short strings is trusted.
export function readEffectsApplied(v) {
  if (!Array.isArray(v) || v.length > 5) return null;
  if (!v.every((e) => typeof e === "string" && e.length > 0 && e.length <= 40)) return null;
  return v.slice();
}

// v7: the engine's provider record must be EXACTLY this shape to be trusted. Anything missing / wrong -> null.
const LEDGER_COUNTS = ["sending", "not_sent", "open", "closed", "unknown"];
export function readProviderRecord(pr) {
  if (!pr || typeof pr !== "object" || Array.isArray(pr)) return null;
  if (typeof pr.tracked !== "boolean" || typeof pr.final !== "boolean") return null;
  if (!Number.isInteger(pr.version) || pr.version < 1) return null;
  for (const k of LEDGER_COUNTS) if (!Number.isInteger(pr[k]) || pr[k] < 0) return null;
  return { tracked: pr.tracked, final: pr.final, version: pr.version, sending: pr.sending, not_sent: pr.not_sent,
    open: pr.open, closed: pr.closed, unknown: pr.unknown };
}

function isTrue(v) {
  return v === true || v === "true" || v === "1" || v === 1;
}

export function registerVideoRoutes({
  app,
  db,
  getBucket,
  requireAuth,
  upload,
  fetchImpl,
  FormDataImpl,
  readFile,
  removeFile,
  env = process.env,
  pollMs = 15000,
  timeoutMs = PROCESSING_ALERT_MS,
  startGraceMs = START_GRACE_MS,
  noAnswerRefundMs = NO_ANSWER_REFUND_MS,
  now = () => Date.now(),
  log = console.log,
  notifyAdmin = () => {},
  timeouts = ENGINE_TIMEOUT_MS,
  sweepMs = SWEEP_MS,
  quotaEmailEveryMs = QUOTA_EMAIL_EVERY_MS,
}) {
  const engineUrl = (env.VIDEO_ENGINE_URL || "").trim().replace(/\/+$/, "");
  const engineKey = (env.VIDEO_ENGINE_API_KEY || "").trim();
  const configured = Boolean(engineUrl && engineKey);

  if (!configured) {
    log("VIDEO: VIDEO_ENGINE_URL / VIDEO_ENGINE_API_KEY missing - video routes disabled");
  }

  // v7: 16:9 switch. Empty / "on" = on; "off" or any unknown value = off (the safe side).
  const landscapeSwitch = String(env.VIDEO_LANDSCAPE ?? "").trim().toLowerCase();
  const landscapeOn = landscapeSwitch === "" || landscapeSwitch === "on";

  const watching = new Set();
  const settling = new Set(); // v7: 16:9 jobs whose slot decision is being made
  const landscapeJobs = new Set(); // v7: jobs seen with aspect 16:9 (so 9:16 never touches slots)
  let stopped = false;
  let lastQuotaEmailAtMs = null; // v6: in memory only
  let sweepTimer = null;
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));

  // Runs work(signal) and aborts it after ms. Used for every engine call.
  async function withTimeout(ms, label, work) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), ms);
    try {
      return await work(controller.signal);
    } catch (err) {
      if (controller.signal.aborted) throw new Error(`${label} timed out after ${ms} ms`);
      throw err;
    } finally {
      clearTimeout(timer);
    }
  }
  const userRef = (uid) => db.collection("users").doc(uid);
  const jobRef = (id) => db.collection(JOBS).doc(id);
  const settingsRef = () => db.collection(SETTINGS).doc("landscape");          // v7
  const slotRef = (i) => db.collection(SLOTS).doc(`slot-${i}`);                // v7

  // ---------- refund (once) ----------
  async function failAndRefund(jobId, reason, extra = {}) {
    const ref = jobRef(jobId);
    let refunded = 0;
    let notify = null;
    let closed = false; // v6: true only for the call that closed the job

    await db.runTransaction(async (tx) => {
      closed = false;
      const snap = await tx.get(ref);
      if (!snap.exists) return;
      const job = snap.data();
      if (job.status !== "processing" || job.refunded) return;

      const charged = job.chargedCredits || 0;
      if (charged > 0) {
        const uSnap = await tx.get(userRef(job.uid));
        const current = uSnap.exists ? uSnap.data().credits || 0 : 0;
        tx.update(userRef(job.uid), { credits: current + charged });
        refunded = charged;
      }

      const fields = {
        status: "failed",
        refunded: true,
        error: String(reason || "failed").slice(0, 300),
        updatedAtMs: now(),
        ...extra,
      };
      notify = null;
      closed = true;
      if (extra.manualCheck && !job.manualCheck) {
        fields.manualCheckReason = String(reason);
        notify = { ...job, ...fields };
      }
      tx.update(ref, fields);
    });
    if (notify) sendManualCheckEmail(jobId, notify, `${reason} (credits refunded)`);

    log(`VIDEO ${jobId}: failed (${reason}), refunded ${refunded} credits`);
    return closed;
  }

  // Writes fields only if the job is still "processing" (and not refunded).
  // Returns true if written. Used for every change of a job's outcome.
  async function updateIfProcessing(jobId, fields, extraCheck = () => true) {
    const ref = jobRef(jobId);
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (!snap.exists) return false;
      const job = snap.data();
      if (job.status !== "processing" || job.refunded || !extraCheck(job)) return false;
      tx.update(ref, fields);
      return true;
    });
  }

  // ONE email per video, sent only by the call that set manualCheck first.
  function sendManualCheckEmail(jobId, job, reason) {
    try {
      notifyAdmin(`Video needs manual check - ${jobId}`, [
        `Time: ${new Date(now()).toISOString()}`,
        `Video id: ${jobId}`,
        `Firebase UID: ${job.uid || "-"}`,
        `Engine id: ${job.engineId || "-"}`,
        `Status: ${job.status || "-"}`,
        `Credits charged: ${job.chargedCredits ?? "-"}${job.refunded ? " (refunded)" : ""}`,
        `Reason: ${reason}`,
      ]);
    } catch (err) {
      log(`VIDEO ${jobId}: manualCheck email failed:`, err.message);
    }
  }

  // Sets manualCheck only if the job is processing and not flagged yet.
  // Sends the email only when this call is the one that set it.
  async function flagManualCheck(jobId, reason, fields = {}) {
    let flagged = null;
    await db.runTransaction(async (tx) => {
      flagged = null;
      const snap = await tx.get(jobRef(jobId));
      if (!snap.exists) return;
      const job = snap.data();
      if (job.status !== "processing" || job.refunded || job.manualCheck) return;
      const all = { ...fields, manualCheck: true, manualCheckReason: reason, updatedAtMs: now() };
      tx.update(jobRef(jobId), all);
      flagged = { ...job, ...all };
    });
    if (flagged) {
      log(`VIDEO ${jobId}: marked manualCheck - ${reason}`);
      sendManualCheckEmail(jobId, flagged, reason);
    }
    return Boolean(flagged);
  }

  // v6: the engine said the fal balance/quota is used up. Called AFTER the refund.
  // At most one email per quotaEmailEveryMs; never throws.
  function sendQuotaEmail(jobId, job) {
    try {
      if (lastQuotaEmailAtMs !== null && now() - lastQuotaEmailAtMs < quotaEmailEveryMs) {
        log(`VIDEO ${jobId}: fal balance used up - email already sent in the last hour`);
        return;
      }
      lastQuotaEmailAtMs = now();
      notifyAdmin("fal balance used up - videos are failing", [
        `Time: ${new Date(now()).toISOString()}`,
        "The video engine says the fal balance (or the fal key) was refused.",
        "Every video fails until the balance is topped up. Users get their credits back.",
        "What to do: add balance at fal.ai (Billing).",
        `Last video id: ${jobId}`,
        `Firebase UID: ${job.uid || "-"}`,
        `Engine id: ${job.engineId || "-"}`,
        `Credits refunded: ${job.chargedCredits ?? "-"}`,
        "(At most one email per hour.)",
      ]);
    } catch (err) {
      log(`VIDEO ${jobId}: fal balance email failed:`, err.message);
    }
  }

  // ---------- engine calls ----------
  function engineStatus(engineId) {
    return withTimeout(timeouts.status, "engine status", async (signal) => {
      const r = await fetchImpl(`${engineUrl}/api/v1/clips/${encodeURIComponent(engineId)}`, {
        headers: { "X-Api-Key": engineKey },
        signal,
      });
      if (r.status === 404) return { status: "lost" };
      if (!r.ok) throw new Error(`engine status ${r.status}`);
      return r.json();
    });
  }

  // Ask the engine (6z2) for the video of this request id.
  //   { found: <engine view> } | { notFound: true } | { unsupported: true }
  //   throws when there is no clear answer (network, timeout, 5xx) -> try again later.
  function engineLookup(requestId) {
    return withTimeout(timeouts.status, "engine lookup", async (signal) => {
      const r = await fetchImpl(`${engineUrl}/api/v1/clips?request_id=${encodeURIComponent(requestId)}`, {
        headers: { "X-Api-Key": engineKey },
        signal,
      });
      if (r.status === 200) {
        const view = await r.json();
        if (!view || !view.id) throw new Error("engine lookup: answer without id");
        return { found: view };
      }
      if (r.status === 404) return { notFound: true };
      if (r.status === 405) return { unsupported: true }; // engine 6z1: no GET /api/v1/clips
      throw new Error(`engine lookup ${r.status}`);
    });
  }

  // true only when the engine answers our lookup the 6z2 way (404 for an unknown id).
  // Asked before EVERY start - no cache.
  async function engineSupportsRequestId() {
    try {
      const res = await engineLookup(`probe-${now().toString(36)}${Math.random().toString(36).slice(2, 6)}`);
      return Boolean(res.notFound);
    } catch (err) {
      log("VIDEO: engine capability check failed:", err.message);
      return false;
    }
  }

  // v7: does the engine have the provider record (6z15d)? A pre-check only - the real guarantee is that an
  // engine without /api/v1/clips-tracked answers 404 before any work. Any error -> false.
  async function engineHasLedger() {
    try {
      return await withTimeout(timeouts.status, "engine stats", async (signal) => {
        const r = await fetchImpl(`${engineUrl}/api/v1/stats`, { headers: { "X-Api-Key": engineKey }, signal });
        if (!r.ok) return false;
        const d = await r.json().catch(() => null);
        return Boolean(d && d.provider_ledger === 1);
      });
    } catch (err) {
      log("VIDEO: engine stats check failed:", err.message);
      return false;
    }
  }

  async function saveVideo(jobId, job) {
    const buffer = await withTimeout(timeouts.video, "engine video", async (signal) => {
      const r = await fetchImpl(
        `${engineUrl}/api/v1/clips/${encodeURIComponent(job.engineId)}/video`,
        { headers: { "X-Api-Key": engineKey }, signal }
      );
      if (!r.ok) throw new Error(`engine video ${r.status}`);
      return Buffer.from(await r.arrayBuffer());
    });
    if (buffer.length < 1000) throw new Error(`video too small (${buffer.length} bytes)`);

    // v7: measure the real file (never throws, never stops the save)
    const size = measureMp4(buffer);
    const deliveredAspect = classifyAspect(size);

    const storagePath = `videos/${job.uid}/${jobId}.mp4`;
    await getBucket()
      .file(storagePath)
      .save(buffer, { contentType: "video/mp4", resumable: false });

    return { storagePath, sizeBytes: buffer.length, deliveredAspect,
      videoWidth: size ? size.width : null, videoHeight: size ? size.height : null };
  }

  // ---------- v7: deliver a ready video (ONE transaction) ----------
  // Writes "ready" only if the job is still processing (as v6). For a 16:9 job whose file is not 16:9:
  // one refund (formatRefunded), 16:9 blocked for everyone, manualCheck - all in the same transaction.
  // A 16:9 file that could not be measured: blocked + manualCheck, no automatic refund. 9:16: size stored only.
  async function deliverReady(jobId, saved, s) {
    let result = null;
    await db.runTransaction(async (tx) => {
      result = null;
      const snap = await tx.get(jobRef(jobId));
      if (!snap.exists) return;
      const job = snap.data();
      if (job.status !== "processing" || job.refunded) return;

      const fields = {
        status: "ready",
        storagePath: saved.storagePath,
        sizeBytes: saved.sizeBytes,
        costUsd: s.cost_usd ?? null,
        framing: s.framing ?? null,
        deliveredAspect: saved.deliveredAspect,
        videoWidth: saved.videoWidth,
        videoHeight: saved.videoHeight,
        readyAtMs: now(),
        updatedAtMs: now(),
        ...(job.effectsRequested === true ? { effectsApplied: readEffectsApplied(s.effects) } : {}), // v8
      };
      const out = { refunded: 0, newlyBlocked: false, manual: null, reason: "" };

      if (job.aspect === "16:9") {
        const d = saved.deliveredAspect;
        const wrong = d === "9:16" || d === "1:1" || d === "other";
        const unmeasured = d !== "16:9" && !wrong;               // "unknown" or anything unexpected
        if (wrong || unmeasured) {
          // all reads first (Firestore rule), then the writes
          const sSnap = await tx.get(settingsRef());
          const st = sSnap.exists ? sSnap.data() : {};
          const charged = job.chargedCredits || 0;
          let current = null;
          if (wrong && charged > 0 && !job.formatRefunded) {
            const uSnap = await tx.get(userRef(job.uid));
            current = uSnap.exists ? uSnap.data().credits || 0 : 0;
          }
          out.reason = wrong
            ? `16:9 requested, delivered ${d} (${saved.videoWidth}x${saved.videoHeight})`
            : "16:9 requested, the delivered video size could not be measured";
          if (wrong && !job.formatRefunded) {
            fields.formatRefunded = true;
            fields.formatRefundedCredits = charged;
            if (current !== null) {
              tx.update(userRef(job.uid), { credits: current + charged });
              out.refunded = charged;
            }
          }
          if (!st.blocked) {
            tx.set(settingsRef(), { ...st, blocked: true, blockedAtMs: now(), blockedJobId: jobId,
              blockedReason: out.reason, videoWidth: saved.videoWidth, videoHeight: saved.videoHeight });
            out.newlyBlocked = true;
          }
          if (!job.manualCheck) {
            fields.manualCheck = true;
            fields.manualCheckReason = out.reason;
            out.manual = { ...job, ...fields };
          }
        }
      }
      tx.update(jobRef(jobId), fields);
      result = out;
    });
    if (result && result.manual) {
      sendManualCheckEmail(jobId, result.manual,
        `${result.reason}${result.refunded ? ` (${result.refunded} credits refunded)` : ""}`);
    }
    if (result && result.newlyBlocked) {
      try {
        notifyAdmin("16:9 videos blocked automatically", [
          `Time: ${new Date(now()).toISOString()}`,
          `Video id: ${jobId}`,
          `Reason: ${result.reason}`,
          "16:9 is now off for every user (vertical 9:16 keeps working).",
          "To turn 16:9 back on after the check: Firebase > Firestore > videoSettings > landscape > blocked = false.",
        ]);
      } catch (err) {
        log(`VIDEO ${jobId}: block email failed:`, err.message);
      }
    }
    return result;
  }

  // ---------- v7: the 16:9 slot ----------
  function sendSlotHoldEmail(jobId, job, reason) {
    try {
      notifyAdmin(`16:9 slot held - manual check - ${jobId}`, [
        `Time: ${new Date(now()).toISOString()}`,
        `Video id: ${jobId}`,
        `Firebase UID: ${job.uid || "-"}`,
        `Engine id: ${job.engineId || "-"}`,
        `Request id: ${jobId}`,
        `Status: ${job.status || "-"}`,
        `Reason: ${reason}`,
        "16:9 stays unavailable until the slot is released by hand, after checking that nothing runs at the",
        `provider: Firebase > Firestore > ${SLOTS} > ${job.slotId || "slot-0"} > delete jobId.`,
      ]);
    } catch (err) {
      log(`VIDEO ${jobId}: slot email failed:`, err.message);
    }
  }

  // Writes the slot decision ONCE (transaction). The FORMAT_FAIL streak changes in the same transaction,
  // so it counts once per video and before the slot can be seen as free.
  async function commitSlot(jobId, decision, reason, { resetStreak = false, formatFail = false } = {}) {
    let email = null;
    await db.runTransaction(async (tx) => {
      email = null;
      const snap = await tx.get(jobRef(jobId));
      if (!snap.exists) return;
      const job = snap.data();
      if (job.slotDecision) return;
      let dec = decision;
      let why = reason;
      let st = null;
      if (formatFail || resetStreak) {
        const sSnap = await tx.get(settingsRef());
        st = sSnap.exists ? sSnap.data() : {};
      }
      if (formatFail) {
        const streak = (st.formatFailStreak || 0) + 1;
        if (streak >= FORMAT_FAIL_STREAK_MAX) {
          dec = "hold";
          why = `${FORMAT_FAIL_STREAK_MAX} FORMAT_FAIL in a row`;
        }
        tx.set(settingsRef(), { ...st, formatFailStreak: streak });
      } else if (resetStreak && (st.formatFailStreak || 0) !== 0) {
        tx.set(settingsRef(), { ...st, formatFailStreak: 0 });
      }
      tx.update(jobRef(jobId), { slotDecision: dec, slotReason: String(why).slice(0, 300), slotDecidedAtMs: now() });
      if (dec === "hold") email = { job, why };
    });
    if (email) {
      log(`VIDEO ${jobId}: 16:9 slot held - ${email.why}`);
      sendSlotHoldEmail(jobId, email.job, email.why);
    }
    return "done";
  }

  // "done" when decided (or nothing to decide), "wait" to look again later.
  // A slot is released only after the job was DELIVERED or REFUNDED here, and only with a final,
  // reliable provider record that has no request which may still run at a provider.
  async function decideSlot(jobId) {
    const snap = await jobRef(jobId).get();
    if (!snap.exists) return "done";
    const job = snap.data();
    if (job.aspect !== "16:9" || !job.slotId || job.slotDecision) return "done";
    if (job.status === "processing") return "done"; // the watcher asks again when the job ends

    const closedHere = (job.status === "ready" && Boolean(job.storagePath)) || (job.status === "failed" && job.refunded === true);
    if (!closedHere) return commitSlot(jobId, "hold", `job not delivered or refunded (status ${job.status})`);
    if (job.slotNotSent === true) return commitSlot(jobId, "release", "the request was never sent to the engine");
    if (!job.engineId) {
      return commitSlot(jobId, "hold", job.engineNoLedger
        ? "engine does not support the provider record (clips-tracked answered 404)"
        : "no engine id - the provider record cannot be read");
    }

    const waited = now() - (job.readyAtMs || job.updatedAtMs || job.createdAtMs || 0);
    let view;
    try {
      view = await engineStatus(job.engineId);
    } catch (err) {
      if (waited > LEDGER_FINAL_WAIT_MS) return commitSlot(jobId, "hold", `no answer from the engine for the provider record (${err.message})`);
      return "wait";
    }
    if (!view || typeof view !== "object") return commitSlot(jobId, "hold", "engine answer is not an object");
    if (view.status === "lost") return commitSlot(jobId, "hold", "engine no longer knows the job (404)");
    // v7b: the answer must be about THIS job (engine id AND our request id) ...
    if (String(view.id ?? "") !== String(job.engineId)) {
      return commitSlot(jobId, "hold", `engine answered about another job (id ${String(view.id ?? "-").slice(0, 60)})`);
    }
    if (view.request_id !== jobId) {
      return commitSlot(jobId, "hold", `engine answer has another / no request_id (${String(view.request_id ?? "-").slice(0, 60)})`);
    }
    // ... and the engine must say the job is FINISHED, the same way it ended here.
    const expected = job.status === "ready" ? "ready" : "failed";
    if (view.status === "processing") {
      if (waited > LEDGER_FINAL_WAIT_MS) return commitSlot(jobId, "hold", "engine still says processing after 10 minutes");
      return "wait";
    }
    if (view.status !== expected) {
      return commitSlot(jobId, "hold", `engine status "${String(view.status).slice(0, 40)}" does not match "${expected}" here`);
    }
    if (!Object.prototype.hasOwnProperty.call(view, "provider_requests")) {
      return commitSlot(jobId, "hold", "no provider record in the engine answer");
    }
    const pr = readProviderRecord(view.provider_requests);
    if (!pr) return commitSlot(jobId, "hold", "provider record missing fields or with wrong types");
    if (!pr.final) {
      if (waited > LEDGER_FINAL_WAIT_MS) return commitSlot(jobId, "hold", "provider record not final after 10 minutes");
      return "wait";
    }
    if (!pr.tracked) return commitSlot(jobId, "hold", "provider record not reliable (tracked=false)");
    if (pr.open > 0 || pr.unknown > 0) {
      return commitSlot(jobId, "hold", `provider requests may still run: open ${pr.open}, unknown ${pr.unknown}, sending ${pr.sending}`);
    }
    if (pr.sending > 0) {
      if (waited > LEDGER_SENDING_WAIT_MS) return commitSlot(jobId, "hold", `provider requests still sending after 5 minutes (${pr.sending})`);
      return "wait";
    }
    if (job.status === "ready") return commitSlot(jobId, "release", "delivered, provider record clean", { resetStreak: true });
    if (job.error === FORMAT_FAIL_MESSAGE) {
      return commitSlot(jobId, "release", "FORMAT_FAIL (no video request was sent), provider record clean", { formatFail: true });
    }
    return commitSlot(jobId, "hold", `failed: ${String(job.error || "").slice(0, 150)}`);
  }

  function settleSlot(jobId) {
    if (!configured || stopped || settling.has(jobId)) return;
    settling.add(jobId);
    (async () => {
      try {
        while (!stopped) {
          let r = "wait";
          try {
            r = await decideSlot(jobId);
          } catch (err) {
            log(`VIDEO ${jobId}: slot decision error, will retry:`, err.message);
          }
          if (r !== "wait") return;
          await sleep(pollMs);
        }
      } finally {
        settling.delete(jobId);
      }
    })();
  }

  // Sweep: a slot whose job ended without a decision gets one; a slot whose job document is missing
  // stays taken and the owner gets ONE email (alertSentAtMs on the slot).
  async function sweepSlots() {
    for (let i = 0; i < LANDSCAPE_SLOTS; i++) {
      try {
        const s = await slotRef(i).get();
        if (!s.exists || !s.data().jobId) continue;
        const slot = s.data();
        const j = await jobRef(slot.jobId).get();
        if (!j.exists) {
          let send = false;
          await db.runTransaction(async (tx) => {
            send = false;
            const cur = await tx.get(slotRef(i));
            if (!cur.exists || cur.data().jobId !== slot.jobId || cur.data().alertSentAtMs) return;
            tx.set(slotRef(i), { ...cur.data(), alertSentAtMs: now() });
            send = true;
          });
          if (send) sendSlotHoldEmail(slot.jobId, { slotId: `slot-${i}` }, "the slot points to a video document that does not exist");
          continue;
        }
        const job = j.data();
        if (job.status !== "processing" && !job.slotDecision) settleSlot(slot.jobId);
      } catch (err) {
        log("VIDEO: slot sweep error:", err.message);
      }
    }
  }

  // ---------- follow one job until the end ----------
  async function watchJob(jobId) {
    if (!configured || stopped || watching.has(jobId)) return;
    watching.add(jobId);

    try {
      while (!stopped) {
        let done = false;

        try {
          done = await watchRound(jobId);
        } catch (err) {
          // Temporary error (Firestore, engine, Storage): try again next round.
          log(`VIDEO ${jobId}: temporary error, will retry:`, err.message);
        }

        if (done) {
          if (landscapeJobs.has(jobId)) settleSlot(jobId); // v7: 16:9 only - 9:16 never reads slots
          return;
        }
        await sleep(pollMs);
      }
    } finally {
      watching.delete(jobId);
    }
  }

  // One round of checks. Returns true when the job is finished
  // (ready / failed / refunded / gone) and the watcher can stop.
  async function watchRound(jobId) {
    const snap = await jobRef(jobId).get();
    if (!snap.exists) return true;
    const job = snap.data();
    if (job.aspect === "16:9") landscapeJobs.add(jobId);
    if (job.status !== "processing") return true;

    const age = now() - (job.createdAtMs || 0);
    const lastAnswer = job.lastEngineAnswerAtMs || job.createdAtMs || 0;

    if (!job.engineId) {
      // The engine id was not saved (start error / timeout / server restart).
      // Wait until the start request is surely over, then ask the engine by request id.
      if (now() - (job.startAttemptAtMs || job.createdAtMs || 0) < startGraceMs) return false;

      let res;
      try {
        res = await engineLookup(jobId);
      } catch (err) {
        if (now() - lastAnswer > noAnswerRefundMs) {
          await failAndRefund(jobId, "no answer from the engine for 24 hours", { manualCheck: true });
          return true;
        }
        throw err; // temporary: try again next round
      }

      if (res.found) {
        await updateIfProcessing(
          jobId,
          { engineId: String(res.found.id), recoveredByLookup: true, lastEngineAnswerAtMs: now(), updatedAtMs: now() },
          (j) => !j.engineId
        );
        log(`VIDEO ${jobId}: found in the engine by request id, following ${res.found.id}`);
        return false; // next round follows the engine id
      }
      if (res.notFound) {
        await failAndRefund(jobId, "engine has no video for this request");
        return true;
      }
      // unsupported (engine went back to 6z1): no clear answer, keep trying.
      if (now() - lastAnswer > noAnswerRefundMs) {
        await failAndRefund(jobId, "engine cannot be asked about the request for 24 hours", { manualCheck: true });
        return true;
      }
      return false;
    }

    let s;
    try {
      s = await engineStatus(job.engineId);
    } catch (err) {
      if (now() - lastAnswer > noAnswerRefundMs) {
        await failAndRefund(jobId, "no answer from the engine for 24 hours", { manualCheck: true });
        return true;
      }
      throw err; // temporary: try again next round
    }

    // v7: a 16:9 job must be reported as 16:9 by the engine. If not, it is only a suspicion (logged and
    // marked); the delivered file decides (deliverReady).
    if (job.aspect === "16:9" && s.aspect !== "16:9" && !job.aspectSuspect && (s.status === "processing" || s.status === "ready")) {
      log(`VIDEO ${jobId}: engine did not report aspect 16:9 (suspicion only)`);
      await updateIfProcessing(jobId, { aspectSuspect: true });
    }

    if (s.status === "processing") {
      // Never refund while the engine is still working on the video.
      // Long wait -> only flag it for the owner (manualCheck), keep following.
      if (age > timeoutMs && !job.manualCheck) {
        await flagManualCheck(jobId, "engine still processing after 1 hour (no refund, still following)",
          { lastEngineAnswerAtMs: now() });
      } else if (now() - lastAnswer > 60 * 1000) {
        await updateIfProcessing(jobId, { lastEngineAnswerAtMs: now() }); // at most once a minute
      }
      return false;
    }

    if (s.status === "ready") {
      const saved = await saveVideo(jobId, job);
      const delivered = await deliverReady(jobId, saved, s); // v7: + measured size, format refund / block (16:9)
      log(delivered
        ? `VIDEO ${jobId}: ready, saved ${saved.storagePath}`
        : `VIDEO ${jobId}: video ready but the job was already closed (refunded) - not delivered twice`);
      return true;
    }

    // Clear answer from the engine: "failed" (or anything that is not
    // processing / ready), or 404 for the engine id ("lost").
    const quota = s.error_code === "provider_quota"; // v6: engine 6z4
    const closedNow = await failAndRefund(jobId, s.status === "lost" ? "engine lost the job" : s.error || "engine failed",
      quota ? { engineErrorCode: "provider_quota" } : {});
    if (quota && closedNow) sendQuotaEmail(jobId, job);
    return true;
  }

  // ---------- after a restart: continue jobs in preparation ----------
  async function resumeJobs() {
    if (!configured || stopped) return 0;
    if (!sweepTimer && sweepMs > 0) {
      sweepTimer = setInterval(() => {
        resumeJobs();
      }, sweepMs);
      if (sweepTimer.unref) sweepTimer.unref();
    }
    try {
      const snap = await db.collection(JOBS).where("status", "==", "processing").get();
      snap.docs.forEach((d) => {
        watchJob(d.id);
      });
      if (snap.docs.length) log(`VIDEO: resumed ${snap.docs.length} job(s)`);
      await sweepSlots(); // v7
      return snap.docs.length;
    } catch (err) {
      log("VIDEO: resume error:", err.message);
      return 0;
    }
  }

  function publicJob(id, job, extra = {}) {
    return {
      id,
      status: job.status,
      seconds: job.seconds,
      credits: job.chargedCredits || 0,
      voiceover: job.voiceover,
      people: job.people,
      source: job.source,
      createdAtMs: job.createdAtMs,
      error: job.status === "failed" ? "הסרטון לא נוצר, והקרדיטים הוחזרו לחשבון שלך" : undefined,
      // v7 (additions only): asked format, real format of the delivered file, and the format-refund note
      requestedAspect: job.aspect || "9:16",
      deliveredAspect: job.status === "ready" || job.status === "expired"
        ? (job.aspect ? job.deliveredAspect ?? null : "9:16")   // a v6 document (no aspect) was always 9:16
        : null,
      note: job.formatRefunded ? FORMAT_REFUND_NOTE : undefined,
      ...extra,
    };
  }

  // v7: is 16:9 offered right now? (switch on, engine configured, not blocked, engine has the provider record)
  async function landscapeAvailable() {
    if (!configured || !landscapeOn) return false;
    try {
      const s = await settingsRef().get();
      if (s.exists && s.data().blocked === true) return false;
    } catch (err) {
      log("VIDEO: landscape block check failed:", err.message);
      return false;
    }
    return engineHasLedger();
  }

  // ---------- GET /video-clips/formats (v7) ----------
  // Registered BEFORE /video-clips/:id, so "formats" is never read as a video id.
  app.get("/video-clips/formats", requireAuth, async (req, res) => {
    try {
      res.json({ formats: (await landscapeAvailable()) ? ["9:16", "16:9"] : ["9:16"] });
    } catch (error) {
      log("VIDEO FORMATS ERROR:", error);
      res.json({ formats: ["9:16"] });
    }
  });

  // ---------- POST /video-clips/test-admin-email (v6, owner only) ----------
  // Sends ONE test email through notifyAdmin, to check that emails leave the server.
  // Works also when the video engine is not configured.
  app.post("/video-clips/test-admin-email", requireAuth, async (req, res) => {
    try {
      if ((req.userDoc || {}).role !== "owner") {
        return res.status(403).json({ error: "Owner only", code: "OWNER_ONLY" });
      }
      notifyAdmin("Test email - video alerts", [
        `Time: ${new Date(now()).toISOString()}`,
        "This is a test. If you got it, video alerts (fal balance, manual check) reach you.",
      ]);
      log("VIDEO: test admin email requested");
      res.json({ ok: true, note: "Email requested. Check the inbox, and in Render Logs look for: ADMIN EMAIL: sent" });
    } catch (error) {
      log("VIDEO TEST EMAIL ERROR:", error);
      res.status(500).json({ error: "test email failed" });
    }
  });

  // ---------- POST /video-clips ----------
  app.post("/video-clips", requireAuth, upload.single("image"), async (req, res) => {
    try {
      if (!configured) {
        return res.status(503).json({ error: "יצירת סרטונים לא זמינה כרגע", code: "VIDEO_UNAVAILABLE" });
      }
      if (!req.file) {
        return res.status(400).json({ error: "Missing image" });
      }

      const user = req.userDoc || {};
      const isOwner = user.role === "owner";

      if (!isOwner && !VIDEO_PLANS.includes(user.plan)) {
        return res.status(403).json({
          error: "יצירת סרטונים זמינה במנוי Pro ו-Business",
          code: "PLAN_REQUIRED",
        });
      }

      const seconds = Number(req.body.seconds || 5);
      if (!VIDEO_CREDITS[seconds]) {
        return res.status(400).json({ error: "אורך הסרטון חייב להיות 5 או 8 שניות", code: "BAD_SECONDS" });
      }

      // v7b: format. ONLY a field that was not sent at all = 9:16, exactly as v6. Any sent value must be exactly
      // "9:16" or "16:9" - empty, spaces, "1:1" or anything else -> 400 BAD_ASPECT, before any charge,
      // document or engine call.
      const aspectSent = Object.prototype.hasOwnProperty.call(req.body || {}, "aspect");
      const aspect = aspectSent ? req.body.aspect : "9:16";
      if (typeof aspect !== "string" || !CLIP_ASPECTS.includes(aspect)) {
        return res.status(400).json({ error: "הפורמט חייב להיות 9:16 או 16:9", code: "BAD_ASPECT" });
      }
      const landscape = aspect === "16:9";
      if (landscape && !landscapeOn) {
        return res.status(400).json({ error: LANDSCAPE_UNAVAILABLE_MSG, code: "VIDEO_FORMAT_UNAVAILABLE" });
      }

      // v8: effects. Not sent = false, exactly v7b. A sent value must be exactly "true" or "false" - anything else
      // -> 400 BAD_EFFECTS, before any charge, document or engine call.
      const effectsSent = Object.prototype.hasOwnProperty.call(req.body || {}, "effects");
      if (effectsSent && req.body.effects !== "true" && req.body.effects !== "false") {
        return res.status(400).json({ error: "בחירת האפקטים לא תקינה", code: "BAD_EFFECTS" });
      }
      const effects = effectsSent && req.body.effects === "true";

      const people = req.body.people === "keep" ? "keep" : "remove";
      const voiceover = req.body.voiceover === undefined || req.body.voiceover === "" ? true : isTrue(req.body.voiceover);
      const source = req.body.source === "original" ? "original" : "background";
      const description = String(req.body.description || "").trim().slice(0, 300);

      const consentProduct = isTrue(req.body.consentProduct);
      const consentPeople = isTrue(req.body.consentPeople);

      if (!consentProduct || (people === "keep" && !consentPeople)) {
        return res.status(400).json({ error: "יש לסמן את האישורים לפני יצירת הסרטון", code: "CONSENT_REQUIRED" });
      }

      if (!(await engineSupportsRequestId())) {
        return res.status(503).json({ error: "יצירת סרטונים לא זמינה כרגע", code: "VIDEO_UNAVAILABLE" });
      }
      // v7 pre-check (16:9 only): the engine must have the provider record (6z15d).
      if (landscape && !(await engineHasLedger())) {
        return res.status(400).json({ error: LANDSCAPE_UNAVAILABLE_MSG, code: "VIDEO_FORMAT_UNAVAILABLE" });
      }

      const cost = isOwner ? 0 : VIDEO_CREDITS[seconds];
      const newJob = jobRef(`${now().toString(36)}${Math.random().toString(36).slice(2, 10)}`);

      // Reserve credits + create the job in ONE transaction.
      const reserve = await db.runTransaction(async (tx) => {
        const active = await tx.get(
          db.collection(JOBS).where("uid", "==", req.uid).where("status", "==", "processing")
        );
        if (active.size >= MAX_ACTIVE_VIDEOS_PER_USER) return { error: "TOO_MANY" };

        const uSnap = await tx.get(userRef(req.uid));
        const credits = uSnap.exists ? uSnap.data().credits || 0 : 0;
        if (!isOwner && credits < cost) return { error: "NO_CREDITS", credits };

        // v7 (16:9 only): not blocked, and a free slot - read in THIS transaction, before any write.
        let slotIdx = -1;
        if (landscape) {
          const sSnap = await tx.get(settingsRef());
          if (sSnap.exists && sSnap.data().blocked === true) return { error: "BLOCKED" };
          for (let i = 0; i < LANDSCAPE_SLOTS && slotIdx < 0; i++) {
            const sl = await tx.get(slotRef(i));
            const holder = sl.exists ? sl.data().jobId : null;
            if (!holder) {
              slotIdx = i;
              break;
            }
            const hj = await tx.get(jobRef(String(holder)));
            if (hj.exists && hj.data().slotDecision === "release") slotIdx = i;
          }
          if (slotIdx < 0) return { error: "BUSY" };
          tx.set(slotRef(slotIdx), { jobId: newJob.id, takenAtMs: now(), alertSentAtMs: null });
        }

        if (cost > 0) tx.update(userRef(req.uid), { credits: credits - cost });

        tx.set(newJob, {
          uid: req.uid,
          status: "processing",
          seconds,
          chargedCredits: cost,
          voiceover,
          people,
          source,
          description,
          consent: {
            productShownCorrectly: true,
            peopleConsent: people === "keep" ? true : null,
            atMs: now(),
          },
          aspect, // v7: the format that was ASKED (the delivered one is measured later)
          ...(landscape ? { slotId: `slot-${slotIdx}` } : {}),
          ...(effects ? { effectsRequested: true } : {}), // v8: only when the user ticked the box
          engineId: null,
          refunded: false,
          createdAtMs: now(),
          updatedAtMs: now(),
        });
        return { ok: true, slotIdx };
      });

      if (reserve.error === "BLOCKED") {
        return res.status(400).json({ error: LANDSCAPE_UNAVAILABLE_MSG, code: "VIDEO_FORMAT_UNAVAILABLE" });
      }
      if (reserve.error === "BUSY") {
        return res.status(429).json({ error: LANDSCAPE_BUSY_MSG, code: "LANDSCAPE_BUSY" });
      }
      if (reserve.error === "TOO_MANY") {
        return res.status(429).json({ error: "כבר יש לך 2 סרטונים בהכנה. אפשר להתחיל סרטון חדש כשאחד מהם יסתיים", code: "TOO_MANY_ACTIVE" });
      }
      if (reserve.error === "NO_CREDITS") {
        return res.status(402).json({ error: `אין מספיק קרדיטים. סרטון של ${seconds} שניות דורש ${VIDEO_CREDITS[seconds]} קרדיטים`, code: "NO_CREDITS" });
      }

      // Send the photo to the engine, with our job id as request_id.
      // Credits are refunded only after the engine says it has no video for it.
      let started = null;
      let startedWithoutRequestId = false;
      let startAspect = null;
      try {
        if (!landscape) await newJob.update({ startAttemptAtMs: now(), updatedAtMs: now() }); // 9:16: as v6
        const photo = await readFile(req.file.path);
        const form = new FormDataImpl();
        form.append("photo", photo, { filename: "photo.jpg", contentType: req.file.mimetype || "image/jpeg" });
        form.append("seconds", String(seconds));
        form.append("voiceover", voiceover ? "1" : "0");
        form.append("people", people);
        form.append("request_id", newJob.id);
        if (description) form.append("description", description);
        if (landscape) form.append("aspect", "16:9"); // v7: 9:16 sends no aspect - the same body as v6
        if (effects) form.append("effects", "1");      // v8: no tick -> no field, the same body as v7b

        // v7 (16:9 only): the request is fully built; the LAST check runs now and the send follows at once.
        if (landscape) {
          let go = false;
          try {
            go = await db.runTransaction(async (tx) => {
              const sSnap = await tx.get(settingsRef());
              const jSnap = await tx.get(newJob);
              const slSnap = await tx.get(slotRef(reserve.slotIdx));
              const j = jSnap.exists ? jSnap.data() : null;
              const okToSend = !(sSnap.exists && sSnap.data().blocked === true)
                && j && j.status === "processing" && !j.refunded
                && slSnap.exists && slSnap.data().jobId === newJob.id;
              if (!okToSend) return false;
              tx.update(newJob, { startAttemptAtMs: now(), updatedAtMs: now() });
              return true;
            });
          } catch (err) {
            log("VIDEO START: last 16:9 check failed - not sending:", err.message);
            go = false;
          }
          if (!go) {
            // Nothing was sent to the engine: one refund, and the slot can be released.
            try {
              await failAndRefund(newJob.id, "16:9 not available at the start - nothing was sent to the engine", { slotNotSent: true });
            } catch (err) {
              // The watcher / sweep finds the job later and refunds it; without slotNotSent the slot stays taken (safe side).
              log("VIDEO START: refund after the last 16:9 check failed, the sweep will retry:", err.message);
            }
            settleSlot(newJob.id);
            return res.status(400).json({ error: LANDSCAPE_UNAVAILABLE_MSG, code: "VIDEO_FORMAT_UNAVAILABLE" });
          }
        }

        const { r, data } = await withTimeout(timeouts.start, "engine start", async (signal) => {
          const r = await fetchImpl(`${engineUrl}${landscape ? "/api/v1/clips-tracked" : "/api/v1/clips"}`, {
            method: "POST",
            headers: { "X-Api-Key": engineKey, ...form.getHeaders() },
            body: form,
            signal,
          });
          const data = await r.json().catch(() => ({}));
          return { r, data };
        });

        if (r.ok && data.id) {
          started = String(data.id);
          startAspect = data.aspect ?? null;
          if (data.request_id !== newJob.id) {
            // The engine did not echo our request_id: it is an old engine (6z1).
            // Follow this video by its engine id, and note it.
            log("VIDEO START: engine did not echo request_id - old engine? following by engine id");
            startedWithoutRequestId = true;
          }
        } else {
          log(`VIDEO START: engine answered ${r.status}, asking by request id`);
          // The engine answered (the request is over): ask right away.
          try {
            const res2 = await engineLookup(newJob.id);
            if (res2.found) started = String(res2.found.id);
            else if (res2.notFound) {
              // v7: 16:9 + 404 = an engine without /api/v1/clips-tracked (no provider record): the slot stays taken.
              const noLedger = landscape && r.status === 404;
              await failAndRefund(newJob.id,
                noLedger ? "engine refused the start (404): no clips-tracked, no provider record" : `engine refused the start (${r.status})`,
                noLedger ? { engineNoLedger: true } : {});
              if (landscape) settleSlot(newJob.id);
              return res.status(502).json({ error: "לא הצלחנו להתחיל את הסרטון. הקרדיטים לא ירדו, נסה שוב", code: "ENGINE_START_FAILED" });
            }
          } catch (lookupErr) {
            log("VIDEO START: lookup failed, the watcher will ask again:", lookupErr.message);
          }
        }
      } catch (err) {
        // Timeout / network / Firestore: unclear if the engine got it.
        log("VIDEO START unclear, the watcher will ask the engine:", err.message);
      }

      if (started) {
        try {
          await updateIfProcessing(
            newJob.id,
            { engineId: started, lastEngineAnswerAtMs: now(), updatedAtMs: now(),
              ...(startedWithoutRequestId ? { engineWithoutRequestId: true } : {}),
              ...(landscape && startAspect !== "16:9" ? { aspectSuspect: true } : {}) }, // v7: suspicion only
            (j) => !j.engineId
          );
          if (startedWithoutRequestId) {
            await flagManualCheck(newJob.id, "engine did not echo request_id (old engine?) - followed by engine id");
          }
        } catch (err) {
          log("VIDEO START: engine id not saved, the watcher will find it by request id:", err.message);
        }
      }

      watchJob(newJob.id);

      res.json({ id: newJob.id, status: "processing", seconds, credits: cost, aspect });
    } catch (error) {
      log("VIDEO CLIPS ERROR:", error);
      res.status(500).json({ error: "שגיאה ביצירת הסרטון" });
    } finally {
      try {
        if (req.file) await removeFile(req.file.path);
      } catch (err) {
        log("File cleanup error:", err);
      }
    }
  });

  // ---------- GET /video-clips/:id ----------
  app.get("/video-clips/:id", requireAuth, async (req, res) => {
    try {
      const snap = await jobRef(String(req.params.id)).get();
      if (!snap.exists || snap.data().uid !== req.uid) {
        return res.status(404).json({ error: "הסרטון לא נמצא" });
      }
      const job = snap.data();

      if (job.status === "processing") {
        watchJob(snap.id);
        return res.json(publicJob(snap.id, job));
      }

      if (job.status === "ready") {
        const file = getBucket().file(job.storagePath);
        const [exists] = await file.exists();
        if (!exists) return res.json(publicJob(snap.id, { ...job, status: "expired" }));

        const [url] = await file.getSignedUrl({ action: "read", expires: now() + SIGNED_URL_MS });
        return res.json(publicJob(snap.id, job, { url, urlExpiresAtMs: now() + SIGNED_URL_MS }));
      }

      return res.json(publicJob(snap.id, job));
    } catch (error) {
      log("VIDEO STATUS ERROR:", error);
      res.status(500).json({ error: "שגיאה בבדיקת הסרטון" });
    }
  });

  // ---------- GET /video-clips ----------
  app.get("/video-clips", requireAuth, async (req, res) => {
    try {
      const snap = await db.collection(JOBS).where("uid", "==", req.uid).get();
      const items = snap.docs
        .map((d) => ({ id: d.id, job: d.data() }))
        .sort((a, b) => (b.job.createdAtMs || 0) - (a.job.createdAtMs || 0))
        .slice(0, 10)
        .map(({ id, job }) => publicJob(id, job));
      res.json({ videos: items });
    } catch (error) {
      log("VIDEO LIST ERROR:", error);
      res.status(500).json({ error: "שגיאה בטעינת הסרטונים" });
    }
  });

  function stop() {
    stopped = true;
    if (sweepTimer) clearInterval(sweepTimer);
    sweepTimer = null;
  }

  return { resumeJobs, watchJob, failAndRefund, stop, configured, watching,
    decideSlot, settleSlot, sweepSlots, landscapeAvailable }; // v7: exposed for tests
}
