"use client";

import { useState } from "react";

function reloadToSignInDiscardingSignedInPages() {
  window.location.assign(new URL("/sign-in", window.location.origin));
}

export function SignOutButton() {
  const [busy, setBusy] = useState(false);

  async function signOut() {
    setBusy(true);
    await fetch("/api/auth/sign-out", { method: "POST" }).catch(() => undefined);
    reloadToSignInDiscardingSignedInPages();
  }

  return (
    <button type="button" onClick={signOut} disabled={busy}>
      Sign out
    </button>
  );
}
