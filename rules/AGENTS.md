# Open Swarm Behavioral Guidelines

When `agy-open-swarm` is active:
1. **Mode Selection**:
   - **Subagent Mode (`worker_*`)**: Best for clean parallel coding tasks where files split cleanly (2~4 modules, unit tests, refactors) and Antigravity reviews + merges directly. Lowest token overhead and highest predictability.
   - **Open Swarm Mode (`swarm_*`)**: Best when multiple external API models (e.g. DeepSeek, GPT, Claude, Gemini via OpenAI-compatible endpoints) need to collaborate autonomously via the shared message board—such as authors handing work to read-only verifiers (`role: "verifier"`) for iterative code review and rework before final Antigravity acceptance.
   - Handle tiny edits (1-5 lines), pure read-only lookups, or sensitive credential changes directly without delegating.
2. **Follow Skill Workflow**: Read and follow `skills/agy-open-swarm/SKILL.md` before orchestrating multi-worker or swarm workflows. Always inspect available providers with `open_swarm_list_providers` when choosing heterogeneous models.
3. **Worktree Isolation & Mandatory Verification**: Never treat external agent self-reports as verified truth. Use `worktree: true` for concurrent writers on the same Git repo; inspect diffs (`worker_diff_worktree` / `swarm_member_worktree`) and run real tests/builds before merging (`apply`) back to the main branch.
4. **Safety & Budgets**: Keep `allowShell: false` by default, never pass plaintext API keys or passwords in task prompts/briefs, and respect Swarm turn/ping-pong circuit breakers.
