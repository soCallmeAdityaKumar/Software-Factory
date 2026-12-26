# Software Factory

A `/factory` command for Claude Code. You describe what you want and name a repo. A team of agents plans it, designs the UI for your approval, builds it in parallel and reviews it. You get a finished branch and decide what happens to it.

It works with any git repo and any language. It adds no files to your repos, and it uses plain git only, so it is not tied to any hosting service or issue tracker.

```
your request
  → Plan            Fable, asks you when a decision is yours
  → Plan check      Opus, before any code exists
  → You approve     bigger jobs only
  → UI design       Opus, a mockup of every screen
  → You approve     always, when there is UI
  → Build           Opus builders in parallel, logic and UI
  → Review          Fable, each part as soon as it is built
      small fixes   Sonnet, then checked by Opus
      deep fixes    back to the Opus builder
  → Final review    a fresh Fable, against your original request
      risky change  a second review by Opus
  → You merge
```

The route depends on the size of the work:

- **Small, low-risk change:** one builder plans and builds it, and one full review follows. There is no plan check and no second reading of the same diff. If it changes the UI, you still approve a design first.
- **Normal job:** the full route above, with up to about five tasks.
- **Bigger request:** split into milestones. Only the first is planned, designed and built. `/factory continue` starts the next once you have approved it.

## Install

You need Claude Code, git and Node 18 or newer. On Windows, use Git for Windows, which includes Git Bash.

**Mac, Linux or Git Bash**

```bash
curl -fsSL https://raw.githubusercontent.com/soCallmeAdityaKumar/Software-Factory/main/install.sh | bash
```

**Windows PowerShell**

```powershell
irm https://raw.githubusercontent.com/soCallmeAdityaKumar/Software-Factory/main/install.ps1 | iex
```

This adds one skill and six agents to `~/.claude`, so `/factory` works in every repo. Run the same line again to update. Settings you edited are kept.

To see what it would write first, or to remove it:

```bash
curl -fsSL https://raw.githubusercontent.com/soCallmeAdityaKumar/Software-Factory/main/install.sh | bash -s -- --dry-run
curl -fsSL https://raw.githubusercontent.com/soCallmeAdityaKumar/Software-Factory/main/install.sh | bash -s -- --uninstall
```

In PowerShell, set `$env:FACTORY_ARGS = '--dry-run'` or `'--uninstall'` before the install line, and clear it afterwards.

To stay on one version, set `FACTORY_REF` to a tag or commit. To install from your own fork or mirror, set `FACTORY_REPO_URL`. From a downloaded copy, run `node install.mjs`.

Job files and temporary checkouts are kept in `~/.claude-factory`. Give Claude access to that folder, or it will ask for permission often:

```
claude --add-dir ~/.claude-factory
```

## Use

| Command | Does |
|---|---|
| `/factory <what to build> <repo path or URL>` | Starts a job |
| `/factory status` | Lists jobs |
| `/factory resume <job>` | Carries on in a new session |
| `/factory approve <job>` | Approves a waiting plan or design, or merges a finished job into its base branch on your computer |
| `/factory rework <job> <feedback>` | Sends it back with your feedback |
| `/factory continue <job>` | Starts the next milestone of a finished job |
| `/factory cancel <job>` | Stops a job and keeps its branches |
| `/factory dashboard` | Opens the board at http://localhost:4777. While a plan or design waits for you, you can read it, edit the plan, ask for changes or approve it there too |

A good request says what the user should be able to do, what is out of scope, and where any design or API contract lives. You can also point it at a file with full instructions.

Nothing is pushed anywhere, and your base branch changes only when you approve.

## Look inside

| Read this | To see |
|---|---|
| `skills/factory/SKILL.md` | The workflow the main session follows |
| `agents/*.md` | What each agent is told |
| `skills/factory/config.json` | Models and limits |
| `skills/factory/house-rules.md` | Your own standards, read by every agent |
| `skills/factory/references/` | The task format and the Android notes |
| `skills/factory/scripts/factory.mjs` | The script that enforces the rules |

## What the script enforces

Agents sometimes say "done" when it is not. These rules do not depend on them:

- No building before the plan passed its check and you approved the design. Only a plan with one task, no risk and nothing to approve may skip the check. Editing the plan after its check, or the design after your approval, closes the gate again until it is checked or approved once more.
- No review until the work is committed and its checks pass on that commit.
- A review counts only for the exact commit it read.
- The final review is skipped only when the job is a single task, without risk, that passed a full review and every check, and merging it changed nothing.
- No merge without both. Conflicts are undone and handed back.
- Tasks that touch the same files never run at the same time.
- After three rejections of the same work, it stops and asks you.

Your approvals are recorded by the main session when you say yes. The script cannot tell who typed the command, so that one step relies on Claude following its instructions.

## Change it

Edit the installed copy in `~/.claude/skills/factory/`. After changing a model, run the install line again to apply it. Changes to the agent files or `SKILL.md` are replaced on update, so make those in a fork.

**Models and limits** are in `config.json`. Some accounts can use Fable only with usage credits. If it is unavailable, the factory switches that role to Opus and tells you. If you know you never have it, set `planner` and `reviewer` to `opus` to skip the failed attempt.

| Setting | Meaning |
|---|---|
| `models` | One per role: `fable`, `opus`, `sonnet`, `haiku` or a full model ID |
| `fallbackModel` | Used when a role's model is not available |
| `maxParallelTasks` | How many tasks are built at once. Raise it if your computer copes |
| `maxReviewRounds` | Rejections before it asks you |
| `maxTasksPerJob` | Bigger plans must be split into milestones |
| `resumeWithinMin` | How long a builder may have been idle and still be resumed. After about five minutes, starting a new one is cheaper |
| `alwaysCopyIfIgnored` | Ignored files every checkout needs, such as `local.properties` |

**Standards** go in `house-rules.md`. **Behaviour** is plain text in `agents/` and `SKILL.md`. To connect a tool of your own later, add a step to `SKILL.md`; the script does not need to know about it.

## Good to know

- Parallel work saves time, not tokens. Small jobs become a single task on purpose.
- Each agent reads a brief cut from the plan for its own task, not the whole plan. They are in the job folder, under `briefs`.
- The dashboard's token panel fills only when Claude Code reports counts to the main session. It can stay empty.
- Test and build commands run one job at a time, because several Gradle builds at once can exhaust a laptop's memory.
- Agents run your project's own build commands. Use it only on code you trust.
- Fable and Opus can share blind spots. Your tests and your own look at the result still matter.

## Tests

```
node --test
```

## License

[MIT](LICENSE)
