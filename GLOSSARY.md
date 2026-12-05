# FLUX Image Worker

A free, non-commercial site that anyone can sign up to, paid for by its Owner, that turns text prompts into images with FLUX.1-dev on Runpod Serverless.

## Language

**Worker**:
One running copy of our code on a rented GPU, which processes jobs.
_Avoid_: Server, pod

**Endpoint**:
Our own Runpod Serverless deployment, which receives jobs and owns the workers that run them.
_Avoid_: API, service

**Endpoint deploy**:
Sending our code and the Endpoint's settings to Runpod, which creates or updates the Endpoint.
_Avoid_: Worker deploy, release

**Public Endpoint**:
A FLUX.1-dev deployment run by Runpod and shared by its customers. It is not part of this project.
_Avoid_: Endpoint (unqualified)

**Job**:
One request to the endpoint, together with its result.
_Avoid_: Task, call

**Image**:
The PNG a job produces from a prompt, together with the settings that made it.
_Avoid_: Picture, photo

**Owner**:
The person who runs the deployment and pays for it. The Owner is not a User, though they may also have one.
_Avoid_: Admin

**User**:
A person who has signed up and signs in to make Images. Each User sees only their own Gallery.
_Avoid_: Account, member

**Gallery**:
All the Images one User has made, newest first.
_Avoid_: History, library

**User limit**:
The most Jobs one User may have Runpod accept in any 24 hours.
_Avoid_: Quota

**Site limit**:
The most Jobs Runpod may accept in any 24 hours from all Users together.
_Avoid_: Global quota

**Wait**:
The time from Runpod accepting a job until a worker starts it, whatever the cause.
_Avoid_: Delay, queue time

**Cold start**:
The wait from a job arriving with no worker running until a worker is ready to process it. One cause of a long Wait.
_Avoid_: Warm-up, boot time
