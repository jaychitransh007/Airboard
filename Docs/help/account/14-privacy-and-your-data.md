---
title: Privacy and your data
description: Learn what Airboard processes, stores, retains, exports, and deletes.
category: account
categoryLabel: Account and administration
order: 14
status: reference
audiences: ["everyone", "admins", "security"]
lastVerified: 2026-12-25
sources: ["Docs/Official Launch Readiness.md", "Docs/Commercial Platform Runbook.md", "apps/web/src/features/product/SettingsPage.tsx", "apps/web/app/[marketingSlug]/page.tsx"]
---

This article summarizes the implemented controlled-pilot behavior. It is not a
replacement for the current privacy notice or a contractual commitment.

## Account and board data

Airboard stores identity, organization membership, preferences, consent,
boards and versions, images and videos you add to boards, visibility and
sharing records, integration state, audit events, and billing references
required to operate and secure the service.

Boards remain until you delete them. Deleting a board erases it straight
away, with its versions and images.

Photos you add to a board are saved without their hidden details, such as where
and when they were taken or which camera took them.

## Camera, microphone, and providers

Raw camera and microphone media is processed live and is not stored by
Airboard. While Airo is listening, the sound from your microphone goes to
Deepgram, a speech service in the US, to become text. Mute it with the
microphone button at the top of a board, or turn it off for every board in
**Settings → Preferences**. OpenAI can receive bounded command text and board context only when
deterministic parsing cannot safely finish an explicitly activated command.

Sanitized voice diagnostic events can persist for up to 14 days. They exclude
raw audio and are designed to exclude board labels, transcripts, meeting URLs,
credentials, and secrets.

## Analytics and diagnostics

Product analytics uses allowlisted, content-free event properties and is
deleted after 90 days. A user-created support diagnostic includes versions,
capabilities, permission state, timings, error codes, and trace IDs for seven
days.

## Export or delete your data

Open **Settings** from the profile menu at the top right, then choose
**Privacy & data** to:

- create a support diagnostic;
- request a portable JSON export;
- schedule account deletion;
- cancel an eligible queued request.

Account deletion has a seven-day cancellation window. Completed export payloads
expire after seven days.
