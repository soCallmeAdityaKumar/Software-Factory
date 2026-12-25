# tasks.json format

```json
{
  "approval": false,
  "risk": null,
  "setup": ["npm ci"],
  "copy": [".env.local"],
  "checks": [
    { "name": "unit", "run": "./gradlew testDebugUnitTest", "timeoutMin": 20 },
    { "name": "build", "run": "./gradlew assembleDebug", "timeoutMin": 30 }
  ],
  "tasks": [
    {
      "id": "T1",
      "title": "Expense repository with monthly totals",
      "role": "builder",
      "review": "full",
      "ui": false,
      "needs": [],
      "files": ["app/src/main/java/com/example/data/", "app/src/test/java/com/example/data/"],
      "checks": ["unit"],
      "brief": "What to build and how it fits, pointing at sections of plan.md.",
      "accept": ["monthlyTotals() returns 0 for a month with no expenses, covered by a test"]
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `approval` | `true` if the developer must approve the plan before anything else happens |
| `risk` | `null`, or a short reason that makes a second final review necessary |
| `setup` | Commands run once in each new worktree. Leave empty for Gradle projects |
| `copy` | Git-ignored files the build needs, relative to the repo root. `local.properties` and `app/google-services.json` are always copied if present and ignored. Never read or print their contents |
| `checks` | Required. Run in Git Bash on Windows, so use `./gradlew`, not `gradlew.bat`. Optional `cwd` relative to the repo. They must exit on their own, so no watch modes or servers |
| `role` | `builder` for logic and UI, `fixer` for mechanical edits |
| `ui` | `true` if the task changes what users see. Any such task makes the job wait for an approved design |
| `review` | `full` or `light` |
| `needs` | Tasks that must be merged first |
| `files` | Paths this task will touch. Folders end in `/`. Tasks that overlap never run together, so be accurate: too broad blocks parallel work, too narrow causes conflicts |
| `checks` (in a task) | Subset to run for this task. Omit to run all. Every check runs before the final review |
| `accept` | Observable results, each one checkable |

A check that fails before any work starts is reported and does not block the job until it first passes.
