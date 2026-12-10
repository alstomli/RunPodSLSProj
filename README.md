# FLUX Image Worker

A small, free, non-commercial website that turns text prompts into images with FLUX.1-dev. The
images are generated on GPUs rented on demand from Runpod Serverless. Anyone can sign up; the
Owner pays for the GPUs. Each User signs in and makes Images.

The project is a case study in running a GPU model on Runpod Serverless as a real service: a
web app in front of it, users and storage behind it, limits that keep the bill bounded, and
metrics on cost and wait time.

## How a request flows

```
Browser ──► Web app (Next.js server, on a Runpod pod)
              │  1. checks the User and Site limits
              │  2. stores the Job and submits it to Runpod (ADR 0003)
              ▼
            Runpod Serverless Endpoint ──► Worker (FLUX.1-dev on a GPU)
              │                              returns the PNG
              ▼
            Job follower (in the web app)
              │  3. uploads the PNG to Supabase Storage, marks the Job completed
              ▼
            The User's Gallery
```
