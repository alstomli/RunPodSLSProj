# Pages tell shared caches not to store them

Every response except the hashed files under `/_next/static`, `/_next/image` and the favicon goes out with `Cache-Control: private, no-store`, set in `web/next.config.ts`. Next prerenders pages with no server data, such as `/sign-in` and the shell of `/`, and marks them `s-maxage=31536000`, which lets a shared cache keep them for a year. A Runpod pod's proxy URL runs through Cloudflare, which honours that header. It kept serving `/sign-in` and `/` from before a deploy for over a day, so Users missed the Create an account link and the Gallery's Delete button. Cloudflare's copy is also served before `proxy.ts` runs, so a visitor who isn't signed in got the main page instead of a redirect to sign-in. We can't configure or purge the Cloudflare in front of a Runpod pod, so the app has to say not to cache.

## Consequences

- Every page is fetched from the pod on each visit. The pages are small, and the scripts and styles they load stay cached under their hashed names.
- Copies Cloudflare stored before this change keep their one-year lifetime until Cloudflare evicts them. They don't change when the new image is deployed.
