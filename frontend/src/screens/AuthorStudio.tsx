import { useCallback, useEffect, useRef, useState } from "react";
import SkeletonOverlay from "../components/authoring/SkeletonOverlay";
import TimelineEditor from "../components/authoring/TimelineEditor";
import { detect, detectImage, initPose, initPoseImage, LANDMARK_NAMES } from "../lib/pose";
import { measureFps, seekTo, seekToFrame, stepFrame } from "../lib/video";
import {
  AUDIT_PASS, AuditedCheckpoint, LM, TOLERANCE_DEFAULT, TOLERANCE_MAX, TOLERANCE_MIN,
  cloneLM, correctionMagnitude, fromLM, toLM, validatePose,
} from "../lib/audit";
import {
  CatMovement, createMovement, getCatalog, getFullVideo, getReference, saveAuditedReference, uploadVideo,
} from "../api/client";

// Draft autosave: the Studio runs in a Telegram webview where an accidental
// swipe/refresh is easy — losing an hour of hand-audited checkpoints is not
// acceptable. Drafts are keyed per movement and cleared on successful save.
const draftKey = (movementId: string) => `ayla-studio-draft:${movementId}`;

function saveDraft(movementId: string, checkpoints: AuditedCheckpoint[]) {
  try {
    if (checkpoints.length) localStorage.setItem(draftKey(movementId), JSON.stringify(checkpoints));
    else localStorage.removeItem(draftKey(movementId));
  } catch { /* storage full/blocked — autosave is best-effort */ }
}

function loadDraft(movementId: string): AuditedCheckpoint[] | null {
  try {
    const raw = localStorage.getItem(draftKey(movementId));
    if (!raw) return null;
    const cps = JSON.parse(raw) as AuditedCheckpoint[];
    if (!Array.isArray(cps) || !cps.length) return null;
    // Older drafts predate per-checkpoint tolerance.
    return cps.map((c) => ({ ...c, tolerance: c.tolerance ?? TOLERANCE_DEFAULT }));
  } catch { return null; }
}

const GUIDE_STEPS = [
  "1. Pick a movement (or upload a video file) to load it.",
  "2. Play or scrub to a key pose — a moment students must hold.",
  "3. Hit \"＋ Pose marker\" to capture the pose at that exact frame.",
  "4. Drag any joint on the skeleton to fix MediaPipe errors, then \"Mark audited\".",
  "5. Repeat for every checkpoint, then \"Save reference\".",
];

interface Props {
  movementId?: string;
  styleId?: string;
  src?: string;            // direct video URL (else the picker/selector is used)
  onExit?: () => void;
}

/**
 * Timeline authoring & auditing studio. The whole point is precision: frames are
 * stepped on the fps grid via requestVideoFrameCallback, MediaPipe runs on the
 * exact painted frame, the overlay maps non-mirrored onto the source video, and
 * every landmark is hand-correctable before a checkpoint is marked 'Audited'.
 */
export default function AuthorStudio({ movementId, styleId, src, onExit }: Props) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null);
  const [videoSrc, setVideoSrc] = useState<string>(src ?? "");
  const [selectedJoint, setSelectedJoint] = useState<number | null>(null);
  const [liveLandmarks, setLiveLandmarks] = useState<LM[] | null>(null);
  const [ready, setReady] = useState(false);
  const [fps, setFps] = useState(30);
  const [duration, setDuration] = useState(0);
  const [currentTime, setCurrentTime] = useState(0);
  const [checkpoints, setCheckpoints] = useState<AuditedCheckpoint[]>([]);
  const [selected, setSelected] = useState<number | null>(null);
  const [busy, setBusy] = useState("");
  const [saved, setSaved] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [showGuide, setShowGuide] = useState(false);
  const [movements, setMovements] = useState<CatMovement[]>([]);
  const [styles, setStyles] = useState<{ style_id: string; name: string }[]>([]);
  const [newCourseName, setNewCourseName] = useState("");
  const [newCourseStyle, setNewCourseStyle] = useState("");
  const [newCoursePrice, setNewCoursePrice] = useState(1);
  const [videoFile, setVideoFile] = useState<File | null>(null);
  const [boundMovement, setBoundMovement] = useState(movementId ?? "");
  const [boundStyle, setBoundStyle] = useState(styleId ?? "");
  const nextId = useRef(0);

  const setVideoRef = useCallback((el: HTMLVideoElement | null) => {
    videoRef.current = el;
    setVideoEl(el);
  }, []);

  const sel = checkpoints.find((c) => c.index === selected) ?? null;

  // Load pose models (IMAGE for static audit, VIDEO for live tracking).
  useEffect(() => {
    Promise.all([initPoseImage(), initPose()])
      .then(() => setReady(true))
      .catch((e) => { setReady(true); setBusy("pose model failed to load: " + String(e)); });
  }, []);

  // Real-time pose tracking over the video when no marker is currently selected.
  useEffect(() => {
    let animId: number | null = null;
    let lastT = 0;
    const v = videoEl;
    if (!v) return;

    const loop = (now: number) => {
      if (now - lastT > 65 && v.videoWidth > 0 && v.readyState >= 2) {
        lastT = now;
        if (selected === null) {
          let raw: number[][] | null = null;
          if (!v.paused) {
            raw = detect(v, v.currentTime * 1000);
          } else {
            raw = detectImage(v);
          }
          if (raw) setLiveLandmarks(toLM(raw));
        }
      }
      animId = requestAnimationFrame(loop);
    };

    animId = requestAnimationFrame(loop);
    return () => {
      if (animId) cancelAnimationFrame(animId);
    };
  }, [videoEl, selected]);

  // If no movement was passed in, offer the owner's catalog to pick from.
  useEffect(() => {
    if (movementId || src) return;
    getCatalog()
      .then((c) => {
        setMovements(c.movements);
        setStyles(c.styles);
        if (c.styles.length && !newCourseStyle) {
          setNewCourseStyle(c.styles[0].style_id);
        }
      })
      .catch(() => { });
  }, [movementId, src, newCourseStyle]);

  // Bind a movement: its /full response carries both the style_id and the video.
  // An unsaved draft for this movement is restored automatically.
  const bindMovement = useCallback(async (mid: string) => {
    if (!mid) return;
    setBusy("loading video…");
    try {
      const full = await getFullVideo(mid);
      setBoundMovement(mid);
      setBoundStyle(full.style_id);
      if (full.full_url) {
        setVideoSrc(full.full_url);
        if (videoRef.current) {
          videoRef.current.src = full.full_url;
          videoRef.current.load();
        }
      }
      const draft = loadDraft(mid);
      if (draft) {
        nextId.current = Math.max(...draft.map((c) => c.index)) + 1;
        setCheckpoints(draft);
        setBusy("restored unsaved draft — save or clear it");
      } else {
        setCheckpoints([]);
        setBusy("");
      }
      setSelected(null);
      setSelectedJoint(null);
      setSaved(false);
    } catch (e) { setBusy("could not load movement: " + String(e)); }
  }, []);

  // Reopen the saved (published) reference for re-editing: hydrate checkpoints
  // from the server, audited-stamped, with their audit trail and tolerances.
  const loadSavedReference = useCallback(async () => {
    if (!boundMovement || !boundStyle) return;
    setBusy("loading saved reference…");
    try {
      const ref = await getReference(boundMovement, boundStyle);
      const cps: AuditedCheckpoint[] = ref.checkpoints.map((c) => {
        const audited = toLM(c.landmarks);
        const original = c.original_landmarks ? toLM(c.original_landmarks) : cloneLM(audited);
        return {
          index: nextId.current++,
          mediaTime: c.timestamp_seconds ?? 0,
          originalCoordinates: original,
          auditedCoordinates: audited,
          auditScore: c.audit_score ?? validatePose(audited).auditScore,
          correctionMagnitude: correctionMagnitude(original, audited),
          audited: true,
          tolerance: c.tolerance ?? TOLERANCE_DEFAULT,
        };
      });
      setCheckpoints(cps); setSelected(null); setSaved(false);
      setBusy(cps.length ? "" : "no saved reference for this movement yet");
    } catch (e) { setBusy("could not load reference: " + String(e)); }
  }, [boundMovement, boundStyle]);

  const onLoaded = useCallback(async () => {
    const v = videoRef.current;
    if (!v) return;
    setDuration(v.duration || 0);
    // measureFps briefly plays the video to sample two frames — give the buffer
    // a moment to arrive first, especially for long GCS-signed URLs.
    await new Promise((r) => setTimeout(r, 200));
    setFps(await measureFps(v));
  }, []);

  const togglePlay = useCallback(() => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) { v.play().then(() => setPlaying(true)).catch(() => { }); }
    else { v.pause(); setPlaying(false); }
  }, []);

  const onFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (!f) return;
    setVideoFile(f);
    setNewCourseName(f.name.replace(/\.[^/.]+$/, ""));
    setPlaying(false);
    setCheckpoints([]); setSelected(null); setSelectedJoint(null); setSaved(false); setBusy("");
    const url = URL.createObjectURL(f);
    setVideoSrc(url);
    if (videoRef.current) {
      videoRef.current.src = url;
      videoRef.current.load();
    }
  };

  // --- timeline actions -----------------------------------------------------
  const onScrub = useCallback(async (t: number) => {
    const v = videoRef.current; if (!v) return;
    await seekTo(v, t);
    setCurrentTime(v.currentTime);
    setSelected(null); // scrubbing off a marker clears the editable overlay
    setSelectedJoint(null);
  }, []);

  const onStepFrame = useCallback(async (dir: 1 | -1) => {
    const v = videoRef.current; if (!v) return;
    const fi = await stepFrame(v, dir, fps);
    setCurrentTime(fi.mediaTime);
  }, [fps]);

  const detectHere = useCallback((): LM[] | null => {
    const v = videoRef.current; if (!v) return null;
    const raw = detectImage(v);
    return raw ? toLM(raw) : null;
  }, []);

  const onAddMarker = useCallback(async () => {
    const v = videoRef.current;
    if (!v) { setBusy("video player not ready"); return; }
    if (!ready) { setBusy("pose detector model still loading, please wait..."); return; }
    if (v.readyState < 2) { setBusy("buffering video frame, please wait..."); return; }
    setBusy("detecting pose…");
    try {
      const fi = await seekToFrame(v, v.currentTime);  // guarantee frame is painted
      const lms = detectHere();
      if (!lms) {
        setBusy("no pose detected on this frame — ensure instructor's full body is visible");
        return;
      }
      const original = lms;
      const audited = cloneLM(lms);
      const auditScore = validatePose(audited).auditScore;
      const cp: AuditedCheckpoint = {
        index: nextId.current++,
        mediaTime: fi.mediaTime,
        originalCoordinates: original,
        auditedCoordinates: audited,
        auditScore,
        correctionMagnitude: 0,
        audited: auditScore >= AUDIT_PASS,
        tolerance: TOLERANCE_DEFAULT,
      };
      setCheckpoints((cs) => [...cs, cp]);
      setSelected(cp.index);
      setSelectedJoint(null);
      setCurrentTime(fi.mediaTime);
      setSaved(false);
      setBusy("");
    } catch (err) {
      setBusy("pose detection error: " + String(err));
    }
  }, [ready, detectHere]);

  const onJumpMarker = useCallback(async (id: number) => {
    const v = videoRef.current; if (!v) return;
    const cp = checkpoints.find((c) => c.index === id);
    if (!cp) return;
    await seekTo(v, cp.mediaTime);
    setCurrentTime(v.currentTime);
    setSelected(id);
    setSelectedJoint(null);
  }, [checkpoints]);

  const onRemoveMarker = useCallback((id: number) => {
    setCheckpoints((cs) => cs.filter((c) => c.index !== id));
    setSelected(null);
    setSelectedJoint(null);
    setSaved(false);
  }, []);

  // Live edit from the overlay drag.
  const onOverlayChange = useCallback((next: LM[]) => {
    if (selected === null) return;
    setCheckpoints((cs) => cs.map((c) => {
      if (c.index !== selected) return c;
      return {
        ...c,
        auditedCoordinates: next,
        auditScore: validatePose(next).auditScore,
        correctionMagnitude: correctionMagnitude(c.originalCoordinates, next),
        audited: false, // any edit invalidates a prior audit stamp
      };
    }));
    setSaved(false);
  }, [selected]);

  const reDetect = useCallback(async () => {
    const v = videoRef.current; if (selected === null || !v) return;
    setBusy("re-detecting…");
    try {
      await seekToFrame(v, sel?.mediaTime ?? v.currentTime);
      const lms = detectHere();
      if (!lms) { setBusy("no pose detected on this frame"); return; }
      setCheckpoints((cs) => cs.map((c) => c.index === selected
        ? {
          ...c, originalCoordinates: lms, auditedCoordinates: cloneLM(lms),
          auditScore: validatePose(lms).auditScore, correctionMagnitude: 0, audited: false
        }
        : c));
      setSelectedJoint(null);
      setBusy("");
    } catch (e) {
      setBusy("re-detect failed: " + String(e));
    }
  }, [selected, sel, detectHere]);

  const markAudited = useCallback(() => {
    if (selected === null) return;
    setCheckpoints((cs) => cs.map((c) =>
      c.index === selected && c.auditScore >= AUDIT_PASS ? { ...c, audited: true } : c));
  }, [selected]);

  const save = useCallback(async () => {
    const ordered = [...checkpoints].sort((a, b) => a.mediaTime - b.mediaTime);
    if (!ordered.length) { setBusy("add at least one checkpoint"); return; }
    if (!ordered.every((c) => c.audited || c.auditScore >= AUDIT_PASS)) { setBusy("audit every checkpoint before saving"); return; }

    let targetMovement = boundMovement;
    let targetStyle = boundStyle;

    // If authoring from a direct uploaded file without a pre-existing movement, create the course first
    if (!targetMovement) {
      if (!videoFile) {
        setBusy("pick a movement or upload a video file first");
        return;
      }
      setBusy("uploading video to storage…");
      try {
        const fullPath = await uploadVideo("full", videoFile);
        const teaserPath = await uploadVideo("teaser", videoFile);
        setBusy("creating new course…");
        const effectiveStyle = newCourseStyle || styles[0]?.style_id || "AQb6lkPW7jH2RPOI4qvK";
        const created = await createMovement({
          name: newCourseName || "New Course",
          description: "",
          styleId: effectiveStyle,
          priceStars: newCoursePrice,
          teaserPath,
          fullPath,
        });
        targetMovement = created.movement_id;
        targetStyle = effectiveStyle;
        setBoundMovement(targetMovement);
        setBoundStyle(targetStyle);
      } catch (uploadErr) {
        setBusy("failed to create course: " + String(uploadErr));
        return;
      }
    }

    setBusy("saving audited reference…");
    try {
      await saveAuditedReference(targetMovement, targetStyle, ordered.map((c, i) => ({
        index: i,
        timestamp_seconds: c.mediaTime,
        landmarks: fromLM(c.auditedCoordinates),
        original_landmarks: fromLM(c.originalCoordinates),
        audit_score: c.auditScore,
        correction_magnitude: c.correctionMagnitude,
        tolerance: c.tolerance,
      })));
      try { localStorage.removeItem(draftKey(targetMovement)); } catch { /* best-effort */ }
      setBusy(""); setSaved(true);
    } catch (e) { setBusy("save failed: " + String(e)); }
  }, [boundMovement, boundStyle, checkpoints, videoFile, newCourseName, newCourseStyle, newCoursePrice, styles]);

  // Autosave the working set on every change so a refresh never loses work.
  useEffect(() => {
    if (boundMovement) saveDraft(boundMovement, checkpoints);
  }, [boundMovement, checkpoints]);

  // Per-checkpoint tolerance edit (does not invalidate the audit — it's a gate
  // setting, not a pose change).
  const onTolerance = useCallback((value: number) => {
    if (selected === null) return;
    setCheckpoints((cs) => cs.map((c) => (c.index === selected ? { ...c, tolerance: value } : c)));
    setSaved(false);
  }, [selected]);

  // Direct src (prop) or a movement passed in — load on mount.
  useEffect(() => { if (src && videoRef.current) videoRef.current.src = src; }, [src]);
  useEffect(() => { if (movementId && !src) bindMovement(movementId); }, [movementId, src, bindMovement]);

  const validation = sel ? validatePose(sel.auditedCoordinates) : null;
  const markers = checkpoints.map((c) => ({ index: c.index, mediaTime: c.mediaTime, audited: c.audited }));

  const orderedIdx = sel
    ? [...checkpoints].sort((a, b) => a.mediaTime - b.mediaTime).findIndex((c) => c.index === sel.index) + 1
    : 0;

  return (
    <div className="author-studio">

      {/* ── top bar ── */}
      <div className="author-top">
        {onExit && <button className="exit" onClick={onExit}>✕</button>}
        <div className="author-title">
          <span className="author-title-main">Authoring studio</span>
        </div>
        <button
          className="author-guide-toggle"
          onClick={() => setShowGuide((v) => !v)}
          title="How to use"
        >?</button>
      </div>

      {/* ── how-to guide ── */}
      {showGuide && (
        <div className="author-guide">
          {GUIDE_STEPS.map((s) => <p key={s}>{s}</p>)}
          <button className="author-guide-close" onClick={() => setShowGuide(false)}>Got it</button>
        </div>
      )}

      {/* ── movement / file picker (only shown when not pre-bound) ── */}
      {(!src || !movementId) && (
        <div className="author-picker">
          {!src && !movementId && movements.length > 0 && (
            <label className="author-picker-label">
              Movement
              <select value={boundMovement} onChange={(e) => bindMovement(e.target.value)}>
                <option value="">— pick one —</option>
                {movements.map((m) => (
                  <option key={m.movement_id} value={m.movement_id}>
                    {m.name}{m.reference_status === "pending" ? " — needs authoring" : ""}
                  </option>
                ))}
              </select>
            </label>
          )}
          {!src && (
            <label className="author-picker-label author-file-label">
              Or upload video
              <input type="file" accept="video/*" onChange={onFile} />
            </label>
          )}
          {!boundMovement && videoSrc && (
            <div style={{ display: "flex", gap: "8px", alignItems: "center", flexWrap: "wrap", margin: "6px 0", padding: "8px 12px", background: "rgba(255,255,255,0.06)", borderRadius: "8px", border: "1px solid rgba(255,255,255,0.12)" }}>
              <span style={{ fontSize: "12px", fontWeight: 600, color: "#f2c14e" }}>New Course:</span>
              <label style={{ fontSize: "12px", color: "#ccc", display: "flex", alignItems: "center", gap: "4px" }}>
                Name
                <input
                  type="text"
                  placeholder="Course name"
                  value={newCourseName}
                  onChange={(e) => setNewCourseName(e.target.value)}
                  style={{ padding: "4px 8px", background: "#111", border: "1px solid #444", color: "#fff", borderRadius: "4px", fontSize: "12px" }}
                />
              </label>
              {styles.length > 0 && (
                <label style={{ fontSize: "12px", color: "#ccc", display: "flex", alignItems: "center", gap: "4px" }}>
                  Style
                  <select
                    value={newCourseStyle}
                    onChange={(e) => setNewCourseStyle(e.target.value)}
                    style={{ padding: "4px 8px", background: "#111", border: "1px solid #444", color: "#fff", borderRadius: "4px", fontSize: "12px" }}
                  >
                    {styles.map((s) => (
                      <option key={s.style_id} value={s.style_id}>{s.name}</option>
                    ))}
                  </select>
                </label>
              )}
              <label style={{ fontSize: "12px", color: "#ccc", display: "flex", alignItems: "center", gap: "4px" }}>
                Price ⭐
                <input
                  type="number"
                  min={0}
                  value={newCoursePrice}
                  onChange={(e) => setNewCoursePrice(+e.target.value)}
                  style={{ width: "55px", padding: "4px 8px", background: "#111", border: "1px solid #444", color: "#fff", borderRadius: "4px", fontSize: "12px" }}
                />
              </label>
            </div>
          )}
          {boundMovement && (
            <>
              <button className="author-load-ref" onClick={loadSavedReference}>
                ⤓ Load saved reference
              </button>
              <span className="author-bound-id">id: {boundMovement}</span>
            </>
          )}
        </div>
      )}

      {/* ── video + skeleton overlay ── */}
      <div className="author-stage">
        <video
          ref={setVideoRef}
          src={videoSrc || undefined}
          className="author-video"
          crossOrigin="anonymous"
          playsInline
          muted
          preload="auto"
          onLoadedMetadata={onLoaded}
          onTimeUpdate={() => setCurrentTime(videoRef.current?.currentTime ?? 0)}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onEnded={() => setPlaying(false)}
        />
        <SkeletonOverlay
          video={videoEl}
          landmarks={sel ? sel.auditedCoordinates : liveLandmarks}
          editable={selected !== null}
          onChange={onOverlayChange}
          selected={selectedJoint}
          onSelect={setSelectedJoint}
        />
        {!ready && (
          <div className="author-stage-overlay">Loading pose model…</div>
        )}
      </div>

      {/* ── timeline + playback controls ── */}
      <TimelineEditor
        duration={duration}
        currentTime={currentTime}
        fps={fps}
        markers={markers}
        selected={selected}
        playing={playing}
        onTogglePlay={togglePlay}
        onScrub={onScrub}
        onStepFrame={onStepFrame}
        onAddMarker={onAddMarker}
        onJumpMarker={onJumpMarker}
        onRemoveMarker={onRemoveMarker}
      />

      {/* ── bottom panel: status + audit card + save ── */}
      <div className="author-panel">
        {busy && <p className="author-busy">{busy}</p>}

        {sel && validation ? (
          <div className="audit-card">
            <div className="audit-head">
              <b>Checkpoint {orderedIdx} — audit skeleton</b>
              <span className={`audit-score ${sel.auditScore >= AUDIT_PASS ? "ok" : "bad"}`}>
                validity {(sel.auditScore * 100).toFixed(0)}%
              </span>
              <span className="audit-corr">Δ {(sel.correctionMagnitude * 100).toFixed(0)}%</span>
            </div>
            {selectedJoint !== null && LANDMARK_NAMES[selectedJoint] && (
              <div style={{ fontSize: "11px", color: "#ffd23f", padding: "2px 0" }}>
                🎯 Selected joint: <b>{LANDMARK_NAMES[selectedJoint]}</b> (drag to adjust)
              </div>
            )}
            <ul className="audit-checks">
              {validation.checks.map((c) => (
                <li key={c.name} className={c.ok ? "ok" : "bad"}>
                  {c.ok ? "✓" : "✕"} {c.name}: {c.detail}
                </li>
              ))}
            </ul>
            <label className="audit-tolerance">
              Match tolerance <b>{sel.tolerance}</b>
              <input
                type="range"
                min={TOLERANCE_MIN}
                max={TOLERANCE_MAX}
                step={1}
                value={sel.tolerance}
                onChange={(e) => onTolerance(Number(e.target.value))}
              />
              <span className="audit-tolerance-hint">
                {sel.tolerance < 60 ? "forgiving" : sel.tolerance < 80 ? "standard" : "strict"}
              </span>
            </label>
            <div className="audit-actions">
              <button onClick={reDetect}>↺ Re-detect</button>
              <button
                className="audit-confirm"
                disabled={sel.auditScore < AUDIT_PASS}
                onClick={markAudited}
              >
                {sel.audited ? "✓ Audited" : "Mark audited"}
              </button>
            </div>
          </div>
        ) : (
          <p className="author-idle-hint">
            {checkpoints.length === 0 ? "Pause on a key pose → ＋ Pose marker" : "Tap a marker to audit it"}
          </p>
        )}

        <div className="author-save">
          <span className="author-save-count">
            {checkpoints.filter((c) => c.audited).length}/{checkpoints.length} checkpoints audited
          </span>
          <button
            className="author-save-btn"
            onClick={save}
            disabled={!checkpoints.length || checkpoints.some((c) => !c.audited)}
          >
            Save reference
          </button>
          {saved && <span className="ok">Saved ✓</span>}
        </div>
      </div>
    </div>
  );
}
