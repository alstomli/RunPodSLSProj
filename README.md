# FLUX Image Worker

A small, free, non-commercial website that turns text prompts into images with FLUX.1-dev. The
images are generated on GPUs rented on demand from Runpod Serverless. Anyone can sign up; the
Owner pays for the GPUs. Each User signs in, makes Images, and sees only their own Gallery.

The project is a case study in running a GPU model on Runpod Serverless as a real service: a
web app in front of it, users and storage behind it, limits that keep the bill bounded, and
metrics on cost and wait time.

## How a request flows

```
Browser ──► Web app (Next.js server, on a Runpod pod)
              │  1. checks the User and Site limits
              │  2. stores the Job in Supabase, then submits it to Runpod
              ▼
            Runpod Serverless Endpoint ──► Worker (FLUX.1-dev on a GPU)
              │                              returns the PNG
              ▼
            Job follower (in the web app)
              │  3. uploads the PNG to Supabase Storage, marks the Job completed
              ▼
            The User's Gallery
```

The browser never talks to Runpod or Supabase directly; the server does both. Images are
deleted after 7 days.
