# redis-postino monorepo

Redis pub/sub messaging for Node.js microservices: load-balanced at-most-once delivery, broadcast, dead letter queue and error queue (with an opt-in dequeuer that retries their entries), built on [node-redis](https://github.com/redis/node-redis).

| Package                                             | Path              | Description                                                           |
| --------------------------------------------------- | ----------------- | --------------------------------------------------------------------- |
| [`redis-postino`](packages/core/README.md)          | `packages/core`   | Framework-agnostic core                                               |
| [`nestjs-redis-postino`](packages/nestjs/README.md) | `packages/nestjs` | NestJS 12 module (decorators, injectable channels), built on the core |

Requirements: Node.js >= 24.15, Redis >= 7.2 standalone, or Redis Cluster (**experimental**). The packages are ESM only.

Release notes: [CHANGELOG.md](CHANGELOG.md), one file for both packages.

## Local development

The repository uses npm workspaces, Lerna and Nx (build/test cache).

```bash
npm i            # install and link the workspace packages
npm run build    # build both packages (core first)
npm test         # unit tests (vitest)
npm run lint     # eslint
npm run format   # prettier
```

### Testing local changes in another project

```bash
npm run build
cd ../my-project && npm i <path-to-this-repo>/packages/nestjs   # or packages/core
```

Later builds are picked up without reinstalling. Remember to switch back to the published version afterwards.

## Examples

[`examples/`](examples/README.md) holds runnable examples against a real Redis (Docker Compose): one script per feature of `redis-postino` (unicast load balancing, broadcast, dead letter queue, error queue, dequeuer, graceful shutdown) and a NestJS worker service built with `nestjs-redis-postino`. They are private workspaces that use the local build of the packages, and they are not published.

```bash
npm i && npm run build
docker compose -f examples/docker-compose.yml up -d
npm run 01 -w examples/core   # see examples/README.md for the others
```

## Commit guidelines

The Husky `pre-commit` hook runs `npm run test`, `npm run format`, `npm run lint` and `git add --all`. The commit is blocked if any of them fails.

Commit messages follow this format:

```
Action: Commit message
```

| Action   | Description                   |
| -------- | ----------------------------- |
| Breaking | Backwards-incompatible change |
| New      | New feature                   |
| Update   | Backwards-compatible change   |
| Fix      | Bug fix                       |
| Docs     | Documentation                 |
| Build    | Build process                 |
| Upgrade  | Dependency update             |
| Chore    | Refactor, tests, etc.         |

## Release

Both packages are always released together, with the same version (Lerna fixed mode).

1. **Changelog first.** In `CHANGELOG.md`, add a section for the new version at the top: a bare `## x.y.z` heading (no date, no `Unreleased` section) with `### Changed`, `### Added` or `### Fixed` entries. Commit it. Nothing checks this for you.
2. **Release:** `npm run publish-all`. It builds both packages, then `lerna publish` asks for the bump (patch, minor or major), updates both `package.json` files, commits `Version vx.y.z`, tags it, pushes, and publishes both packages to npm. To skip the prompt, pass the bump: `npm run publish-all -- minor`.

`CHANGELOG.md` ships inside both npm packages: the `prepack` script of each package copies the root file into it (the copy is git-ignored). To check a package before publishing, run `npm pack --dry-run` in its folder.

## Publishing to a private registry

To publish both packages to a private registry (e.g. Verdaccio on `http://localhost:4873`) under your own scope (`@<name>/redis-postino`, `@<name>/nestjs-redis-postino`), follow [PUBLISH_PRIVATE_REGISTRY.md](PUBLISH_PRIVATE_REGISTRY.md). The procedure renames the packages only in a temporary staging copy, so `packages/*/package.json` stays unchanged. Do not use `npm run publish-all` for this, because it publishes to npmjs under the unscoped names.

## License

[MIT](LICENSE) © Alberto Ielpo, Davide Stefania
