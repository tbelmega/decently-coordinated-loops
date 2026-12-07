# Code blocks in OUTBOX.md

The outbox readers (`parseOutbox`, `applyAnswer`, `openSection`) split on headings at the
start of a line and know nothing about code blocks. `outboxHeadingProblems`, which
`bun run check` runs, finds the places where that differs from what the author meant.

## Decision

**Readers stay unaware of code blocks (removed design).** A reader that skips fenced headings
fails silently: one missing or odd delimiter merges two entries, and answering the first
overwrites the second's answer. Splitting on every heading fails visibly, as a bogus entry.

**The check is rewritten from the invariants below, not patched case by case.** It writes
nothing and no reader uses it, so a wrong guess about a code block costs a wrong or missing
diagnostic, never data. That is why it approximates Markdown instead of parsing it. Removing
its code-block tracking too was considered: it would reject malformed example headings, but
pass a well-formed example as a real entry, which is the case worth catching.

## Invariants of the check

1. It reads the open section exactly as the readers do, including the heading that ends it.
2. In that section, a `## ` or `### ` line inside a code block is a problem, because the
   readers act on it. Indenting the line resolves it for both.
3. Outside that section, a heading inside a code block is an example and is not reported.
4. A heading outside every code block gets the ordinary entry validation.
5. A fence closes only on its opener's character, repeated at least as often, alone on its
   line. A backtick fence's opening line has no further backtick.
6. At top level a delimiter indented four spaces or more is content. In a list item it may be
   indented further, and the fence ends with the list item: at the next text in column one.
7. A fence nobody closed runs to the end of the file, so each later open heading is reported;
   the message names closing the block as a remedy.
8. CRLF and LF files give the same result.

Covered obligations: delimiters indented as content do not close a fence (6); a list item's
fence does not reach the next entry (6, 4).

Accepted limits: HTML comments, blockquotes, nested lists and lazy list continuation are not
modeled.
