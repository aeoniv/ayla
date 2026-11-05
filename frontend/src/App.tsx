import { useEffect, useState } from "react";
import { authTelegram, setSessionToken } from "./api/client";
import { getInitData, initTelegram } from "./lib/telegram";
import Admin from "./screens/Admin";
import AuthorStudio from "./screens/AuthorStudio";
import Feed from "./screens/Feed";
import Practice from "./screens/Practice";

type View =
  | { name: "feed" }
  | { name: "practice"; movementId: string; styleId: string }
  | { name: "admin" }
  | { name: "author"; movementId?: string };

const DEV_OWNER = import.meta.env.VITE_DEV_OWNER === "true";

export default function App() {
  const [ready, setReady] = useState(DEV_OWNER);
  const [role, setRole] = useState(DEV_OWNER ? "owner" : "student");
  const [userId, setUserId] = useState("");
  const [authError, setAuthError] = useState<string | null>(null);
  const [view, setView] = useState<View>(DEV_OWNER ? { name: "author" } : { name: "feed" });

  const doAuth = async () => {
    setAuthError(null);
    setReady(false);
    initTelegram();
    const initData = getInitData();
    if (!initData) {
      setAuthError("Open this app from inside Telegram.");
      return;
    }
    try {
      const r = await authTelegram(initData);
      setSessionToken(r.session_token);
      setRole(r.role);
      setUserId(r.user_id);
      setReady(true);
    } catch (e: any) {
      console.error("Auth failed:", e);
      setAuthError(String(e?.message || e));
    }
  };

  useEffect(() => {
    if (DEV_OWNER) return;
    doAuth();
  }, []);

  if (authError) {
    return (
      <div className="center">
        <h2 style={{ margin: 0, fontSize: "20px" }}>Connection Issue</h2>
        <p style={{ opacity: 0.8, fontSize: "14px", margin: "4px 0", maxWidth: "280px" }}>
          {authError}
        </p>
        <button
          className="practice"
          style={{ marginTop: "12px", cursor: "pointer" }}
          onClick={() => doAuth()}
        >
          Retry
        </button>
      </div>
    );
  }
  if (!ready) return <div className="center">Connecting to Hayla…</div>;

  if (view.name === "practice") {
    return (
      <Practice
        movementId={view.movementId}
        styleId={view.styleId}
        onExit={() => setView({ name: "feed" })}
      />
    );
  }
  if (view.name === "admin") {
    return (
      <Admin
        onExit={() => setView({ name: "feed" })}
        onOpenAuthor={(movementId) => setView({ name: "author", movementId })}
      />
    );
  }
  if (view.name === "author") {
    return (
      <AuthorStudio
        movementId={view.movementId}
        onExit={() => setView({ name: "admin" })}
      />
    );
  }
  return (
    <Feed
      isOwner={role === "owner"}
      userId={userId}
      onOpenAdmin={() => setView({ name: "admin" })}
      onPractice={(movementId, styleId) => setView({ name: "practice", movementId, styleId })}
    />
  );
}
