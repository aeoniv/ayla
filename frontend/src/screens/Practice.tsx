import { useCallback, useEffect, useRef, useState } from "react";
import {
  CheckpointMeta, CoachResult, coachNext, createInvoice, getCheckpoints,
  getFullVideo, getReference, matchCheckpoint, submitAttempt,
} from "../api/client";
import { openInvoice } from "../lib/telegram";
import { CameraIcon, EyeIcon, PlayIcon, TargetIcon } from "../components/icons";
import {
  Anchor, calculatePoseMatch, detect, detectImage, drawSkeleton,
  initPose, initPoseImage, mirrorPose, skeletonAnchor,
} from "../lib/pose";

interface Props {
  movementId: string;
  styleId: string;
  onExit: () => void;
}

type Phase = "loading" | "ready" | "playing" | "gating" | "scoring" | "done" | "error";

export default function Practice({ movementId, styleId, onExit }: Props) {
  const [phase, setPhase] = useState<Phase>("loading");
  const [checkpoints, setCheckpoints] = useState<CheckpointMeta[]>([]);
  const [current, setCurrent] = useState(0);
  const [score, setScore] = useState<number | null>(null);
  const [coach, setCoach] = useState<CoachResult | null>(null);
  const [error, setError] = useState("");
  const [align, setAlign] = useState(true);
  const [ghost, setGhost] = useState(true);
  const [difficulty, setDifficulty] = useState(58);
  const [guided, setGuided] = useState(true);
  const [skipOwned, setSkipOwned] = useState(false);
  const [skipPrice, setSkipPrice] = useState(0);
  const [camReady, setCamReady] = useState(false);
  const [matchedSuccess, setMatchedSuccess] = useState(false);

  const alignRef = useRef(true);
  const ghostRef = useRef(true);
  const thresholdRef = useRef(58);
  const refVideo = useRef<HTMLVideoElement>(null);
  const camVideo = useRef<HTMLVideoElement>(null);
  const overlay = useRef<HTMLCanvasElement>(null);
  const camOverlay = useRef<HTMLCanvasElement>(null);
  const raf = useRef<number | null>(null);
  const latestLm = useRef<number[][] | null>(null);
  const targetLm = useRef<number[][][]>([]);      // reference pose per checkpoint
  const checkpointsRef = useRef<CheckpointMeta[]>([]);
  const regionScores = useRef<Record<string, number> | undefined>(undefined);
  const phaseRef = useRef<Phase>("loading");
  const currentRef = useRef(0);
  const holdStart = useRef(0);
  const lastDetT = useRef(0);
  const camOk = useRef(false);
  const collected = useRef<{ index: number; landmarks: number[][] }[]>([]);

  useEffect(() => { phaseRef.current = phase; }, [phase]);
  useEffect(() => { currentRef.current = current; }, [current]);
  useEffect(() => { alignRef.current = align; }, [align]);
  useEffect(() => { ghostRef.current = ghost; }, [ghost]);
  useEffect(() => { thresholdRef.current = difficulty; }, [difficulty]);

  const finish = useCallback(async () => {
    phaseRef.current = "scoring";
    setPhase("scoring");
    try {
      await submitAttempt(movementId, styleId, collected.current);
    } catch (e) { setError(String(e)); setPhase("error"); return; }
    try { setCoach(await coachNext()); } catch { /* best-effort coach */ }
    phaseRef.current = "done";
    setPhase("done");
  }, [movementId, styleId]);

  const advance = useCallback(() => {
    regionScores.current = undefined;
    holdStart.current = 0;
    const nextIdx = currentRef.current + 1;
    const cps = checkpointsRef.current;
    if (nextIdx < cps.length) {
      currentRef.current = nextIdx;
      setCurrent(nextIdx);
      phaseRef.current = "playing";
      setPhase("playing");
      setScore(null);
      const v = refVideo.current;
      if (v) {
        v.currentTime = Math.max(v.currentTime, cps[nextIdx - 1]?.timestamp_seconds ?? 0) + 0.12;
        v.play().catch(() => { });
      }
    } else {
      finish();
    }
  }, [finish]);

  const triggerMatchSuccess = useCallback(() => {
    if (phaseRef.current !== "gating") return;
    setMatchedSuccess(true);
    const idx = currentRef.current;
    const lm = latestLm.current;
    if (lm) {
      collected.current.push({ index: idx, landmarks: lm });
      matchCheckpoint(movementId, styleId, idx, lm, thresholdRef.current).catch(() => { });
    }
    setTimeout(() => {
      setMatchedSuccess(false);
      advance();
    }, 450);
  }, [movementId, styleId, advance]);

  // Request camera stream and attach to camVideo
  const startCamera = useCallback(async () => {
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "user", width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 24 } },
      });
      if (camVideo.current) {
        camVideo.current.srcObject = stream;
        await camVideo.current.play().catch(() => { });
      }
      camOk.current = true;
      setCamReady(true);
    } catch (err) {
      console.warn("Camera init failed:", err);
      camOk.current = false;
      setCamReady(false);
    }
  }, []);

  // Preload video, checkpoints, reference, and pose models
  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const [full, cps] = await Promise.all([
          getFullVideo(movementId),
          getCheckpoints(movementId, styleId).catch(() => ({
            movement_id: movementId, style_id: styleId, checkpoints: [],
          })),
        ]);
        if (cancelled) return;
        setCheckpoints(cps.checkpoints);
        checkpointsRef.current = cps.checkpoints;
        setSkipOwned(full.skip_guidance);
        setSkipPrice(full.skip_guidance_price_stars);
        if (refVideo.current && full.full_url) {
          refVideo.current.src = full.full_url;
          refVideo.current.load();
        }
        getReference(movementId, styleId)
          .then((ref) => {
            targetLm.current = ref.checkpoints.map((c) => c.landmarks);
          })
          .catch(() => { });
        await Promise.all([initPose(), initPoseImage()]).catch(() => { });
        startCamera().catch(() => { });
        setPhase("ready");
        loop(performance.now());
      } catch (e) {
        setError(String(e));
        setPhase("error");
      }
    })();

    function loop(t: number) {
      if (cancelled) return;
      const cv = overlay.current, cam = camVideo.current, av = refVideo.current;
      const pipCv = camOverlay.current;
      const cps = checkpointsRef.current;

      // 1. Frame-accurate keyframe pause check (runs every animation frame)
      if (phaseRef.current === "playing" && guided && cps.length > 0) {
        const cp = cps[currentRef.current];
        if (cp && av && av.currentTime >= cp.timestamp_seconds) {
          av.pause();
          av.currentTime = cp.timestamp_seconds; // Freeze exactly on the keyframe
          phaseRef.current = "gating";
          setPhase("gating");
          holdStart.current = 0;
        }
      }

      const gating = phaseRef.current === "gating";

      // 2. Avatar Ghost Skeleton (Target to copy)
      let anchor: Anchor | null = null;
      let tgt = targetLm.current[currentRef.current];
      // On-the-fly fallback: if target pose isn't populated, detect it directly from paused video frame
      if (gating && (!tgt || tgt.length < 33) && av && av.videoWidth > 0 && av.readyState >= 2) {
        const fallbackLm = detectImage(av);
        if (fallbackLm && fallbackLm.length >= 33) {
          targetLm.current[currentRef.current] = fallbackLm;
          tgt = fallbackLm;
        }
      }

      if (cv) {
        if (cv.width !== cv.clientWidth) cv.width = cv.clientWidth;
        if (cv.height !== cv.clientHeight) cv.height = cv.clientHeight;
        cv.getContext("2d")?.clearRect(0, 0, cv.width, cv.height);

        const avA = av && av.videoWidth ? av.videoWidth / av.videoHeight : undefined;
        if (gating && tgt && tgt.length >= 33) {
          if (ghostRef.current) {
            drawSkeleton(cv, tgt, { fit: "cover", srcAspect: avA, ghost: true, clear: false });
          }
          anchor = skeletonAnchor(cv, tgt, { fit: "cover", srcAspect: avA });
        }
      }

      // 3. User Live Camera Inference & Mirror Display
      if (camOk.current && cam && cam.videoWidth > 0 && cam.readyState >= 2) {
        if (t - lastDetT.current > 55) {
          lastDetT.current = t;
          let lm: number[][] | null = null;
          try { lm = detect(cam, t); } catch { /* detector hiccup */ }
          if (lm) latestLm.current = mirrorPose(lm);
        }

        const view = latestLm.current;
        if (view) {
          // Draw on Selfie PiP canvas
          if (pipCv) {
            if (pipCv.width !== pipCv.clientWidth) pipCv.width = pipCv.clientWidth;
            if (pipCv.height !== pipCv.clientHeight) pipCv.height = pipCv.clientHeight;
            pipCv.getContext("2d")?.clearRect(0, 0, pipCv.width, pipCv.height);
            const camA = cam.videoWidth / cam.videoHeight;
            drawSkeleton(pipCv, view, {
              fit: "cover",
              srcAspect: camA,
              regionScores: gating ? regionScores.current : undefined,
              matchThreshold: gating ? thresholdRef.current : undefined,
              clear: false,
            });
          }

          // Draw on Main Overlay (aligned to avatar anchor)
          if (cv) {
            const camA = cam.videoWidth / cam.videoHeight;
            drawSkeleton(cv, view, {
              regionScores: gating ? regionScores.current : undefined,
              srcAspect: camA,
              alignTo: alignRef.current && anchor ? anchor : undefined,
              matchThreshold: gating ? thresholdRef.current : undefined,
              clear: false,
            });
          }
        }
      }

      // 4. Real-time Client Pose Matching & Automatic Resume
      if (gating && tgt && latestLm.current) {
        const match = calculatePoseMatch(tgt, latestLm.current, thresholdRef.current);
        setScore(match.score);
        regionScores.current = match.regionScores;

        if (match.matched) {
          if (holdStart.current === 0) {
            holdStart.current = t;
          } else if (t - holdStart.current > 300) {
            // Held pose for >= 300ms! Trigger match success & auto-resume
            holdStart.current = 0;
            triggerMatchSuccess();
          }
        } else {
          holdStart.current = 0;
        }
      }

      raf.current = requestAnimationFrame(loop);
    }

    return () => {
      cancelled = true;
      if (raf.current) cancelAnimationFrame(raf.current);
      (camVideo.current?.srcObject as MediaStream | null)?.getTracks().forEach((tr) => tr.stop());
    };
  }, [movementId, styleId, guided, checkpoints, triggerMatchSuccess]);

  // Begin requires a user gesture
  async function begin() {
    setGuided(true);
    const v = refVideo.current;
    if (v) {
      v.currentTime = 0;
      v.muted = false;
      try { await v.play(); }
      catch { v.muted = true; await v.play().catch(() => { }); }
    }
    await startCamera();
    phaseRef.current = "playing";
    setPhase("playing");
  }

  // Watch full form without guidance pauses
  async function beginUnguided() {
    if (!skipOwned) {
      try {
        const { invoice_link } = await createInvoice({ skip_guidance_movement_id: movementId });
        const status = await openInvoice(invoice_link);
        if (status !== "paid") return;
        setSkipOwned(true);
      } catch { return; }
    }
    setGuided(false);
    camOk.current = false;
    const v = refVideo.current;
    if (v) {
      v.muted = false;
      try { await v.play(); }
      catch { v.muted = true; await v.play().catch(() => { }); }
    }
    phaseRef.current = "playing";
    setPhase("playing");
  }

  // Backup timeupdate pause trigger
  const onTimeUpdate = useCallback(() => {
    const v = refVideo.current;
    if (!v || phaseRef.current !== "playing" || !guided || !checkpoints.length) return;
    const cp = checkpoints[currentRef.current];
    if (cp && v.currentTime >= cp.timestamp_seconds) {
      v.pause();
      v.currentTime = cp.timestamp_seconds;
      phaseRef.current = "gating";
      setPhase("gating");
      holdStart.current = 0;
    }
  }, [checkpoints, guided]);

  return (
    <div className="practice immersive">
      <button className="exit" onClick={onExit} aria-label="Exit Practice">✕</button>

      {/* Main Avatar Video */}
      <video
        ref={refVideo}
        className="avatar-fs"
        playsInline
        muted
        onTimeUpdate={onTimeUpdate}
        onEnded={() => {
          if (!guided || checkpoints.length === 0) setPhase("done");
        }}
      />
      <canvas ref={overlay} className="pose-overlay" />

      {/* Floating Selfie Camera PiP Window */}
      {(phase === "playing" || phase === "gating") && guided && (
        <div className={`cam-pip ${camReady ? "active" : "offline"}`}>
          <video ref={camVideo} className="cam-pip-video" playsInline muted />
          <canvas ref={camOverlay} className="cam-pip-canvas" />
          <div className="cam-pip-badge">
            <span className={`cam-dot ${camReady ? "live" : ""}`} />
            {camReady ? "You (Live)" : "Camera Off"}
          </div>
          {!camReady && (
            <button className="cam-enable-btn" onClick={startCamera}>
              Enable Camera
            </button>
          )}
        </div>
      )}

      {/* Match Celebration Pop */}
      {matchedSuccess && (
        <div className="match-success-burst">
          <h2>Perfect Match! ✓</h2>
          <p>Resuming to next posture…</p>
        </div>
      )}

      {/* Gating Top Banner */}
      {phase === "gating" && (
        <div className="gating-banner">
          <span className="pulse-dot" />
          <b>Pose Paused: Match posture to continue</b>
        </div>
      )}

      {phase === "loading" && <div className="center">Loading avatar & postures…</div>}

      {phase === "ready" && (
        <div className="begin-gate">
          <h3 className="gate-title">How do you want to learn?</h3>
          <div className="gate-cards">
            <button className="gate-card" onClick={begin}>
              <span className="gate-ico"><CameraIcon size={30} /></span>
              <b>With guidance</b>
              <small>Your camera tracks your pose. The video pauses at each key posture until you match it — limbs glow green when right.</small>
              <span className="gate-price free">Included</span>
            </button>
            <button className="gate-card alt" onClick={beginUnguided}>
              <span className="gate-ico"><PlayIcon size={30} /></span>
              <b>Skip guidance</b>
              <small>Watch the full form start to finish at your own pace. No camera, no pauses.</small>
              <span className="gate-price">{skipOwned ? "Owned ✓" : `⭐${skipPrice}`}</span>
            </button>
          </div>
        </div>
      )}

      {guided && (phase === "playing" || phase === "gating") && (
        <>
          <div className="checkpoint-pill">
            {checkpoints.map((_, i) => (
              <span key={i} className={i < current ? "dot done" : i === current ? "dot now" : "dot"} />
            ))}
            <span className="cp-num">{checkpoints.length ? `${current + 1}/${checkpoints.length}` : "0/0"}</span>
          </div>

          <div className="control-dock">
            <button
              className={ghost ? "dock-btn on" : "dock-btn"}
              onClick={() => setGhost((g) => !g)}
              aria-label="Toggle ghost skeleton"
            >
              <EyeIcon size={18} />
              <small>Ghost</small>
            </button>
            <button
              className={align ? "dock-btn on" : "dock-btn"}
              onClick={() => setAlign((a) => !a)}
              aria-label="Toggle skeleton alignment"
            >
              <TargetIcon size={18} />
              <small>Align</small>
            </button>
            <label className="difficulty">
              <small>Easy</small>
              <input
                type="range"
                min={45}
                max={90}
                value={difficulty}
                onChange={(e) => setDifficulty(+e.target.value)}
              />
              <small>Hard</small>
            </label>
          </div>
        </>
      )}

      {/* Match Meter with Instant Feedback and Force/Skip Button */}
      {phase === "gating" && (
        <div className="match-meter">
          <div className="mm-track">
            <div
              className="mm-fill"
              style={{
                height: `${Math.max(0, Math.min(100, score ?? 0))}%`,
                background: (score ?? 0) >= difficulty ? "#2ecc71" : "#ff4d4d",
              }}
            />
            <div className="mm-threshold" style={{ bottom: `${difficulty}%` }} />
          </div>
          <div className="mm-num">{score !== null ? Math.round(score) : "—"}</div>
          <small className="mm-target">{difficulty}% to pass</small>
          <button
            className="mm-match-btn"
            onClick={triggerMatchSuccess}
            title="Simulate or force pose match"
          >
            Match Pose ➔
          </button>
        </div>
      )}

      {phase === "scoring" && <div className="center">Scoring your run…</div>}

      {phase === "done" && !coach && (
        <div className="coach">
          <h3>Full form complete!</h3>
          <p>You matched every posture in this movement.</p>
          <button onClick={onExit}>Back to feed</button>
        </div>
      )}

      {phase === "done" && coach && (
        <div className="coach">
          <h3>Your coach</h3>
          <p>{coach.note}</p>
          {coach.suggested_next.movement_id && (
            <p className="next">
              Try next: {coach.suggested_next.movement_name || coach.suggested_next.movement_id}
            </p>
          )}
          <button onClick={onExit}>Back to feed</button>
        </div>
      )}

      {phase === "error" && (
        <div className="center">
          Something went wrong.<br />{error}
          <br /><br />
          <button onClick={onExit}>Back</button>
        </div>
      )}
    </div>
  );
}
