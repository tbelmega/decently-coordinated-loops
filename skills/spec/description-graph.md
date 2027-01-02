# Description Graph

A Value Proposition explains who benefits, from what and why. A Capability
describes what the product enables. Both can start with one sentence and
change frequently. Record meaningful trade-offs when known. Separate observed
evidence, owner decisions and hypotheses. Never invent a quotation. Distinguish
planned behavior from what ships.

Use the project's conventions. Normally commit publishable value pages under
`docs/value/` and reuse a feature page or area README under `docs/features/`
as a capability. No second copy, registry, required parent or reverse link.
Keep sensitive reasoning and identifying evidence in authorized private storage.

## Choosing context

At the start of an attended spec, search the relevant product and feature docs.
In one question offer named matches with reasons and show inherited values.
Allow any combination of either role, defining a new thin page together before
drafting, or proceeding unlinked. Honor choices already made. With no pages,
offer creation or no links. Create only requested context under local rules.
Never require discovery. Unattended, carry established links and leave uncertain
ones unset. Follow the usual escalation rules for consequential uncertainty.

## Linking and reading

Illustrative section in a spec or converted page:

```md
## Product context
- Capability: [Decision queue](../features/queue.md)
- Value proposition: [Protect attention](../value/attention.md)
```

Repeat either bullet as needed. Use plain relative Markdown paths within
the same approved root, percent-encoding spaces or parentheses. For an external
spec referring to the product, use a project-relative code span instead, for
example `` - Capability: `docs/features/queue.md` ``. Never infer a repository
from link text. A capability links its values in the same way.

From the installed DCL checkout run
`bun tools/cli-product-context.ts PROJECT_ROOT SOURCE_FILE [AUTHORIZED_DATA_ROOT]`
with absolute paths. Read the supplied source and the returned working pages.
The optional third argument allows links within the authorized private data
checkout. Keep that output private. A root can name both roles. Only direct
capabilities contribute inherited values. Resolve each page once. Optional
omissions are visible and do not block work. Review uses pinned evidence.
Respect existing approval and cross-host reachability requirements.

## Finalization and conversion

Suggest a specific minimal edit or new page with reasons only for a substantial
uncovered or changed capability, new value or conflict with existing intent.
Let the owner accept, edit, defer or decline within the conversation. Resolve
material spec conflicts as usual. Documentation alone never blocks approval.
Otherwise say nothing.

Where the project converts specs to feature documentation, update or create
the relevant durable pages before retirement. Preserve existing unrelated
links, redistribute relevant ones by feature, rebase paths from each destination
and remove self-links. Describe actual shipped behavior. Omit private links
and details from shared pages and explain omissions privately. Check lookup
from each new location without relying on the retired source.

Before deletion, verify the review source remains reachable for every selected
review path. Keep approved commitments intact. If local practice repoints
`links.spec`, copy the exact approved commitments under a unique
`## Approved commitments` heading in the replacement and compare against the
approved original. Keep all surrounding material contextual. Verify the chosen
reviewer can actually receive that block under existing permissions. A private
item alone cannot supply it to a committed-tree reviewer. A link change grants
no authority. If any check fails, retain the original and surface the conflict.
Never switch reviewers, expose private content or substitute shipped behavior
to get through conversion.
