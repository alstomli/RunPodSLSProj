# FLUX Image Worker

A free, non-commercial site that anyone can sign up to, paid for by its Owner, that turns text prompts into images with FLUX.1-dev, and an image into a short video with Wan2.2-TI2V-5B, on Runpod Serverless.

## Language

**Worker**:
One running copy of our code on a rented GPU, which processes jobs.
_Avoid_: Server, pod

**Endpoint**:
One of our own Runpod Serverless deployments, which receives jobs and owns the workers that run them. There are two: the Image Endpoint and the Video Endpoint.
_Avoid_: API, service

**Image Endpoint**:
The Endpoint whose Jobs make Images.
_Avoid_: FLUX endpoint, Endpoint (when the Video Endpoint could be meant)

**Video Endpoint**:
The Endpoint whose Jobs make Videos.
_Avoid_: Wan endpoint, Endpoint (when the Image Endpoint could be meant)

**Endpoint deploy**:
Sending our code and an Endpoint's settings to Runpod, which creates or updates that Endpoint.
_Avoid_: Worker deploy, release

**Public Endpoint**:
A FLUX.1-dev deployment run by Runpod and shared by its customers. It is not part of this project.
_Avoid_: Endpoint (unqualified)

**Job**:
One request to an Endpoint, together with its result: an Image or a Video.
_Avoid_: Task, call

**Image**:
The PNG a job produces from a prompt, together with the settings that made it.
_Avoid_: Picture, photo

**Video**:
The short clip a Job makes from one of the User's Images and a prompt, together with the settings that made it. A User has at most one Video: a new one replaces the old only once it is finished.
_Avoid_: Clip, animation, movie

**Source Image**:
The Image a Video was made from. The Video outlives it.
_Avoid_: Input image, start frame

**Owner**:
The person who runs the deployment and pays for it. The Owner is not a User, though they may also have one.
_Avoid_: Admin

**User**:
A person who has signed up and signs in to make Images and Videos. Each User sees only their own Gallery.
_Avoid_: Account, member

**Gallery**:
All the Images one User has made, newest first. It holds no Videos.
_Avoid_: History, library

**User limit**:
The most Image Endpoint Jobs one User may have Runpod accept in any 24 hours.
_Avoid_: Quota

**Site limit**:
The most Image Endpoint Jobs Runpod may accept in any 24 hours from all Users together.
_Avoid_: Global quota

**User Video limit**:
The most Video Endpoint Jobs one User may have Runpod accept in any 24 hours. Separate from the User limit.
_Avoid_: Video quota

**Site Video limit**:
The most Video Endpoint Jobs Runpod may accept in any 24 hours from all Users together. Separate from the Site limit.
_Avoid_: Global video quota

**Wait**:
The time from Runpod accepting a job until a worker starts it, whatever the cause.
_Avoid_: Delay, queue time

**Cold start**:
The wait from a job arriving with no worker running until a worker is ready to process it. One cause of a long Wait.
_Avoid_: Warm-up, boot time
