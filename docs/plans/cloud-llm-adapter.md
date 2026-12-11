# Swappable LLM provider — decision: staying local

## Decision (2026-12-10)

**Not scheduled. SonaScribe stays local-only for now.** Cloud chat providers
(Claude, ChatGPT) were considered and declined — not because they are hard to
build, but because the measurement that would justify them has not been done,
and because the promise they cost is worth more than the answer quality they
buy.

This file is kept as a decision record, not a queue. Revision 2's §11 keeps
`AI-02`/`AI-03` deferred for the same reason; nothing here reverses that. If it
is ever revisited, the findings below are the part worth re-reading — they took
more work than the plan did.

Two items survive this decision and stay local — see "Still live" at the end.

## What was found

### Anthropic has no embeddings endpoint

Confirmed from the live docs: *"Anthropic does not offer its own embedding
model."* So a single swappable "provider" is not possible. Ollama fills **two**
roles here — embeddings (`services/search.ts`) and chat
(`services/answering.ts`) — and Claude can fill only the second. Any future
seam needs **two independent slots**, not one.

### Embeddings should never go remote anyway

Changing the embedding provider invalidates the whole index: vectors from
different models are not comparable, so the entire library must be re-embedded,
and with a remote provider the entire library's text leaves in one upload. The
app already isolates by embedding model and chunk version (migration 15), so
nothing silently mixes — but the exposure is the point. One Ask sends one
question and a handful of excerpts; reindexing sends everything.

### Retrieval is the ceiling, not generation

`answerQuestion` hands the chat model at most **5 excerpts**
(`MAX_EXCERPTS = 5`), chosen by brute-force cosine similarity with no reranking
and no hybrid keyword search (`RAG-03`, deferred). A better chat model cannot
answer from a chunk that was never retrieved — it only declines more
gracefully. **Swapping the chat model makes answers better-judged, not
better-informed.** This is the single strongest argument for not starting with
a provider adapter.

### `MAX_EXCERPTS = 5` is a small-model workaround

Five excerpts is roughly 1,000 tokens. The cap exists because small local
models degrade on long contexts, not because more context would not help.
Raising it is free, local, and testable today — and it is the experiment that
would tell us whether retrieval or generation is actually the weak link.

### The promise is already overstated

`CLAUDE.md` says *"Entirely on-device, nothing leaves the machine."* `README.md`
is more careful and already admits a custom Ollama address "sends questions and
excerpts to that server." The absolute claim is inaccurate **today**,
independent of this decision. **"Local-first"** — already the opening word of
both files — is the accurate term. Worth fixing on its own merits.

### If this is ever revisited

- Two slots, chat-only remote, embeddings permanently local.
- Audio never leaves. Hosted STT stays out of scope.
- `safeStorage` is used nowhere in this codebase — OS-keychain storage is net
  new work, and Linux needs an explicit answer when `isEncryptionAvailable()`
  returns false.
- Consent must be per-provider and prominent: a meeting transcript contains
  other people's words, and they did not consent to it being sent anywhere.
- Build the OpenAI-compatible adapter before an Anthropic one — it reaches
  OpenAI and OpenRouter *and* local servers, so it pays off either way.
- If local embedding quality ever becomes the complaint, `voyage-4-nano` is
  open-weight (Apache 2.0) and runs locally — a better answer than a hosted
  embedding provider.

## Still live — both fully local

- [ ] **Raise `MAX_EXCERPTS` and measure.** Bump it (try ~25) in
      `services/answering.ts`, ask real questions against an indexed library,
      and compare answers. Costs nothing, needs no new dependency, and settles
      whether the weak link is retrieval or generation. Do this before any
      other Knowledge Base work.
- [ ] **Optional: an OpenAI-compatible chat adapter pointed only at local
      servers** (LM Studio, `llama.cpp`'s server). Better answers from a
      bigger model on a real GPU, with nothing leaving the machine — the same
      adapter that would later reach a cloud provider, if that is ever wanted.
      Not required; Ollama already works.
- [ ] **Correct the promise** in `CLAUDE.md` to match `README.md`: local-first,
      with the custom-Ollama-address case named. True regardless of this
      decision.
