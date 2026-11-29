"use client";

import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, type FormEvent } from "react";
import { callApi } from "../call-api";

export function SignUpForm() {
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const router = useRouter();
  const formRef = useRef<HTMLFormElement>(null);

  // With cacheComponents, Next keeps this page alive in a hidden <Activity> after
  // navigating away and restores it on return. Effect cleanups run on hide, so
  // reset here: otherwise the button stays on its busy label and the password stays filled.
  useEffect(() => {
    const form = formRef.current;
    return () => {
      setBusy(false);
      setError(null);
      form?.reset();
    };
  }, []);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    setBusy(true);
    setError(null);
    const result = await callApi("/api/auth/sign-up", {
      method: "POST",
      json: { email: form.get("email"), password: form.get("password") },
      error: "Sign-up failed. Try again.",
    });
    if (result.ok) {
      router.replace("/");
      router.refresh();
      return;
    }
    setError(result.error);
    setBusy(false);
  }

  return (
    <form ref={formRef} method="post" onSubmit={submit} style={{ display: "grid", gap: 12 }}>
      <label style={{ display: "grid", gap: 4 }}>
        Email
        <input name="email" type="email" autoComplete="email" required />
      </label>
      <label style={{ display: "grid", gap: 4 }}>
        Password (at least 6 characters)
        <input name="password" type="password" autoComplete="new-password" minLength={6} required />
      </label>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      <button type="submit" disabled={busy}>
        {busy ? "Creating your account…" : "Create account"}
      </button>
    </form>
  );
}
