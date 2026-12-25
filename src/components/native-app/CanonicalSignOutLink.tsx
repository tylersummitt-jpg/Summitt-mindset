"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { useNativeSummittMindsetPlatform } from "@/components/native-app/NativeAppProvider";
import { CANONICAL_SIGN_OUT_PATH } from "@/lib/native-app/canonical-sign-out";

/**
 * Android WebView host observation requires a real main-frame navigation.
 * Browser and iOS keep the existing Next.js Link behavior.
 */
export default function CanonicalSignOutLink({
  className,
  children,
}: {
  className?: string;
  children: ReactNode;
}) {
  const platform = useNativeSummittMindsetPlatform();
  if (platform === "android") {
    return (
      <a href={CANONICAL_SIGN_OUT_PATH} className={className}>
        {children}
      </a>
    );
  }
  return (
    <Link href={CANONICAL_SIGN_OUT_PATH} className={className}>
      {children}
    </Link>
  );
}
