# Domain Docs

Single-context layout: `GLOSSARY.md` and `docs/adr/` at the repo root.

## Before Exploring

- Read `GLOSSARY.md` and any ADRs in `docs/adr/` touching your target area.
- Proceed silently when absent; `/domain-modeling` creates them lazily once terms or decisions settle.

## Vocabulary & ADR Discipline

- Use exact terms from `GLOSSARY.md` across issue titles, proposals, hypotheses, and tests; flag missing concepts as potential gaps for `/domain-modeling`.
- Surface any contradiction with an existing ADR explicitly before proceeding:
  > _Contradicts ADR-XXXX (<title>), worth reopening because…_
