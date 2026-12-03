# Publishing to a private registry (Verdaccio)

How to build `packages/*` and publish them to the Verdaccio registry at
`http://localhost:4873`, **under a namespace (scope)**:

| Source package (`packages/*/package.json`) | Published to Verdaccio as      |
| ------------------------------------------ | ------------------------------ |
| `redis-postino` (`packages/core`)          | `@<name>/redis-postino`        |
| `nestjs-redis-postino` (`packages/nestjs`) | `@<name>/nestjs-redis-postino` |

Replace `<name>` with your scope (e.g. `@acme/redis-postino`).

> [!IMPORTANT]
> **`packages/*/package.json` must remain unchanged.** Do not edit the `name`,
> `dependencies`, `publishConfig` or any other field of
> `packages/core/package.json` or `packages/nestjs/package.json`, and do not
> commit any such change. Those files describe the public npm release
> (`redis-postino`, `nestjs-redis-postino` on `registry.npmjs.org`).
>
> The scoped names exist **only in a temporary staging copy** created by the
> procedure below. Do not use `lerna publish` or `npm run publish-all` for
> this: they publish to npmjs with the unscoped names.

## What changes in the staged copy (and why)

The procedure copies the built packages into a temporary directory and only
there:

1. sets `name` to `@<name>/redis-postino` / `@<name>/nestjs-redis-postino`;
2. in the nestjs package, replaces the dependency `redis-postino` with
   `@<name>/redis-postino` (same version range);
3. in the nestjs package, rewrites the compiled imports in `lib/**/*.js` and
   `lib/**/*.d.ts` from `'redis-postino'` to `'@<name>/redis-postino'`,
   otherwise the published nestjs package would import a module that is not
   installed;
4. removes `publishConfig.registry` (it points at npmjs and would override
   the target registry) and the `scripts` (the `prepack` script copies
   `../../CHANGELOG.md`, a path that does not exist in the staging folder).

Nothing in the repository is modified.

## Prerequisites

- Node `>=24.15`, npm `>=11` (as in the root `package.json`).
- Verdaccio running on `http://localhost:4873` (`curl http://localhost:4873/-/ping` returns `{}`).
- A Verdaccio user allowed to publish `@*/*` packages (the default Verdaccio
  config allows any authenticated user). Log in once:

    ```sh
    npm adduser --registry http://localhost:4873
    # or, if the user already exists:
    npm login --registry http://localhost:4873
    ```

    The token is stored in `~/.npmrc` for `//localhost:4873/`, never in the repo.

## 1. Build and test

From the repository root:

```sh
npm ci
npm run build
npm test
```

`npm run build` produces `packages/core/lib` and `packages/nestjs/lib`.

## 2. Stage and publish

Run from the repository root, setting `SCOPE` to your namespace **without** the
`@` (e.g. `SCOPE=acme`):

```sh
SCOPE=<name>
REGISTRY=http://localhost:4873
STAGE=$(mktemp -d)

stage() { # $1 = package dir, $2 = staging subdir
  mkdir -p "$STAGE/$2"
  cp -r "packages/$1/lib" "packages/$1/package.json" "packages/$1/README.md" "packages/$1/LICENSE" "$STAGE/$2/"
  cp CHANGELOG.md "$STAGE/$2/"
  (cd "$STAGE/$2" && npm pkg delete scripts publishConfig.registry)
}

# core -> @SCOPE/redis-postino
stage core core
(cd "$STAGE/core" && npm pkg set name="@$SCOPE/redis-postino")

# nestjs -> @SCOPE/nestjs-redis-postino, depending on @SCOPE/redis-postino
stage nestjs nestjs
(
  cd "$STAGE/nestjs"
  RANGE=$(npm pkg get dependencies.redis-postino | tr -d '"')
  npm pkg set name="@$SCOPE/nestjs-redis-postino" "dependencies.@$SCOPE/redis-postino=$RANGE"
  npm pkg delete dependencies.redis-postino
  find lib -type f \( -name '*.js' -o -name '*.d.ts' \) -exec \
    sed -i -E "s#(['\"])redis-postino\1#\1@$SCOPE/redis-postino\1#g" {} +
)

# Check what will be published (no upload)
(cd "$STAGE/core"   && npm publish --registry "$REGISTRY" --dry-run)
(cd "$STAGE/nestjs" && npm publish --registry "$REGISTRY" --dry-run)

# Publish: core first, nestjs depends on it
(cd "$STAGE/core"   && npm publish --registry "$REGISTRY")
(cd "$STAGE/nestjs" && npm publish --registry "$REGISTRY")

rm -rf "$STAGE"
```

> On macOS use `sed -i ''` instead of `sed -i`.

Before the real publish, check the dry-run output: the package names must be
`@<name>/redis-postino` and `@<name>/nestjs-redis-postino`, and the registry
must be `http://localhost:4873`.

After the run, confirm the repository is untouched:

```sh
git status --short packages/   # must print nothing for packages/*/package.json
```

## 3. Verify

```sh
npm view @<name>/redis-postino --registry http://localhost:4873
npm view @<name>/nestjs-redis-postino --registry http://localhost:4873
```

or open `http://localhost:4873` in a browser.

## Publishing a new version

Verdaccio, like npm, refuses to publish a version that already exists. The
version comes from `packages/*/package.json`, which is bumped only by the
normal release flow (see [Release](README.md#release)). To republish the same code during
testing, either:

- unpublish the existing version first:

    ```sh
    npm unpublish @<name>/redis-postino@<version> --registry http://localhost:4873
    npm unpublish @<name>/nestjs-redis-postino@<version> --registry http://localhost:4873
    ```

- or set a prerelease version **in the staged copy only**, before publishing
  (in both packages, and in the nestjs dependency range if needed):

    ```sh
    (cd "$STAGE/core" && npm pkg set version=1.2.0-dev.1)
    ```

Never bump the version by editing `packages/*/package.json` for this purpose.

## Consuming the packages

In the consuming project, map the scope to Verdaccio in its `.npmrc`:

```ini
@<name>:registry=http://localhost:4873/
```

Then:

```sh
npm install @<name>/redis-postino redis
npm install @<name>/nestjs-redis-postino   # plus its peers: @nestjs/common @nestjs/core reflect-metadata
```

Import with the scoped names:

```ts
import { PostinoPublisherFactory } from "@<name>/redis-postino";
import { PostinoModule } from "@<name>/nestjs-redis-postino";
```

Note: the READMEs shipped inside the packages still show the unscoped names
(`redis-postino`, `nestjs-redis-postino`); with the private registry, always
use the `@<name>/` prefix.
