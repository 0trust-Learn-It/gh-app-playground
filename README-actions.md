# GitHub App Token in GitHub Actions

This repo includes a manual demo workflow at [`.github/workflows/app-token-demo.yml`](.github/workflows/app-token-demo.yml) showing how CI/CD can authenticate as a GitHub App (`<app-slug>[bot]`) instead of storing a static Personal Access Token (PAT).

## Setup

Before running the **GitHub App Token Demo** workflow (`Actions → GitHub App Token Demo → Run workflow`):

1. Add a **repository variable** `APP_CLIENT_ID` with your GitHub App's Client ID (e.g., `Iv23...`).
2. Add a **repository secret** `APP_PRIVATE_KEY` with the full contents of your App's `.pem` private key.
3. Ensure the App is installed on this repository with at least **Issues: Read and write** and **Contents: Read-only**.

> **Keyless option:** The workflow includes a commented-out **Workload Identity Federation (WIF)** block using `id-token: write` (omitting `private-key`). That variant requires an organization-owned private GitHub App with a workload federation policy configured.

---

## 1. How This Differs from the Default `GITHUB_TOKEN`

| | Default `GITHUB_TOKEN` | GitHub App Installation Token |
|---|---|---|
| **Identity** | `github-actions[bot]` (fixed per workflow run) | `<app-slug>[bot]` (your own app identity & audit trail) |
| **Scope** | Single repository only (the repo running the workflow) | Can span multiple selected repos/orgs where the App is installed |
| **Permissions** | Controlled by workflow `permissions:` block and repo defaults | Intersection of App's installed permissions and `permission-*` inputs in the step |
| **Secret management** | Automatic, zero setup | Requires `APP_CLIENT_ID` + `APP_PRIVATE_KEY` (or keyless OIDC/WIF for org apps) |
| **Downstream triggers** | **Does not** trigger other workflows | **Does** trigger downstream workflows |

---

## 2. What Happens During Post-Job Cleanup

`actions/create-github-app-token@v3` automatically registers a **post-job step**. When the job finishes—whether it succeeded or failed—the action calls:

```http
DELETE /installation/token
Authorization: Bearer <minted-token>
```

That immediately revokes the `ghs_...` token (HTTP `204 No Content`) instead of letting it remain valid for its full 1-hour lifetime. (You can opt out with `skip-token-revoke: true`, though keeping the default revocation enabled is strongly recommended.)

---

## 3. Why Commits and PRs Made with This Token Trigger Downstream Workflows

GitHub intentionally prevents **the default `GITHUB_TOKEN`** from triggering new workflow runs (such as `push` or `pull_request` events) to avoid accidental infinite CI loops—where a workflow pushes a commit, which triggers the same workflow again, forever.

A **GitHub App installation token** is treated as an external app identity (`<app-slug>[bot]`) rather than `github-actions[bot]`. Because of that, pushes, commits, tags, and pull requests created with it **do trigger downstream workflows** (just like a PAT would)—making it ideal for release automation, dependency bumps, and bot-opened PRs that still need required CI checks to run.

> **Tip:** When using a GitHub App token to push commits in a workflow that also triggers on `push`, guard against loops using `[skip ci]`, `paths-ignore`, or an `if:` condition checking `github.actor != '<app-slug>[bot]'`.
