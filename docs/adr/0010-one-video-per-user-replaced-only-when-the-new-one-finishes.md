# Each User keeps at most one Video, replaced only when the new one finishes

A Video is several MB, and the free Supabase plan has 1 GB of file storage that Images already fill, so a User keeps one Video and no more. Starting a new Video doesn't touch the old one. The old Video and its file are deleted only after the new Video's file is stored and its row is marked completed. A new Video that fails or is cancelled leaves the old one in place, and its own row is deleted once the User has been shown the outcome. We chose this over keeping every Video, the way the Gallery keeps every Image, because the database and Storage would then grow with each Video, and over deleting the old Video when a new one starts, because one failed or cancelled Job would leave the User with nothing.

## Considered Options

- **Keep every Video, like Images**: matches the Gallery, but Videos are many times larger than PNGs and would use up the free plan's Storage quickly.
- **Delete the old Video when a new one starts**: simpler, never two rows, but a failure or a cancel loses a Video the User still wanted.

## Consequences

- A User has at most two Video rows (the finished one and one unfinished new one) and at most one Video file at rest. While the replacement is running there can briefly be two files.
- The replacement follows ADR 0003: the new file is uploaded before the new row is marked completed, and the old Video is deleted file first, then row. Every step is conditional, so a follower running twice is harmless. The follower deletes replaced Videos on every pass, not only right after a Video completes, so one that stopped between the two steps finishes the job next time.
- Deleting a Video row doesn't give its Job back: a record of each accepted Video Job, kept apart from the Video row as `accepted_jobs` is for Images, counts against the User Video limit and the Site Video limit.
- The Video doesn't depend on its Source Image: deleting the Image clears the Video's link to it and keeps the Video. Videos still expire after 7 days, as Images do.
- The UI shows one "Your Video" panel, not a second Gallery.
