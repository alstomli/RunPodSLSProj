import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { appUrl, Browser, createUser } from "./app";

const redirectPath = (response: Response) => new URL(response.headers.get("location")!, appUrl).pathname;

describe("a visitor who isn't signed in", () => {
  it("is sent from the main page to sign-in", async () => {
    const response = await new Browser().get("/");

    expect(response.status).toBe(307);
    expect(redirectPath(response)).toBe("/sign-in");
  });

  it("can open the sign-in page", async () => {
    const response = await new Browser().get("/sign-in");

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("Sign in");
  });

  it("finds a link to sign-up on the sign-in page", async () => {
    const page = await (await new Browser().get("/sign-in")).text();

    expect(page).toMatch(/<a [^>]*href="\/sign-up"[^>]*>Create an account<\/a>/);
  });

  it("can open the sign-up page, which links back to sign-in", async () => {
    const response = await new Browser().get("/sign-up");

    expect(response.status).toBe(200);
    const page = await response.text();
    expect(page).toContain("Create an account");
    expect(page).toMatch(/Already have an account\? <a [^>]*href="\/sign-in"[^>]*>Sign in<\/a>/);
  });

  it("gets 401 from every server route except sign-in and sign-up", async () => {
    const browser = new Browser();
    for (const [method, path] of [
      ["GET", "/api/me"],
      ["POST", "/api/auth/sign-out"],
      ["GET", "/api/no-such-route"],
      ["POST", "/api/jobs"],
      ["GET", "/api/jobs/00000000-0000-4000-8000-000000000000"],
      ["GET", "/api/jobs/current"],
      ["POST", "/api/jobs/00000000-0000-4000-8000-000000000000/cancel"],
      ["GET", "/api/images/00000000-0000-4000-8000-000000000000/file"],
      ["GET", "/api/images/00000000-0000-4000-8000-000000000000/file?download=1"],
      ["GET", "/api/images"],
      ["DELETE", "/api/images/00000000-0000-4000-8000-000000000000"],
    ]) {
      const response = await browser.request(method, path);
      expect(response.status, `${method} ${path}`).toBe(401);
      expect((await response.json()).error).toBeTruthy();
    }
  });
});

describe("signing in", () => {
  it("with a wrong password gets 401 and a message", async () => {
    const user = await createUser();
    const browser = new Browser();

    const response = await browser.post("/api/auth/sign-in", { email: user.email, password: "wrong-password" });

    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe("Wrong email or password.");
    expect((await browser.get("/api/me")).status).toBe(401);
  });

  it("with the right email and password sets a session and shows the main page", async () => {
    const user = await createUser();
    const browser = new Browser();

    const response = await browser.post("/api/auth/sign-in", { email: user.email, password: user.password });

    expect(response.status).toBe(200);
    expect(browser.cookies.size).toBeGreaterThan(0);
    const page = await browser.get("/");
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("Sign out");
  });

  it("lets the server act as that User", async () => {
    const user = await createUser();
    const browser = new Browser();
    await browser.signIn(user);

    const response = await browser.get("/api/me");

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ user: { id: user.id, email: user.email } });
  });

  it("sends a signed-in User from the sign-in page to the main page", async () => {
    const browser = new Browser();
    await browser.signIn(await createUser());

    const response = await browser.get("/sign-in");

    expect(response.status).toBe(307);
    expect(redirectPath(response)).toBe("/");
  });

  it("sends a signed-in User from the sign-up page to the main page", async () => {
    const browser = new Browser();
    await browser.signIn(await createUser());

    const response = await browser.get("/sign-up");

    expect(response.status).toBe(307);
    expect(redirectPath(response)).toBe("/");
  });

  it("with an unknown email gets the same 401 and message", async () => {
    const response = await new Browser().post("/api/auth/sign-in", {
      email: "nobody-here@example.test",
      password: "whatever-password",
    });

    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe("Wrong email or password.");
  });
});

describe("signing out", () => {
  it("ends the session: protected routes return 401 and pages send to sign-in", async () => {
    const browser = new Browser();
    await browser.signIn(await createUser());

    const response = await browser.post("/api/auth/sign-out");

    expect(response.status).toBe(200);
    expect((await browser.get("/api/me")).status).toBe(401);
    expect(redirectPath(await browser.get("/"))).toBe("/sign-in");
  });

  it("also rejects a copy of the old session cookies", async () => {
    const browser = new Browser();
    await browser.signIn(await createUser());
    const copy = browser.clone();

    await browser.post("/api/auth/sign-out");

    expect((await copy.get("/api/me")).status).toBe(401);
  });

  it("leaves the User's other sessions signed in", async () => {
    const user = await createUser();
    const laptop = new Browser();
    const phone = new Browser();
    await laptop.signIn(user);
    await phone.signIn(user);

    await laptop.post("/api/auth/sign-out");

    expect((await phone.get("/api/me")).status).toBe(200);
  });
});

const newEmail = () => `user-${randomUUID()}@example.test`;

describe("signing up", () => {
  it("sets a session as the new User, whose Gallery is empty", async () => {
    const browser = new Browser();
    const email = newEmail();

    const response = await browser.post("/api/auth/sign-up", { email, password: "pw-123456" });

    expect(response.status).toBe(200);
    const me = await browser.get("/api/me");
    expect(me.status).toBe(200);
    const { user } = await me.json();
    expect(user.email).toBe(email);
    expect(await (await browser.get("/api/images")).json()).toEqual({ images: [] });
  });

  it("makes an account the User can sign out of and back in to", async () => {
    const account = { email: newEmail(), password: "pw-123456" };
    const browser = new Browser();
    const { user } = await (await browser.post("/api/auth/sign-up", account)).json();
    await browser.post("/api/auth/sign-out");
    expect((await browser.get("/api/me")).status).toBe(401);

    await browser.signIn(account);

    expect(await (await browser.get("/api/me")).json()).toEqual({ user: { id: user.id, email: account.email } });
  });

  it("refuses an email that already has an account", async () => {
    const existing = await createUser();
    const browser = new Browser();

    const response = await browser.post("/api/auth/sign-up", { email: existing.email, password: "pw-123456" });

    expect(response.status).toBe(409);
    expect(await response.json()).toEqual({
      error: "This email already has an account. Sign in instead.",
      fields: { email: "This email already has an account. Sign in instead." },
    });
    expect((await browser.get("/api/me")).status).toBe(401);
  });

  it("refuses a password shorter than 6 characters, and takes one of exactly 6", async () => {
    const email = newEmail();
    const browser = new Browser();

    for (const password of ["12345", ""]) {
      const response = await browser.post("/api/auth/sign-up", { email, password });

      expect(response.status, password).toBe(400);
      expect(await response.json(), password).toEqual({
        error: "Use a password of at least 6 characters.",
        fields: { password: "Use a password of at least 6 characters." },
      });
    }
    expect((await browser.get("/api/me")).status).toBe(401);
    expect((await browser.post("/api/auth/sign-up", { email, password: "123456" })).status).toBe(200);
  });

  it("says only that sign-up failed when Supabase Auth refuses something other than the email", async () => {
    const browser = new Browser();

    const response = await browser.post("/api/auth/sign-up", { email: newEmail(), password: "p".repeat(80) });

    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: "Sign-up failed. Try again." });
    expect((await browser.get("/api/me")).status).toBe(401);
  });

  it("refuses an email that isn't a valid address", async () => {
    const browser = new Browser();
    for (const email of ["not-an-email", "", "two@@example.test"]) {
      const response = await browser.post("/api/auth/sign-up", { email, password: "pw-123456" });

      expect(response.status, email).toBe(400);
      expect(await response.json(), email).toEqual({
        error: "Enter a valid email address.",
        fields: { email: "Enter a valid email address." },
      });
    }
    expect((await browser.get("/api/me")).status).toBe(401);
  });
});
