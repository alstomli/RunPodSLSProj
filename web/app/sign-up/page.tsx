import type { Metadata } from "next";
import Link from "next/link";
import { SignUpForm } from "./sign-up-form";

export const metadata: Metadata = { title: "Create an account · FLUX Images" };

export default function SignUpPage() {
  return (
    <main style={{ maxWidth: 360, paddingTop: "15vh" }}>
      <h1 style={{ marginBottom: 16 }}>Create an account</h1>
      <SignUpForm />
      <p style={{ marginTop: 16 }}>
        Already have an account? <Link href="/sign-in">Sign in</Link>
      </p>
    </main>
  );
}
