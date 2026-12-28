# Container Workspaces

A Paseo plugin. Read `docs/DESIGN.md` first; it holds the contract and what was already verified.

- English for code, comments, docs and commits. Conventional commits.
- Plugin API: https://paseo.sh/docs/reference/plugins.md (large: read the sections you need).
- Check: `npm run typecheck` and `npm test`.

## Safety

- The Paseo daemon on the machine may be running the user's real agents. Don't install, reload or enable this plugin on it, edit `~/.paseo`, or start or stop a daemon without the user's approval. Test in a separate Paseo home.
- Other containers belong to the user. Only touch containers, volumes and networks carrying this plugin's labels. Never run any `docker ... prune`.
- Run at most one test container at a time, with `--memory 1g`, and no more than two test processes.
- Don't install anything globally.
