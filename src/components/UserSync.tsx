"use client";

import { useEffect } from "react";
import { useUser } from "@clerk/nextjs";
import { useFolioMutation } from "@/lib/folioData";

/**
 * Keeps folio-api's `users` table in sync with Clerk on every sign-in — mirrors
 * Cha(t)os's UserSync.tsx. Exists so Folio's invite-by-email flow (see
 * ShareDialog/documents.invite) has a real, verified email/displayName to
 * resolve against (a Clerk session token carries neither). Mounted once at the app root so it fires on every entry point,
 * including a collaborator arriving straight at /doc/[id] from a shared link.
 */
export function UserSync() {
  const { user } = useUser();
  const upsertUser = useFolioMutation("users:upsertUser");

  useEffect(() => {
    if (!user) return;
    const email = user.primaryEmailAddress?.emailAddress;
    if (!email) return;
    upsertUser({
      email,
      displayName: user.fullName ?? user.firstName ?? email,
    }).catch((e: unknown) => console.error("Folio: syncing your account failed", e));
  }, [user, upsertUser]);

  return null;
}
