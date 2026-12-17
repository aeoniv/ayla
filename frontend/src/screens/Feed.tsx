import { useEffect, useRef, useState } from "react";
import { FeedItem, getFeed } from "../api/client";
import MovementCard from "../components/MovementCard";
import Wallet from "../components/Wallet";
import { SettingsIcon, WalletIcon } from "../components/icons";

interface Props {
  isOwner: boolean;
  userId: string;
  onOpenAdmin: (tab?: "overview" | "studio" | "users") => void;
  onPractice: (movementId: string, styleId: string) => void;
}

export default function Feed({ isOwner, userId, onOpenAdmin, onPractice }: Props) {
  const [items, setItems] = useState<FeedItem[]>([]);
  const [activeId, setActiveId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [walletOpen, setWalletOpen] = useState(false);
  const containerRef = useRef<HTMLDivElement>(null);

  const loadFeed = () => {
    setError(null);
    getFeed()
      .then((f) => { setItems(f); setActiveId(f[0]?.movement_id ?? null); })
      .catch((e) => setError(String(e)));
  };

  useEffect(() => {
    loadFeed();
  }, []);

  // Vertical Reels-style: the card most in view becomes "active" (autoplays).
  useEffect(() => {
    const root = containerRef.current;
    if (!root) return;
    const obs = new IntersectionObserver(
      (entries) => {
        for (const e of entries) {
          if (e.isIntersecting && e.intersectionRatio > 0.6) {
            setActiveId((e.target as HTMLElement).dataset.mid ?? null);
          }
        }
      },
      { root, threshold: [0.6] },
    );
    root.querySelectorAll("[data-mid]").forEach((el) => obs.observe(el));
    return () => obs.disconnect();
  }, [items]);

  const topButton = (
    <button
      className="wallet-btn"
      aria-label={isOwner ? "Admin Studio" : "Wallet"}
      onClick={() => (isOwner ? onOpenAdmin("studio") : setWalletOpen(true))}
    >
      {isOwner ? <SettingsIcon /> : <WalletIcon />}
    </button>
  );

  if (error) {
    return (
      <>
        {topButton}
        <div className="center">
          <h2 style={{ margin: 0, fontSize: "20px" }}>Could not load feed</h2>
          <p style={{ opacity: 0.8, fontSize: "14px", margin: "4px 0", maxWidth: "280px" }}>{error}</p>
          <button className="practice" style={{ marginTop: "12px", cursor: "pointer" }} onClick={loadFeed}>
            Retry
          </button>
          <button
            style={{
              marginTop: "8px",
              background: "#222",
              color: "#f2c14e",
              border: "1px solid #f2c14e",
              borderRadius: "999px",
              padding: "8px 18px",
              cursor: "pointer",
              fontWeight: 600,
            }}
            onClick={() => onOpenAdmin("studio")}
          >
            Open Studio
          </button>
        </div>
        {walletOpen && <Wallet isOwner={isOwner} onClose={() => setWalletOpen(false)} />}
      </>
    );
  }

  if (!items.length) {
    return (
      <>
        {topButton}
        <div className="center">
          <h2 style={{ margin: 0, fontSize: "20px" }}>No movements yet</h2>
          <p style={{ opacity: 0.75, fontSize: "14px", margin: "4px 0 14px", maxWidth: "280px" }}>
            {isOwner
              ? "Your catalog is empty. Open the Studio to create and upload new courses!"
              : "New courses will appear here soon. Check back shortly!"}
          </p>
          <button
            className="practice"
            style={{ cursor: "pointer", padding: "12px 24px", fontSize: "15px" }}
            onClick={() => onOpenAdmin("studio")}
          >
            Open Studio
          </button>
          <button
            style={{
              marginTop: "8px",
              background: "transparent",
              border: "1px solid #444",
              color: "#aaa",
              borderRadius: "999px",
              padding: "7px 16px",
              fontSize: "12px",
              cursor: "pointer",
            }}
            onClick={loadFeed}
          >
            Refresh Feed
          </button>
        </div>
        {walletOpen && <Wallet isOwner={isOwner} onClose={() => setWalletOpen(false)} />}
      </>
    );
  }

  return (
    <>
      {topButton}
      <div className="feed" ref={containerRef}>
        {items.map((it) => (
          <div key={it.movement_id} data-mid={it.movement_id} className="feed-slide">
            <MovementCard
              item={it}
              active={activeId === it.movement_id}
              userId={userId}
              onPractice={onPractice}
            />
          </div>
        ))}
      </div>
      {walletOpen && <Wallet isOwner={isOwner} onClose={() => setWalletOpen(false)} />}
    </>
  );
}
