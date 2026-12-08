# docs/

| Path | What |
|---|---|
| `model-selection.md` | **Start here.** How each job got its model: candidates, measurements, numbers, trade-offs. |
| `GLOSSARY.md` | Decodes internal labels used in code comments (`design Z`, `C3`, `pc6`, ...). |
| `evals/` | Two curated trainer-eval runs: the DeepSeek V4 Pro baseline (360° rubric) and a Claude Sonnet 5 smoke run with the prompt-caching follow-up. Raw verdicts included. |
| `superpowers/specs/` | Per-feature design docs, written before implementation. |
| `superpowers/plans/` | The implementation plans that coding agents executed. |
| `superpowers/*.md` | Model bake-offs, the provider-switch validation and eval playbooks. |
| `experiments/` | Early Gemini video-grounding experiments (link hit rate, watch vs title verification, demo timestamps). |
| `mocks/` | Static HTML UI mock-ups used during design. |

**About the historical docs.** Specs and plans are kept as engineering evidence, close to how
they were written. Personal data and infrastructure details were removed or generalised:

- the production host appears as "the prod host";
- the domain appears as `coach.example.com`;
- repo paths appear as `<repo>`.

Some docs link to files that exist only in the private original and are not included here:

- the deploy, backup and breach-response runbooks;
- the prod-DB, deploy and feedback-analysis skills;
- playtest feedback logs and most raw eval runs;
- a golden transcript;
- the video-upload prototype scripts.

Those links are intentionally dead.
