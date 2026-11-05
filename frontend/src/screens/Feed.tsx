import { useEffect, useRef, useState } from "react";
import { FeedItem, getFeed } from "../api/client";
import MovementCard from "../components/MovementCard";
import Wallet from "../components/Wallet";
import { SettingsIcon, WalletIcon } from "../components/icons";

interface Props {
  isOwner: boolean;
  userId: string;
  onOpenAdmin: () => void;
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

  if (error) {
    return (
      <div className="center">
        <h2 style={{ margin: 0, fontSize: "20px" }}>Could not load feed</h2>
        <p style={{ opacity: 0.8, fontSize: "14px", margin: "4px 0", maxWidth: "280px" }}>{error}</p>
        <button className="practice" style={{ marginTop: "12px", cursor: "pointer" }} onClick={loadFeed}>
          Retry
        </button>
      </div>
    );
  }
  if (!items.length) return <div className="center">No movements yet.</div>;

  return (
    <>
      <button className="wallet-btn" onClick={() => (isOwner ? onOpenAdmin() : setWalletOpen(true))}>
        {isOwner ? <SettingsIcon /> : <WalletIcon />}
      </button>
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
