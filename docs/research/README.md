# Research

Dated research reports from Milestone 1, kept as background for the ADRs and open issues they fed. Each is a snapshot of what was true when it was written; the status header at the top of each file gives its date, build and related ADRs. **Check against the code before relying on any of it.** The decisions themselves live in [`docs/adr/`](../adr/).

| Report | Written | Research issue | Informs |
| --- | --- | --- | --- |
| [Rich interactive reply primitives](rich-reply-primitives.md) | 14 Dec 2026 | [#27](https://github.com/NafisAli/forever-ai-companion/issues/27) | [ADR-0012](../adr/0012-diegetic-microcopy-and-semantic-cue-contract.md), `ui/RichText.lua`, [#53](https://github.com/NafisAli/forever-ai-companion/issues/53), [#55](https://github.com/NafisAli/forever-ai-companion/issues/55) |
| [`t3code` ACP architecture](t3code-acp-architecture.md) | 11 Dec 2026 | [#17](https://github.com/NafisAli/forever-ai-companion/issues/17) | [ADR-0007](../adr/0007-acp-first-engine-and-session-lifecycle.md), [#50](https://github.com/NafisAli/forever-ai-companion/issues/50), [#51](https://github.com/NafisAli/forever-ai-companion/issues/51), [#52](https://github.com/NafisAli/forever-ai-companion/issues/52) |
| [DaylightUI compatibility](daylightui-compatibility.md) | 11 Dec 2026 | [#19](https://github.com/NafisAli/forever-ai-companion/issues/19) | [ADR-0010](../adr/0010-lore-native-ui-surfaces-and-dual-theme-seam.md), [ADR-0012](../adr/0012-diegetic-microcopy-and-semantic-cue-contract.md), [#49](https://github.com/NafisAli/forever-ai-companion/issues/49), [#64](https://github.com/NafisAli/forever-ai-companion/issues/64), [#65](https://github.com/NafisAli/forever-ai-companion/issues/65) |

## Left in archive tags

These two were superseded, so they stay out of `next`. Read them with `git show archive/research/<slug>:docs/research/<slug>.md`.

- `archive/research/downlink-slot-ceiling` ([#18](https://github.com/NafisAli/forever-ai-companion/issues/18)): superseded by [ADR-0014](../adr/0014-nested-slot-pool-scaling-and-synchronous-codec.md); its math assumes the old 2,000-slot pool.
- `archive/research/forever-db-endpoints` ([#31](https://github.com/NafisAli/forever-ai-companion/issues/31)): absorbed into [ADR-0013](../adr/0013-forever-almanac-and-live-search-knowledge.md) and the base guide's source steering.
