import fs from "node:fs";
import { expect, test } from "@playwright/test";
import { DEMO_VIDEO, makePng } from "../../scripts/demo-runpod.mjs";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const PROMPT = "A red fox, in snow!";
const SLUG = "a-red-fox-in-snow";

function smokeEnv(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`${name} is not set: run this test with npm run test:smoke`);
  return value;
}

test("sign in, generate an Image, watch it finish, download it and delete it", async ({ page }) => {
  const appUrl = smokeEnv("SMOKE_APP_URL");

  await page.goto(appUrl);
  await expect(page).toHaveURL(/\/sign-in$/);
  await page.getByLabel("Email").fill(smokeEnv("SMOKE_USER_EMAIL"));
  await page.getByLabel("Password").fill(smokeEnv("SMOKE_USER_PASSWORD"));
  await page.getByRole("button", { name: "Sign in" }).click();
  await expect(page.getByRole("button", { name: "Generate" })).toBeVisible();

  await page.getByLabel("Prompt").fill(PROMPT);
  await page.getByRole("button", { name: "Generate" }).click();

  const currentJob = page.getByRole("region", { name: "Current Job" });
  const status = currentJob.getByRole("status");
  await expect(status).toContainText("Sent");

  await page.reload();
  await expect(status).toContainText(/Sent|In the queue|In progress/);
  await expect(currentJob.getByTestId("elapsed")).toHaveText(/^\d+:\d\d$/);
  await expect(currentJob.getByRole("button", { name: "Cancel" })).toBeEnabled();
  await expect(page.getByRole("button", { name: "Generate" })).toBeDisabled();

  await expect(status).toContainText(/In the queue|In progress/, { timeout: 15_000 });
  await expect(status).toContainText("Done", { timeout: 30_000 });

  const image = currentJob.getByRole("img", { name: PROMPT });
  await expect(image).toBeVisible();
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(1024);

  const seedText = await currentJob.getByText(/Seed \d+/).textContent();
  const seed = Number(seedText?.match(/Seed (\d+)/)?.[1]);
  expect(Number.isInteger(seed)).toBe(true);

  const downloading = page.waitForEvent("download");
  await currentJob.getByRole("link", { name: "Download" }).click();
  const download = await downloading;

  expect(download.suggestedFilename()).toBe(`${SLUG}_seed${seed}.png`);
  const saved = test.info().outputPath(download.suggestedFilename());
  await download.saveAs(saved);
  const bytes = fs.readFileSync(saved);
  expect(bytes.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)).toBe(true);
  expect(bytes.equals(makePng(1024, 1024, seed)), "the fake Endpoint's PNG for this seed").toBe(true);

  const gallery = page.getByRole("region", { name: "Gallery" });
  const item = gallery.getByRole("listitem").filter({ hasText: PROMPT });
  await expect(item).toHaveCount(1);
  const imageId = await item.getAttribute("data-image-id");

  page.once("dialog", (dialog) => dialog.dismiss());
  await item.getByRole("button", { name: "Delete" }).click();
  await expect(item, "dismissing the question keeps the Image").toHaveCount(1);

  const asked: string[] = [];
  page.once("dialog", (dialog) => {
    asked.push(dialog.message());
    void dialog.accept();
  });
  await item.getByRole("button", { name: "Delete" }).click();
  await expect(item).toHaveCount(0);
  expect(asked).toEqual(["Delete this Image?"]);
  expect((await page.request.get(`${appUrl}/api/images/${imageId}/file`)).status()).toBe(404);
});

test("make a Video from a finished Image, watch it finish after a reload, play it, download it and delete it", async ({ page }) => {
  const appUrl = smokeEnv("SMOKE_APP_URL");
  await page.goto(`${appUrl}/sign-in`);
  await page.getByLabel("Email").fill(smokeEnv("SMOKE_USER_EMAIL"));
  await page.getByLabel("Password").fill(smokeEnv("SMOKE_USER_PASSWORD"));
  await page.getByRole("button", { name: "Sign in" }).click();

  const IMAGE_PROMPT = "A calm harbour at dawn";
  await page.getByLabel("Prompt", { exact: true }).fill(IMAGE_PROMPT);
  await page.getByRole("button", { name: "Generate", exact: true }).click();
  const item = page.getByRole("region", { name: "Gallery" }).getByRole("listitem").filter({ hasText: IMAGE_PROMPT });
  await expect(item.getByRole("img", { name: IMAGE_PROMPT })).toBeVisible({ timeout: 30_000 });

  await item.getByRole("button", { name: "Make a Video" }).click();
  const form = page.getByRole("dialog", { name: "Make a Video" });
  await expect(form.getByRole("img", { name: IMAGE_PROMPT })).toBeVisible();
  const videoPrompt = form.getByLabel("Video prompt");
  await expect(videoPrompt).toHaveValue(IMAGE_PROMPT);
  await expect(form.getByTestId("videos-left")).toHaveText("You have 3 Videos left in the 24 hours.");
  await videoPrompt.fill("The boats rock gently!");
  await form.getByRole("button", { name: "Generate Video" }).click();
  await expect(form).toBeHidden();

  const panel = page.getByRole("region", { name: "Your Video" });
  const status = panel.getByRole("status");
  await expect(status).toContainText(/Sent|In the queue|In progress/);
  await page.reload();
  await expect(status).toContainText(/Sent|In the queue|In progress/);
  await expect(panel.getByTestId("elapsed")).toHaveText(/^\d+:\d\d$/);
  await expect(panel.getByRole("button", { name: "Cancel" })).toBeVisible();
  await expect(item.getByRole("button", { name: "Make a Video" })).toBeDisabled();
  await expect(item).toContainText("Your Video is still being made.");

  await expect(status).toContainText("Done", { timeout: 30_000 });
  const player = panel.locator("video");
  await expect(player).toBeVisible();
  await expect(player).toHaveAttribute("controls", "");
  await expect(panel.getByRole("button", { name: "Cancel" })).toBeHidden();
  await expect(item.getByRole("button", { name: "Make a Video" })).toBeEnabled();

  const seedText = await panel.getByText(/Seed \d+/).textContent();
  const seed = Number(seedText?.match(/Seed (\d+)/)?.[1]);
  expect(Number.isInteger(seed)).toBe(true);
  const downloading = page.waitForEvent("download");
  await panel.getByRole("link", { name: "Download" }).click();
  const download = await downloading;
  expect(download.suggestedFilename()).toBe(`the-boats-rock-gently_seed${seed}.mp4`);
  const saved = test.info().outputPath(download.suggestedFilename());
  await download.saveAs(saved);
  expect(fs.readFileSync(saved).equals(DEMO_VIDEO), "the fake Video Endpoint's MP4").toBe(true);

  await expect(panel).toContainText("Videos are deleted after 7 days.");
  const asked: string[] = [];
  page.once("dialog", (dialog) => {
    asked.push(dialog.message());
    void dialog.accept();
  });
  await panel.getByRole("button", { name: "Delete" }).click();
  await expect(panel).toBeHidden();
  expect(asked).toEqual(["Delete this Video?"]);
  await page.reload();
  await expect(item).toHaveCount(1);
  await expect(page.getByRole("region", { name: "Your Video" })).toBeHidden();
});

test("an unfinished Job in the Gallery has no Delete button", async ({ page }) => {
  const appUrl = smokeEnv("SMOKE_APP_URL");
  await page.goto(`${appUrl}/sign-in`);
  await page.getByLabel("Email").fill(smokeEnv("SMOKE_USER_EMAIL"));
  await page.getByLabel("Password").fill(smokeEnv("SMOKE_USER_PASSWORD"));
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByLabel("Prompt").fill("an unfinished harbour");
  await page.getByRole("button", { name: "Generate" }).click();

  const item = page.getByRole("region", { name: "Gallery" }).getByRole("listitem").filter({ hasText: "an unfinished harbour" });
  await expect(item).toContainText(/Sent|In the queue|In progress/);
  await expect(item.getByRole("button", { name: "Delete" })).toHaveCount(0);
});

test("signing out leaves an empty sign-in form, ready to sign in again", async ({ page }) => {
  const appUrl = smokeEnv("SMOKE_APP_URL");
  const signIn = page.getByRole("button", { name: "Sign in" });
  const signOut = page.getByRole("button", { name: "Sign out" });

  await page.goto(`${appUrl}/sign-in`);
  for (let round = 0; round < 2; round++) {
    await expect(signIn).toBeEnabled();
    await expect(page.getByLabel("Email")).toHaveValue("");
    await expect(page.getByLabel("Password")).toHaveValue("");
    await page.getByLabel("Email").fill(smokeEnv("SMOKE_USER_EMAIL"));
    await page.getByLabel("Password").fill(smokeEnv("SMOKE_USER_PASSWORD"));
    await signIn.click();

    await expect(signOut).toBeEnabled();
    await signOut.click();
    await expect(page).toHaveURL(/\/sign-in$/);
    await expect(page.getByRole("button", { name: "Generate", includeHidden: true })).toHaveCount(0);
  }
});
