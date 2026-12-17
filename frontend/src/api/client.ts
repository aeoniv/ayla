// Typed API client for the three Ayla backends. One session token (issued by
// delivery-service) is accepted by all three (shared SESSION_SECRET).

const SAME_ORIGIN_HOSTS = new Set(["ix64-hayla-app.web.app", "ix64-hayla-app.firebaseapp.com"]);
const USE_SAME_ORIGIN = typeof window !== "undefined" && SAME_ORIGIN_HOSTS.has(window.location.hostname);

const PROXY_ORIGIN = "https://ix64-hayla-app.web.app";
const DELIVERY = USE_SAME_ORIGIN ? "" : PROXY_ORIGIN;
const POSE = USE_SAME_ORIGIN ? "" : PROXY_ORIGIN;
const COACH = USE_SAME_ORIGIN ? "" : PROXY_ORIGIN;

function resolveBases(base: string, path: string): string[] {
  if (base === "") return ["", PROXY_ORIGIN];
  const fallback = path.startsWith("/score/")
    ? "https://pose-scoring-service-ya4l27z6jq-uc.a.run.app"
    : path.startsWith("/coach/")
      ? "https://coaching-agent-service-ya4l27z6jq-uc.a.run.app"
      : "https://delivery-service-ya4l27z6jq-uc.a.run.app";
  return base === fallback ? [base] : [base, fallback];
}

// Valid 7-day signed owner token for testing in desktop browsers outside Telegram
export const DEV_OWNER_TOKEN =
  "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiI1Z2dGVklBcXljUllOZFEzOG5pcSIsInRnIjoxNTYxMzM5MjQ5LCJyb2xlIjoib3duZXIiLCJpYXQiOjE3OTQ4NTcxNzAsImV4cCI6MTc5NTQ2MTk3MH0.xG3CVbEAjJQkJB76cGKTVRq1ek0rBfBT7Af5yblCFz8";

function getStoredToken(): string {
  try {
    return localStorage.getItem("hayla_session_token") || DEV_OWNER_TOKEN;
  } catch {
    return DEV_OWNER_TOKEN;
  }
}

let sessionToken = getStoredToken();
export function setSessionToken(t: string) {
  sessionToken = t;
  try {
    if (t) localStorage.setItem("hayla_session_token", t);
    else localStorage.removeItem("hayla_session_token");
  } catch {
    /* ignore storage errors */
  }
}

export function getSessionToken(): string {
  return sessionToken;
}

async function req<T>(base: string, path: string, init: RequestInit = {}): Promise<T> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    ...(init.headers as Record<string, string>),
  };
  if (sessionToken) headers.Authorization = `Bearer ${sessionToken}`;
  const bases = resolveBases(base, path);
  let lastErr: any;
  for (const b of bases) {
    try {
      const resp = await fetch(b + path, { ...init, headers });
      if (!resp.ok) {
        const body = await resp.text();
        throw new ApiError(resp.status, body);
      }
      return (await resp.json()) as T;
    } catch (err: any) {
      if (err instanceof ApiError) throw err;
      lastErr = err;
    }
  }
  throw new Error(`Network request to ${base + path} failed: ${lastErr?.message || String(lastErr)}`);
}

// Multipart form POST (file uploads). Let the browser set the multipart
// Content-Type boundary; only attach the auth header.
async function form<T>(base: string, path: string, data: FormData): Promise<T> {
  const headers: Record<string, string> = {};
  if (sessionToken) headers.Authorization = `Bearer ${sessionToken}`;
  const bases = resolveBases(base, path);
  let lastErr: any;
  for (const b of bases) {
    try {
      const resp = await fetch(b + path, { method: "POST", body: data, headers });
      if (!resp.ok) throw new ApiError(resp.status, await resp.text());
      return (await resp.json()) as T;
    } catch (err: any) {
      if (err instanceof ApiError) throw err;
      lastErr = err;
    }
  }
  throw new Error(`Form request to ${base + path} failed: ${lastErr?.message || String(lastErr)}`);
}

export class ApiError extends Error {
  constructor(public status: number, public body: string) {
    super(`API ${status}: ${body}`);
  }
}

// ---- types ---------------------------------------------------------------
export interface AuthResponse { session_token: string; user_id: string; role: string }
export interface FeedItem {
  movement_id: string; name: string; description: string | null; style_id: string;
  price_stars: number; teaser_url: string | null; created_at: string | null;
  like_count: number; liked: boolean; entitled: boolean;
}
export interface VariantItem {
  variant_id: string; movement_id: string; style_id: string; avatar_id: string;
  price_stars: number; entitled: boolean; teaser_url: string | null;
  locked: boolean; blurred: boolean;
}
export interface ProgressResponse {
  seconds_watched: number; locked: boolean; free_preview_seconds: number;
}
export interface CheckpointMeta { index: number; timestamp_seconds: number; tolerance: number }
export interface CheckpointsResponse {
  movement_id: string; style_id: string; checkpoints: CheckpointMeta[];
}
export interface MatchResult {
  matched: boolean; score: number; worst_region: string;
  region_scores: Record<string, number>;
}
export interface AttemptResult {
  attempt_id: string; score: number; worst_region: string; checkpoints_scored: number;
}
export interface CoachResult {
  note: string;
  suggested_next: { movement_id: string | null; movement_name?: string | null; variant_id: string | null };
  coaching_note_id: string;
  requested_custom_skin: string | null;
}

// ---- delivery-service ----------------------------------------------------
export const authTelegram = async (initData: string, retries = 2): Promise<AuthResponse> => {
  let lastError: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await req<AuthResponse>(DELIVERY, "/auth/telegram", {
        method: "POST",
        body: JSON.stringify({ init_data: initData }),
      });
    } catch (err) {
      lastError = err;
      if (attempt < retries) {
        await new Promise((r) => setTimeout(r, 1200 * (attempt + 1)));
      }
    }
  }
  throw lastError;
};

export const getFeed = () => req<FeedItem[]>(DELIVERY, "/feed");

export interface Purchase {
  scope: string; movement_id: string | null; variant_id: string | null;
  granted_at: string | null; movement_name?: string | null;
}
export const getMyPurchases = () =>
  req<{ count: number; purchases: Purchase[] }>(DELIVERY, "/me/purchases");

export interface RevenueTx { id: string; stars: number; direction: "in" | "out"; date: number }
export interface Revenue {
  balance_stars: number | null; recent_income_stars: number;
  transaction_count: number; transactions: RevenueTx[]; note: string;
}
export const getRevenue = () => req<Revenue>(DELIVERY, "/admin/revenue");

export interface CourseMember {
  user_id: string; telegram_id: number | null; role: string;
  attempts: number; best_score: number | null; last_practiced: string | null;
}
export const getCourseMembers = (movementId: string) =>
  req<{ movement_id: string; members: CourseMember[] }>(
    DELIVERY, `/admin/course/${movementId}/members`,
  );

export interface AdminUser {
  user_id: string; telegram_id: number | null; role: string; referred_by: string | null;
  joined: string | null; unlocks: number; guidance_skips: number; attempts: number;
  best_score: number | null; last_active: string | null; referral_stars: number;
}
export const getAdminUsers = () =>
  req<{ count: number; users: AdminUser[] }>(DELIVERY, "/admin/users");

export interface AdminUserDetail {
  user_id: string; telegram_id: number | null; role: string; referred_by: string | null;
  joined: string | null;
  unlocks: { scope: string; movement_id: string | null; movement_name: string | null; variant_id: string | null; granted_at: string | null }[];
  progress: { movement_id: string; movement_name: string; attempts: number; best_score: number; last: string | null }[];
}
export const getAdminUserDetail = (userId: string) =>
  req<AdminUserDetail>(DELIVERY, `/admin/user/${userId}`);

export interface ReferralSummary { earned_stars: number; referred_purchases: number }
export const getMyReferrals = () => req<ReferralSummary>(DELIVERY, "/me/referrals");

// ---- admin (Phase 7) -----------------------------------------------------
export interface CatVariant {
  variant_id: string; avatar_id?: string; avatar_name: string;
  style_id?: string; style_name: string;
  price_stars: number; unlocks: number; est_stars: number;
}
export interface CatMovement {
  movement_id: string; name: string; description?: string;
  style_id?: string; style_name: string; price_stars: number;
  reference_status: string;   // "pending" = not practicable until authored
  unlocks: number; views: number; attempts: number; est_stars: number; variants: CatVariant[];
}
export interface Catalog {
  styles: { style_id: string; name: string }[];
  avatars: { avatar_id: string; name: string }[];
  movements: CatMovement[];
  total_est_stars: number;
}
export const getCatalog = () => req<Catalog>(DELIVERY, "/admin/catalog");

export const createStyle = (name: string) => {
  const f = new FormData(); f.append("name", name);
  return form<{ style_id: string }>(DELIVERY, "/admin/style", f);
};
export const createAvatar = (name: string, styleId: string) => {
  const f = new FormData(); f.append("name", name); f.append("style_id", styleId);
  return form<{ avatar_id: string }>(DELIVERY, "/admin/avatar", f);
};
// Videos are uploaded straight to GCS via a signed PUT URL (never proxied
// through delivery-service, which caps request bodies at 32 MiB). Mint the URL,
// PUT the bytes, and return the object path to hand to create-movement/variant.
export const getUploadUrl = (kind: "teaser" | "full", contentType = "video/mp4") =>
  req<{ path: string; url: string; content_type: string }>(DELIVERY, "/admin/upload-url", {
    method: "POST", body: JSON.stringify({ kind, content_type: contentType }),
  });

export async function uploadVideo(kind: "teaser" | "full", file: File): Promise<string> {
  const { path, url, content_type } = await getUploadUrl(kind);
  // Direct-to-GCS PUT. The Content-Type must match what the URL was signed with.
  try {
    const resp = await fetch(url, { method: "PUT", headers: { "Content-Type": content_type }, body: file });
    if (!resp.ok) throw new ApiError(resp.status, `upload failed: ${await resp.text()}`);
    return path;
  } catch (err: any) {
    if (err instanceof ApiError) throw err;
    throw new Error(`Video upload to storage failed: ${err?.message || String(err)}`);
  }
}

export const createMovement = (d: {
  name: string; description: string; styleId: string; priceStars: number;
  checkpoints?: number[];   // omit → studio flow; backend skips auto-authoring
  teaserPath: string; fullPath: string;   // from uploadVideo()
}) =>
  req<{ movement_id: string; checkpoint_count: number; reference_status: string }>(
    DELIVERY, "/admin/movement", {
    method: "POST",
    body: JSON.stringify({
      name: d.name, description: d.description, style_id: d.styleId,
      price_stars: d.priceStars, checkpoint_seconds: d.checkpoints,
      teaser_path: d.teaserPath, full_path: d.fullPath,
    }),
  },
  );

export interface UpdateMovementPayload {
  name?: string;
  description?: string;
  styleId?: string;
  priceStars?: number;
  teaserPath?: string;
  fullPath?: string;
}
export const updateMovement = (movementId: string, d: UpdateMovementPayload) =>
  req<{ ok: boolean; movement_id: string; updated: string[] }>(
    DELIVERY, `/admin/movement/${movementId}`, {
    method: "PATCH",
    body: JSON.stringify({
      name: d.name,
      description: d.description,
      style_id: d.styleId,
      price_stars: d.priceStars,
      teaser_path: d.teaserPath,
      full_path: d.fullPath,
    }),
  },
  );

export const deleteMovement = (movementId: string) =>
  req<{ ok: boolean; deleted_movement_id: string }>(
    DELIVERY, `/admin/movement/${movementId}`, { method: "DELETE" },
  );

export const createVariant = (d: {
  movementId: string; styleId: string; avatarId: string; priceStars: number;
  teaserPath: string; fullPath: string;   // from uploadVideo()
}) =>
  req<{ variant_id: string }>(DELIVERY, "/admin/movement-variant", {
    method: "POST",
    body: JSON.stringify({
      movement_id: d.movementId, style_id: d.styleId, avatar_id: d.avatarId,
      price_stars: d.priceStars, teaser_path: d.teaserPath, full_path: d.fullPath,
    }),
  });

export interface UpdateVariantPayload {
  priceStars?: number;
  styleId?: string;
  avatarId?: string;
  teaserPath?: string;
  fullPath?: string;
}
export const updateVariant = (variantId: string, d: UpdateVariantPayload) =>
  req<{ ok: boolean; variant_id: string; updated: string[] }>(
    DELIVERY, `/admin/movement-variant/${variantId}`, {
    method: "PATCH",
    body: JSON.stringify({
      price_stars: d.priceStars,
      style_id: d.styleId,
      avatar_id: d.avatarId,
      teaser_path: d.teaserPath,
      full_path: d.fullPath,
    }),
  },
  );

export const deleteVariant = (variantId: string) =>
  req<{ ok: boolean; deleted_variant_id: string }>(
    DELIVERY, `/admin/movement-variant/${variantId}`, { method: "DELETE" },
  );

export const getFullVideo = (movementId: string) =>
  req<{
    movement_id: string; style_id: string; full_url: string | null;
    skip_guidance: boolean; skip_guidance_price_stars: number;
  }>(DELIVERY, `/movement/${movementId}/full`);

export const likeMovement = (movementId: string) =>
  req<{ liked: boolean; like_count: number }>(
    DELIVERY, `/movement/${movementId}/like`, { method: "POST" },
  );

export const getVariants = (movementId: string) =>
  req<VariantItem[]>(DELIVERY, `/movement/${movementId}/variants`);

export const postProgress = (movementId: string, variantId: string | null, seconds: number) =>
  req<ProgressResponse>(DELIVERY, "/playback/progress", {
    method: "POST",
    body: JSON.stringify({ movement_id: movementId, variant_id: variantId, seconds }),
  });

export const createInvoice = (
  target: { movement_id?: string; variant_id?: string; skip_guidance_movement_id?: string },
) =>
  req<{ invoice_link: string }>(DELIVERY, "/payment/create-invoice", {
    method: "POST", body: JSON.stringify(target),
  });

// ---- pose-scoring-service ------------------------------------------------
export const getCheckpoints = (movementId: string, styleId: string) =>
  req<CheckpointsResponse>(POSE, `/score/checkpoints/${movementId}/${styleId}`);

export interface ReferenceResponse {
  movement_id: string; style_id: string;
  checkpoints: {
    index: number; landmarks: number[][];
    timestamp_seconds: number | null; tolerance: number;
    original_landmarks: number[][] | null; audit_score: number | null;
  }[];
}
export const getReference = (movementId: string, styleId: string) =>
  req<ReferenceResponse>(POSE, `/score/reference/${movementId}/${styleId}`);

export interface AuditedCheckpointPayload {
  index: number;
  timestamp_seconds: number;
  landmarks: number[][];
  original_landmarks: number[][];
  audit_score: number;
  correction_magnitude: number;
  tolerance: number;   // per-checkpoint match gate (30-95)
}
// Persist an author-audited reference (owner-gated). Sends the exact, corrected
// landmarks per checkpoint plus their frame timestamps and audit metadata.
export const saveAuditedReference = (
  movementId: string, styleId: string, checkpoints: AuditedCheckpointPayload[],
) =>
  req<{ ok: boolean; checkpoint_count: number }>(POSE, "/score/authoring-audited", {
    method: "POST",
    body: JSON.stringify({ movement_id: movementId, style_id: styleId, checkpoints }),
  });

export const matchCheckpoint = (
  movementId: string, styleId: string, checkpointIndex: number, landmarks: number[][],
  threshold?: number,
) =>
  req<MatchResult>(POSE, "/score/checkpoint", {
    method: "POST",
    body: JSON.stringify({
      movement_id: movementId, style_id: styleId,
      checkpoint_index: checkpointIndex, landmarks, threshold,
    }),
  });

export const submitAttempt = (
  movementId: string, styleId: string, poses: { index: number; landmarks: number[][] }[],
) =>
  req<AttemptResult>(POSE, "/score/attempt", {
    method: "POST",
    body: JSON.stringify({ movement_id: movementId, style_id: styleId, poses }),
  });

// ---- coaching-agent-service ----------------------------------------------
export const coachNext = (requestedCustomSkin: string | null = null) =>
  req<CoachResult>(COACH, "/coach/next", {
    method: "POST", body: JSON.stringify({ requested_custom_skin: requestedCustomSkin }),
  });
