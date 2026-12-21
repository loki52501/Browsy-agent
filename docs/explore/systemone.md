# System One (Jev): what we found by trying it

Probed on 2026-12-20 with the real key (`JEV_API_KEY`) and made-up messages only. Script: `explore/systemone/probe.ts`. Model: `jev-1.16.0`.

## The job

Decide whether a message belongs to a running task or starts a new one. One request per message: one yes/no question per running task, one "does this start something new", one "does this ask for several things". Code decides from the answers (`decide` in `src/judge/systemone.ts`).

## Result: 10 made-up messages against 2 running tasks

| Message | Decision | Key answers |
|---|---|---|
| "9:30 is fine" (the table task had asked 7pm or 9:30pm) | Table task | 0.99 |
| "actually make it three people" | Table task | 0.97 |
| "get the one with 32gb ram" | Laptop task | 0.97 |
| "how is it going with the macbook?" | Laptop task | 0.99 |
| "find me a flight to Goa next weekend" | New task | new 0.99 |
| "what is the weather in Delhi tomorrow" | New task | new 0.99 |
| "make it cheaper" | Laptop task | 0.87 (I had guessed it would ask; its reading is fair, the laptop task is about price) |
| "yes" | Asks which task | table 0.44, laptop 0.12 |
| "cancel that" | Asks which task | table 0.71, laptop 0.63 |
| "book the table and also check train tickets to Pune" | Asks which task | new 0.94, table 0.71, several 0.99 |

## Timings and size

- First call 828 ms (connection set-up). The next nine: 60 to 169 ms each.
- About 715 input tokens per request with two running tasks and four questions.

## What this tells us

- It is fast enough to run on every message without being felt.
- **A bare "yes" is not settled by the model alone** (0.44). When exactly one task is waiting for an answer, code should send a short reply there without asking. That is a rule for the truth table, not a wording fix.
- **The "several" question works** (0.99 on the two-task message, 0.01 to 0.02 elsewhere), so the slower model call that splits a message is needed only when it says yes.
- A message that both continues a task and starts another lands in "ask". With "several" high, code can split first and route each part.

## Not tried

- More than two running tasks, long task histories, other languages, voice-note transcripts.
- Ten cases is a smoke test, not an accuracy figure.

## What the data model must hold because of System One

- Nothing of its own: it keeps no state. To be able to audit a decision, we store per decision: the message, the tasks it was compared with, each answer's number, and the outcome.
