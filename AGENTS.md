# Repository safety rules

## Protect personal information and credentials

- Never commit real email addresses, legal names, phone numbers, home or device locations, personal hostnames/domains, local account paths, screenshots, raw logs, or notebook outputs that identify the owner. Use clearly synthetic placeholders such as `user@example.invalid`.
- Never commit secrets or authentication material, including OAuth client files, client secrets, refresh/access tokens, API keys, Tailscale auth keys, passwords, cookies, private keys, or unredacted runtime state. Do not paste secret values into code, tests, documentation, commit messages, tool output, or agent notes.
- Keep local credentials, runtime results, user-specific workbooks, notebook backups, and debug artifacts ignored. Before staging, verify both `git status --short --ignored` and `git ls-files` so an ignore rule is not mistaken for removal of an already tracked file.
- Keep notebook outputs cleared unless they are intentionally sanitized. Review both notebook cell sources and outputs before adding a notebook.

## Check before every commit or push

- Review the complete staged diff, including binary and generated files. Run the repository's secret scanner on notebooks and inspect other changed text for personal identifiers and credential-shaped strings.
- Check the configured Git author and committer identities with `git var GIT_AUTHOR_IDENT` and `git var GIT_COMMITTER_IDENT`. Use a non-personal noreply address; do not use the owner's personal email in commit metadata.
- Search changed files and commit metadata for account names, personal domains, local usernames, device names, credentials, and private runtime details. Confirm that no ignored or untracked local artifact was staged.
- Do not include secret values in scan reports. Report only the file, line or cell, and secret category.

## If a leak is found

- Remove personal data from the working tree and rewrite every affected branch and tag so the data is absent from reachable history. Verify all refs and historical objects after the rewrite before pushing.
- Revoke or rotate any credential that may have been committed; removing it from Git history does not make an exposed credential safe again.
- Coordinate rewritten history with other collaborators and update the remote refs only after confirming which branches and tags are affected. Do not leave stale backup refs or reflogs that retain the leaked objects in the cleaned repository.
