# English Trainer API migration

This update preserves the existing frontend, `POST /api/speech` request body
and browser replay behavior. Speech now returns mono 24 kHz PCM WAV from
Realtime. TOEIC defaults to GPT-6 Luna over Responses, including image input
for Part 1 and JSON for generation and review. The old GPT-4.1 mini alias and
snapshot migrate automatically; unaffected explicit `TOEIC_MODEL` overrides
keep their prior Chat Completions behavior, except GPT-6 Luna uses Responses.

## Before merging or deploying

- Plan a quiet deployment window. A GitHub merge can trigger Render auto-deploy.
  Keep the existing service, domain, and
  `OPENAI_API_KEY` server-side; a replacement key is only needed if the
  existing API project lacks model access or is otherwise not usable.
- Check the deployed branch and commit, and whether `TOEIC_MODEL` is set.
  Confirm the API project can use both new models. Never copy secrets to
  GitHub, the browser, or a chat.
- Run `npm ci` and `npm test` (Node 18+). The suite uses a real local
  HTTP/WebSocket path with mocked OpenAI responses; it does not test generated
  speech fidelity, API project access, or iPhone playback.
- With a test/staging service or locally using the authorized API project,
  try a vocabulary word, a dictation with contractions/numbers, a Listening
  translation question, a Part 1 A–D script, and a Part 3 dialogue. Compare
  the words and order against the displayed script, listen for omissions or
  additions, and replay once without extra generation. Try iPhone Safari and
  desktop. Do not treat plausible pronunciation as evidence of verbatim speech.
- Generate/review Part 1 with a non-sensitive photo, then Parts 5 and 6.
  Check that the marked answers and explanations match the choices and that
  Part 6 targets four distinct blanks in the passage.
- After deployment, confirm the intended commit is live and repeat the brief
  smoke check at the existing URL. If a regression occurs before the old model
  cutoff, redeploy the known-good revision if needed. After cutoff, the old
  revision is not a working speech fallback.
