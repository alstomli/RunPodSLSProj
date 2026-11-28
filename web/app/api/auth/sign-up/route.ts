import { NextResponse, type NextRequest } from "next/server";
import { requestSession } from "@/lib/session";

export async function POST(request: NextRequest) {
  const input = await request.json().catch(() => null);
  const email = typeof input?.email === "string" ? input.email.trim() : "";
  const password = typeof input?.password === "string" ? input.password : "";

  if (!email) return refused(400, "email", INVALID_EMAIL);
  if (!password) return refused(400, "password", SHORT_PASSWORD);

  const session = await requestSession(request);
  const { data, error } = await session.supabase.auth.signUp({ email, password });

  if (error?.code === "email_address_invalid" || (error?.code === "validation_failed" && /email/i.test(error.message))) {
    return refused(400, "email", INVALID_EMAIL);
  }
  if (error?.code === "user_already_exists" || error?.code === "email_exists") {
    return refused(409, "email", "This email already has an account. Sign in instead.");
  }
  if (error?.code === "weak_password") {
    return refused(400, "password", SHORT_PASSWORD);
  }
  if (error || !data.session || !data.user) {
    if (error) console.error(`Sign-up failed: ${error.code ?? error.status} ${error.message}`);
    const status = error?.status === 429 || error?.status === 400 ? error.status : 502;
    return NextResponse.json({ error: "Sign-up failed. Try again." }, { status });
  }
  return session.respond(NextResponse.json({ user: { id: data.user.id, email: data.user.email } }));
}

const INVALID_EMAIL = "Enter a valid email address.";
const SHORT_PASSWORD = "Use a password of at least 6 characters.";

function refused(status: number, field: "email" | "password", message: string) {
  return NextResponse.json({ error: message, fields: { [field]: message } }, { status });
}
