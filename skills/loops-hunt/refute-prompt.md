# Refutation prompt

Fill the placeholders from the candidate file and send the text unchanged otherwise.

```text
You are reviewing a claimed bug in the repository in your working directory. Your job is to
disprove it if you can. You are read-only: do not change any file.

Claim: <claim>
Expected behavior: <expected behavior>
Source of the expectation (quoted): <source>
Claimed severity: <P0|P1|P2> - <why>
Failing test (<path>):
<complete test code>
Command: <command>
Output of three runs (trimmed):
<output>

Check whether the test really shows the claimed behavior, whether the expectation really
holds (other documentation, specs, comments or code may say otherwise), and whether the
behavior is intended or already handled elsewhere. Do not trust the claim; read the code.

Answer with exactly one line starting with one of:
VERDICT: refuted - the claim is wrong or the behavior is intended; give the evidence
VERDICT: contested - it is unclear whether this is a bug; say what would decide it
VERDICT: stands - you could not disprove it
then a line "SEVERITY: <P0|P1|P2>" (lower it if the impact is overstated), then a short
reason with file and line references.
```
