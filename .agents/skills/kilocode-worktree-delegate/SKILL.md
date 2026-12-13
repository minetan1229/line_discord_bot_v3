---
name: kilocode-worktree-delegate
description: >-
  Standard workflow for delegating lightweight tasks (boilerplate, checks,
  tests, docs) to kilocode CLI (Nemotron 3 Ultra high) inside an isolated git
  worktree and auditing results in the main agent. Use when splitting parallel
  or routine subtasks per AGENTS.md rules 6 and 7.
---

# Git Worktree & Kilocode CLI Delegation

## When to Use

Delegate routine, well-scoped tasks (boilerplate generation, unit test expansion, verification scripts, documentation updates) while keeping architecture decisions and final audits in the main agent.

## Procedure

1. **Create an Isolated Worktree**:
   - Create a temporary branch and worktree from the current workspace without modifying parent directories:
     `git worktree add .worktrees/<task-slug> -b task/<task-slug>`
   - Ensure `.worktrees/` is ignored or cleaned up before finishing so it is never committed accidentally.
2. **Delegate to Kilocode CLI**:
   - Run `kilocode` inside `.worktrees/<task-slug>` targeting model `"Nemotron 3 Ultra"` with high reasoning effort and a narrow, concrete prompt referencing only required `.agents/` docs.
3. **Audit in Main Agent**:
   - Inspect `git -C .worktrees/<task-slug> diff`.
   - Run `node tools/audit-post-edit.mjs` against changed files in the worktree (verify zero comments, zero placeholders/stubs, zero absolute paths, and `tsc --noEmit` passing).
   - Verify `AGENTS.md` and `.agents/rule.md` are untouched.
4. **Integrate & Clean Up**:
   - Merge or cherry-pick audited commits back to the main branch.
   - Remove the worktree and temporary branch:
     `git worktree remove .worktrees/<task-slug>`
     `git branch -d task/<task-slug>`
