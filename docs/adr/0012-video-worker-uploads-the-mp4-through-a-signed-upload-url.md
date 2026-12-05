# The Video Worker uploads the MP4 itself, through a one-time signed upload URL

Images come back from Runpod as base64 inside the Job result, but Runpod caps a `/run` result at 10 MB, which would hold a Video to about 7 MB. So when the web app submits a Video Job, the server creates a signed upload URL for exactly `videos/<user id>/<video id>.mp4` with the service key and puts it in the Job input. The Worker PUTs the MP4 there and returns only facts about it (size, duration, width, height). The Worker still holds no keys: the URL works for that one path, once, for about 2 hours. We chose this over returning base64, which caps quality, and over streaming the result in Runpod's 1 MB chunks, which would make the follower reassemble files and lose a Video to one missing chunk.

## Considered Options

- **Base64 in the Job result, like Images**: no Supabase access from the Worker, but each Video has to stay under about 7 MB.
- **Streamed result**: no Supabase access from the Worker, but much more follower code and a fragile reassembly step.
- **Separate storage (Runpod network volume or S3) with signed URLs**: another service to pay for and secure.

## Consequences

- The Source Image still travels as base64 in the Job input. It is small.
- Adds one more use of the service key to ADR 0001's list: creating a Video's signed upload URL. Users get no insert rights on the `videos` bucket, so their own sessions can't put files there.
- The follower marks a Video completed only after checking that its file exists in Storage, which keeps ADR 0003's order (the file is stored before the row is completed).
- The `videos` bucket's file size limit (50 MB, `video/mp4` only) is the hard backstop, and the Worker encodes at about 15 Mbps, so a 5-second Video is about 10 MB. A failed or refused upload fails the Job with a clear message.
- The upload URL expires about 2 hours after the Job is submitted. A Job whose Wait plus run time goes past that fails on upload, and the User can start it again.
- A Worker can still upload through its URL after its Video's row is gone: a failed or cancelled Video the User has been shown, or one they deleted. Until the URL has expired (2 hours, plus 30 minutes' grace for an upload under way), the Job follower looks up the recent Video Jobs in the record of counted Video Jobs and deletes the file of each one whose Video row no longer exists. Such a file has no row to point to, so deleting it keeps ADR 0003's order, and the User holds at most one Video file at rest (ADR 0010).
- The signed upload URL is visible in the Job input on Runpod's console, which only the Owner sees.
- Because Videos are larger than Images, the owner-checked file route answers HTTP `Range` requests, so browsers can stream and seek. Safari won't play a Video without this.
