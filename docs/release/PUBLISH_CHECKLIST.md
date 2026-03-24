# Publish Checklist

## Before pushing

- Confirm `.env` is not included
- Confirm `config/projects.json` does not contain local private paths
- Confirm `data/`, `dist/`, `node_modules/`, `.venv-feishu-asr/` are not included
- Confirm repository description and topics are ready
- Confirm README first screen copy matches product positioning
- Confirm screenshots or cover image are prepared
- Confirm `npm run check`, `npm run build`, `npm test` all pass

## Suggested first commit contents

- source code
- public admin console
- scripts
- tests
- `.env.example`
- `config/projects.example.json`
- generic `config/projects.json`
- `README.md`
- `CHANGELOG.md`
- `LICENSE`
- `docs/release/*`

## GitHub page setup

- Fill About text from `docs/release/GITHUB_ABOUT.md`
- Use `docs/release/RELEASE_NOTES_v0.1.0.md` for first release
- Use the Nanobanana prompt to generate social / repo cover art
