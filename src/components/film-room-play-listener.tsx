"use client";

import { useEffect } from "react";

type Playable = {
  on(event: "play", callback: () => void): void;
  on(event: "ended", callback: () => void): void;
  on(event: "error", callback: () => void): void;
  on(event: "timeupdate", callback: (data?: { percent?: number }) => void): void;
  off(event: "play" | "ended" | "timeupdate" | "error", callback?: () => void): void;
};

export function FilmRoomPlayListener({ filmId }: { filmId: string }) {
  useEffect(() => {
    const iframe = document.querySelector<HTMLIFrameElement>("iframe[data-film-room-player]");
    if (!iframe) return;

    let cancelled = false;
    let postedPlay = false;
    let postedProgress = false;
    let postedEnded = false;
    let postedFailure = false;
    let player: Playable | null = null;
    const post = (body: { filmId: string; milestone?: "reached_75" | "ended" | "playback_failed" }) => {
      if (cancelled) return;
      try {
        void fetch("/api/member-experience/film-play", {
          method: "POST",
          headers: { "content-type": "application/json" },
          credentials: "same-origin",
          keepalive: true,
          body: JSON.stringify(body),
        }).catch(() => {});
      } catch {
        // Playback does not depend on the event write.
      }
    };
    const onPlay = () => {
      if (cancelled || postedPlay) return;
      postedPlay = true;
      post({ filmId });
    };
    const onProgress = (data?: { percent?: number }) => {
      if (cancelled || postedProgress) return;
      if (typeof data?.percent !== "number" || data.percent < 0.75) return;
      postedProgress = true;
      post({ filmId, milestone: "reached_75" });
    };
    const onEnded = () => {
      if (cancelled || postedEnded) return;
      postedEnded = true;
      post({ filmId, milestone: "ended" });
    };
    const onError = () => {
      if (cancelled || postedFailure) return;
      postedFailure = true;
      post({ filmId, milestone: "playback_failed" });
    };

    void import("@vimeo/player")
      .then((mod) => {
        if (cancelled) return;
        const instance = new mod.default(iframe) as Playable;
        player = instance;
        instance.on("play", onPlay);
        instance.on("timeupdate", onProgress);
        instance.on("ended", onEnded);
        instance.on("error", onError);
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      try {
        player?.off("play", onPlay);
        player?.off("timeupdate", onProgress);
        player?.off("ended", onEnded);
        player?.off("error", onError);
      } catch {
        // The player can already be gone during navigation.
      }
    };
  }, [filmId]);

  return null;
}
